import assert from "node:assert/strict";
import test from "node:test";
import type { ApiProviderProfile, AppPreferences, ProviderInfo } from "@veloom/shared/CoreTypes.js";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
  resolveEffectivePrivacyModel,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { coreProvider } from "../apps/desktop/src/CoreProvider.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  createTurnPrivacyNoticeBlock,
  markSessionPrivacyTainted,
  maskAcpContentBlocks,
  resolveChatTurnPrivacyDecision,
} from "../apps/desktop/src/TurnPrivacyRouter.js";
import { DEFAULT_APP_PREFERENCES, sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";

const cloudProfile: ApiProviderProfile = {
  id: "cloud-main",
  name: "Cloud OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-test-cloud",
  defaultModel: "gpt-5",
  models: ["gpt-5"],
  enabled: true,
};

const localProfile: ApiProviderProfile = {
  id: "local-ollama",
  name: "Local Ollama",
  protocol: "openai-compatible",
  baseUrl: "http://127.0.0.1:11434/v1",
  apiKey: "ollama",
  defaultModel: "qwen3:8b",
  models: ["qwen3:8b"],
  enabled: true,
};

const enterpriseCloudProfile: ApiProviderProfile = {
  id: "priv-cloud",
  name: "Trusted Enterprise Cloud",
  protocol: "openai-compatible",
  baseUrl: "https://llm.corp.example.com/v1",
  apiKey: "sk-corp",
  defaultModel: "corp-large",
  models: ["corp-large"],
  enabled: true,
};

const readyAcp: ProviderInfo = {
  id: "codex-cli",
  label: "Codex CLI",
  vendor: "OpenAI",
  protocol: "acp-native",
  kind: "acp",
  cliInstalled: true,
  cliPath: "/usr/local/bin/codex",
  cliVersion: "1.0.0",
  adapterAvailable: true,
  ready: true,
  launchCommand: "codex",
  launchArgs: [],
  authStatus: "authenticated",
};

function makeFakeRuntime(prefs: Partial<AppPreferences>, profiles: ApiProviderProfile[]): MainRuntime {
  const fullPrefs: AppPreferences = {
    ...DEFAULT_APP_PREFERENCES,
    ...prefs,
  };
  return {
    cachedPreferences: fullPrefs,
    configStore: {
      listApiProfiles: async () => profiles,
    },
    loomCore: {
      overview: async () => ({ options: { sources: [] } }),
    },
  } as unknown as MainRuntime;
}

test("VEL-DEEP-01: privacyModeEnabled defaults to true and sanitizes privacy model refs cleanly", () => {
  assert.equal(isPrivacyModeEnabled(undefined), true);
  assert.equal(isPrivacyModeEnabled(DEFAULT_APP_PREFERENCES), true);
  const sanitized = sanitizePreferences({
    privacyModeEnabled: false,
    privacyProviderId: "api:local-ollama",
    privacyModelId: "qwen3:8b",
    loomPrivacyProviderId: "codex-cli",
  });
  assert.equal(sanitized.privacyModeEnabled, false);
  assert.equal(sanitized.privacyProviderId, "api:local-ollama");
  assert.equal(sanitized.privacyModelId, "qwen3:8b");
  assert.equal(sanitized.loomPrivacyProviderId, "codex-cli");
});

test("VEL-DEEP-01: isLocalOnlyModelEndpoint recognizes loopback endpoints only (blocks mDNS .local)", () => {
  assert.equal(isLocalOnlyModelEndpoint("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalOnlyModelEndpoint("http://localhost:1234/v1"), true);
  assert.equal(isLocalOnlyModelEndpoint("http://[::1]:8080/v1"), true);
  assert.equal(isLocalOnlyModelEndpoint("http://mac-studio.local:8080/v1"), false);
  assert.equal(isLocalOnlyModelEndpoint("https://api.openai.com/v1"), false);
  assert.equal(isLocalOnlyModelEndpoint("https://127.0.0.1.evil.example/v1"), false);
});

test("VEL-DEEP-01: 3-layer privacy signal classifier avoids false positives on routine emails & IPv4", () => {
  const routine = evaluatePrivacySignals({
    texts: ["Please email ops@company.com and check nginx on 192.168.1.10 with budget 500k."],
  });
  assert.equal(routine.isPrivate, false);
  assert.deepEqual(routine.reasons, []);

  const phoneHit = evaluatePrivacySignals({
    texts: ["候选人手机号是 13812345678，请安排面试。"],
  });
  assert.equal(phoneHit.isPrivate, true);
  assert.ok(phoneHit.reasons.includes("strong_pii"));
  assert.ok(phoneHit.strongPiiKinds.includes("phone"));

  const secretHit = evaluatePrivacySignals({
    texts: ["OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890abcdef"],
  });
  assert.equal(secretHit.isPrivate, true);
  assert.ok(secretHit.strongPiiKinds.includes("api_secret"));

  const explicitHit = evaluatePrivacySignals({
    texts: ["下季度组织架构调整预案"],
    explicitMarked: true,
  });
  assert.equal(explicitHit.isPrivate, true);
  assert.deepEqual(explicitHit.reasons, ["explicit_marked"]);
});

test("VEL-DEEP-01: ReversiblePiiShield masks API secrets + phones and unmasks split ACP/API streams", () => {
  const shield = createReversiblePiiShield();
  const sample = "密钥 sk-proj-1234567890abcdef1234567890abcdef 与手机 13812345678";
  const masked = shield.mask(sample);
  assert.equal(masked.replacedCount, 2);
  assert.ok(!masked.text.includes("sk-proj-1234567890abcdef1234567890abcdef"));
  assert.ok(!masked.text.includes("13812345678"));
  assert.equal(shield.unmask(masked.text), sample);

  const acpMasked = maskAcpContentBlocks([{ type: "text", text: sample }]);
  assert.equal(acpMasked.replacedCount, 2);
  const firstText = acpMasked.blocks[0]?.type === "text" ? acpMasked.blocks[0].text : "";
  assert.equal(acpMasked.shield.unmask(firstText), sample);
});

test("VEL-DEEP-01: Loomi inherits global privacy model and supports independent override; OFF disables routing", () => {
  const inherited = resolveEffectivePrivacyModel(
    {
      ...DEFAULT_APP_PREFERENCES,
      privacyModeEnabled: true,
      privacyProviderId: "api:local-ollama",
      privacyModelId: "qwen3:8b",
      loomPrivacyProviderId: null,
    },
    "loomi"
  );
  assert.equal(inherited.privacyModeEnabled, true);
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.providerId, "api:local-ollama");
  assert.equal(inherited.modelId, "qwen3:8b");

  const overridden = resolveEffectivePrivacyModel(
    {
      ...DEFAULT_APP_PREFERENCES,
      privacyModeEnabled: true,
      privacyProviderId: "api:local-ollama",
      privacyModelId: "qwen3:8b",
      loomPrivacyProviderId: "codex-cli",
      loomPrivacyModelId: "gpt-5-codex",
    },
    "loomi"
  );
  assert.equal(overridden.inherited, false);
  assert.equal(overridden.providerId, "codex-cli");
  assert.equal(overridden.modelId, "gpt-5-codex");

  const disabled = resolveEffectivePrivacyModel(
    {
      ...DEFAULT_APP_PREFERENCES,
      privacyModeEnabled: false,
      privacyProviderId: "api:local-ollama",
      loomPrivacyProviderId: "codex-cli",
    },
    "loomi"
  );
  assert.equal(disabled.privacyModeEnabled, false);
  assert.equal(disabled.providerId, null);

  const planOn = coreProvider(
    {
      ...DEFAULT_APP_PREFERENCES,
      defaultProviderId: "api:cloud-main",
      privacyModeEnabled: true,
      privacyProviderId: "api:local-ollama",
    },
    [cloudProfile, localProfile],
    [readyAcp]
  );
  assert.equal(planOn.privacy?.provider, "api:local-ollama");
  assert.equal(planOn.privacyModeEnabled, true);

  const planOff = coreProvider(
    {
      ...DEFAULT_APP_PREFERENCES,
      defaultProviderId: "api:cloud-main",
      privacyModeEnabled: false,
      privacyProviderId: "api:local-ollama",
    },
    [cloudProfile, localProfile],
    [readyAcp]
  );
  assert.equal(planOff.privacy, undefined);
  assert.equal(planOff.privacyModeEnabled, false);
});

test("VEL-DEEP-01: TurnPrivacyRouter enforces privacy mode truth table (OFF vs local vs cloud vs unavailable)", async () => {
  const profiles = [cloudProfile, localProfile, enterpriseCloudProfile];

  // 1) Privacy mode OFF -> everything uses regular model (no routing, no masking)
  const rtOff = makeFakeRuntime(
    { privacyModeEnabled: false, privacyProviderId: "api:local-ollama" },
    profiles
  );
  const offDecision = await resolveChatTurnPrivacyDecision({
    rt: rtOff,
    sessionId: "s-off",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "我的手机号 13812345678",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: true,
    turnFlags: { privacyProtected: true },
  });
  assert.equal(offDecision.privacyModeEnabled, false);
  assert.equal(offDecision.triggered, false);
  assert.equal(offDecision.routedToPrivacyModel, false);
  assert.equal(offDecision.enablePiiShield, false);

  // 2) Privacy mode ON + local privacy model -> routes to local model with plaintext direct (no masking)
  const rtLocal = makeFakeRuntime(
    { privacyModeEnabled: true, privacyProviderId: "api:local-ollama", privacyModelId: "qwen3:8b" },
    profiles
  );
  const localDecision = await resolveChatTurnPrivacyDecision({
    rt: rtLocal,
    sessionId: "s-local",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "候选人手机 13812345678",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.equal(localDecision.triggered, true);
  assert.equal(localDecision.routedToPrivacyModel, true);
  assert.equal(localDecision.targetOverride?.providerId, "api:local-ollama");
  assert.equal(localDecision.enablePiiShield, false);
  assert.ok(createTurnPrivacyNoticeBlock(localDecision));

  // 3) Privacy mode ON + external cloud privacy model -> routes + enables reversible PII shield
  const rtCloudPriv = makeFakeRuntime(
    { privacyModeEnabled: true, privacyProviderId: "api:priv-cloud" },
    profiles
  );
  const cloudPrivDecision = await resolveChatTurnPrivacyDecision({
    rt: rtCloudPriv,
    sessionId: "s-cloud-priv",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "商业机密：Q3 收购计划",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
    turnFlags: { privacyProtected: true },
  });
  assert.equal(cloudPrivDecision.routedToPrivacyModel, true);
  assert.equal(cloudPrivDecision.targetOverride?.providerId, "api:priv-cloud");
  assert.equal(cloudPrivDecision.enablePiiShield, true);

  // 4) Privacy mode ON + no privacy model configured -> stays on cloud model WITH reversible PII shield
  const rtShieldOnly = makeFakeRuntime({ privacyModeEnabled: true, privacyProviderId: null }, profiles);
  const shieldDecision = await resolveChatTurnPrivacyDecision({
    rt: rtShieldOnly,
    sessionId: "s-shield",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "手机号 13812345678",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.equal(shieldDecision.triggered, true);
  assert.equal(shieldDecision.routedToPrivacyModel, false);
  assert.equal(shieldDecision.enablePiiShield, true);

  // 5) Privacy mode ON + configured privacy model unavailable -> fails closed with clear error
  const rtMissing = makeFakeRuntime(
    { privacyModeEnabled: true, privacyProviderId: "api:deleted-model" },
    profiles
  );
  const missingDecision = await resolveChatTurnPrivacyDecision({
    rt: rtMissing,
    sessionId: "s-missing",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "手机号 13812345678",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.ok(missingDecision.unavailableError);
  assert.equal(missingDecision.routedToPrivacyModel, false);

  // 6) Multi-turn stickiness: once marked in session, follow-up turn stays protected
  markSessionPrivacyTainted(rtLocal, "s-sticky");
  const stickyDecision = await resolveChatTurnPrivacyDecision({
    rt: rtLocal,
    sessionId: "s-sticky",
    projectId: "p1",
    currentProviderId: "api:cloud-main",
    currentProfile: cloudProfile,
    text: "帮我继续润色刚才那段",
    attachments: [],
    attachedPaths: [],
    hasLocalOnlyOverride: false,
  });
  assert.equal(stickyDecision.triggered, true);
  assert.ok(stickyDecision.reasons.includes("prior_privacy_turn"));
  assert.equal(stickyDecision.routedToPrivacyModel, true);
});
