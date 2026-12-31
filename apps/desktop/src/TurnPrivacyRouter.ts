import { randomUUID } from "node:crypto";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import {
  evaluatePrivacySignals,
  isLocalOnlyModelEndpoint,
  isPrivacyModeEnabled,
  type PrivacyTriggerReason,
  resolveEffectivePrivacyModel,
} from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield, type ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { DEFAULT_SENSITIVE_PATTERNS, isProtectedSensitiveFile } from "@veloom/shared/SensitivePathRules.js";
import type {
  ApiProviderProfile,
  AppPreferences,
  ChatTurnFlags,
  PromptAttachment,
  ProviderId,
  ProviderInfo,
  StreamEvent,
  TimelineBlock,
} from "@veloom/shared/Types.js";
import type { LiveSessionEntry, MainRuntime } from "./MainRuntime.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

export interface AcpPiiUnmasker {
  shield?: ReversiblePiiShield;
  text: { push(chunk: string): string; flush(): string };
  thought: { push(chunk: string): string; flush(): string };
}

const privacyMarkedByRuntime = new WeakMap<MainRuntime, Set<string>>();
const acpPiiUnmaskerByEntry = new WeakMap<LiveSessionEntry, AcpPiiUnmasker>();

export function setAcpPiiUnmasker(entry: LiveSessionEntry, unmasker?: AcpPiiUnmasker): void {
  if (unmasker) acpPiiUnmaskerByEntry.set(entry, unmasker);
  else acpPiiUnmaskerByEntry.delete(entry);
}

export function getAcpPiiUnmasker(entry: LiveSessionEntry): AcpPiiUnmasker | undefined {
  return acpPiiUnmaskerByEntry.get(entry);
}

function getPrivacyMarkedSet(rt: MainRuntime): Set<string> {
  let set = privacyMarkedByRuntime.get(rt);
  if (!set) {
    set = new Set<string>();
    privacyMarkedByRuntime.set(rt, set);
  }
  return set;
}

export function markSessionPrivacyTainted(rt: MainRuntime, sessionId: string): void {
  const set = getPrivacyMarkedSet(rt);
  if (set.size >= 512) {
    const first = set.values().next().value;
    if (first) set.delete(first);
  }
  set.add(sessionId);
}

export function hasSessionPrivacyTainted(rt: MainRuntime, sessionId: string): boolean {
  return privacyMarkedByRuntime.get(rt)?.has(sessionId) ?? false;
}

export function clearSessionPrivacyTainted(rt: MainRuntime, sessionId: string): void {
  privacyMarkedByRuntime.get(rt)?.delete(sessionId);
}

export function clearAllPrivacyTaintedSessions(rt: MainRuntime): void {
  privacyMarkedByRuntime.get(rt)?.clear();
}

export function applyAcpPiiUnmasker(entry: LiveSessionEntry, event: StreamEvent): StreamEvent | null {
  const activePiiUnmasker = acpPiiUnmaskerByEntry.get(entry);
  if (!entry.inTurn || !activePiiUnmasker) return event;
  if (event.type === "text_delta") {
    const restored = activePiiUnmasker.text.push(event.text);
    return restored ? { ...event, text: restored } : null;
  }
  if (event.type === "thought_delta") {
    const restored = activePiiUnmasker.thought.push(event.text);
    return restored ? { ...event, text: restored } : null;
  }
  return event;
}

export interface PrivacyRouteTargetOverride {
  providerId: ProviderId;
  modelId: string | null;
  thoughtLevel: string | null;
  profile: ApiProviderProfile | null;
  providerLabel: string;
}

export interface ChatTurnPrivacyDecision {
  privacyModeEnabled: boolean;
  triggered: boolean;
  reasons: PrivacyTriggerReason[];
  routedToPrivacyModel: boolean;
  enablePiiShield: boolean;
  targetOverride: PrivacyRouteTargetOverride | null;
  unavailableError?: string;
}

export function collectAttachmentTexts(attachments: readonly PromptAttachment[]): string[] {
  const texts: string[] = [];
  for (const att of attachments) {
    if (att.kind === "quote" && att.quote?.text) {
      texts.push(att.quote.text);
    } else if (att.kind === "schedule_run" && att.resolvedReferenceText) {
      texts.push(att.resolvedReferenceText);
    } else if (att.kind === "pasted_text" && att.previewText) {
      texts.push(att.previewText);
    }
    if (att.docScope?.excerpt) {
      texts.push(att.docScope.excerpt);
    }
  }
  return texts;
}

export function collectMatchedProtectedPaths(
  paths: readonly string[],
  customPatterns?: readonly string[]
): string[] {
  const merged = [...new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(customPatterns ?? [])])];
  const matched: string[] = [];
  for (const p of paths) {
    if (!p) continue;
    if (isProtectedSensitiveFile(p, merged).protected) {
      matched.push(p);
    }
  }
  return matched;
}

export function resolveConfiguredPrivacyTarget(params: {
  prefs: AppPreferences | null | undefined;
  scope: "chat" | "loomi";
  profiles: readonly ApiProviderProfile[];
  acpProviders?: readonly ProviderInfo[];
}): {
  privacyModeEnabled: boolean;
  configured: boolean;
  inherited: boolean;
  target: PrivacyRouteTargetOverride | null;
  unavailableError?: string;
} {
  const eff = resolveEffectivePrivacyModel(params.prefs, params.scope);
  if (!eff.privacyModeEnabled) {
    return {
      privacyModeEnabled: false,
      configured: false,
      inherited: false,
      target: null,
    };
  }
  if (!eff.providerId) {
    return {
      privacyModeEnabled: true,
      configured: false,
      inherited: eff.inherited,
      target: null,
    };
  }
  if (isApiProviderId(eff.providerId)) {
    const profileId = extractApiProfileId(eff.providerId);
    const profile = params.profiles.find((p) => p.id === profileId && p.enabled && !p.credentialsUnavailable);
    if (!profile) {
      return {
        privacyModeEnabled: true,
        configured: true,
        inherited: eff.inherited,
        target: null,
        unavailableError: t("rt.privacy.modelUnavailable", { provider: eff.providerId }),
      };
    }
    return {
      privacyModeEnabled: true,
      configured: true,
      inherited: eff.inherited,
      target: {
        providerId: eff.providerId,
        modelId: eff.modelId || profile.defaultModel || profile.models?.[0] || null,
        thoughtLevel: eff.thoughtLevel,
        profile,
        providerLabel: profile.name || eff.providerId,
      },
    };
  }
  const acp = params.acpProviders?.find((p) => p.id === eff.providerId);
  if (acp && !acp.ready) {
    return {
      privacyModeEnabled: true,
      configured: true,
      inherited: eff.inherited,
      target: null,
      unavailableError: t("rt.privacy.modelUnavailable", { provider: acp.label || eff.providerId }),
    };
  }
  return {
    privacyModeEnabled: true,
    configured: true,
    inherited: eff.inherited,
    target: {
      providerId: eff.providerId,
      modelId: eff.modelId,
      thoughtLevel: eff.thoughtLevel,
      profile: null,
      providerLabel: acp?.label || eff.providerId,
    },
  };
}

export async function resolveChatTurnPrivacyDecision(params: {
  rt: MainRuntime;
  sessionId: string;
  projectId: string;
  currentProviderId: ProviderId;
  currentModelId?: string | null;
  currentProfile: ApiProviderProfile | null;
  text: string;
  attachments: readonly PromptAttachment[];
  attachedPaths: readonly string[];
  protectedFilePatterns?: readonly string[];
  turnFlags?: ChatTurnFlags;
  priorMessages?: ReadonlyArray<{
    role?: string;
    content?: string;
    attachments?: readonly PromptAttachment[];
    blocks?: readonly TimelineBlock[];
  }>;
  extraTexts?: readonly string[];
  profiles?: readonly ApiProviderProfile[];
  acpProviders?: readonly ProviderInfo[];
  hasLocalOnlyOverride?: boolean;
  resolveLocalOnlyMaterial?: () => Promise<boolean>;
}): Promise<ChatTurnPrivacyDecision> {
  const prefs = params.rt.cachedPreferences;
  const privacyModeEnabled = isPrivacyModeEnabled(prefs);
  // Finalized decision: when privacy mode is OFF, bypass all privacy routing, masking, and blocks.
  if (!privacyModeEnabled) {
    return {
      privacyModeEnabled: false,
      triggered: false,
      reasons: [],
      routedToPrivacyModel: false,
      enablePiiShield: false,
      targetOverride: null,
    };
  }

  const hasLocalOnly =
    typeof params.hasLocalOnlyOverride === "boolean"
      ? params.hasLocalOnlyOverride
      : params.resolveLocalOnlyMaterial
        ? await params.resolveLocalOnlyMaterial()
        : await hasLocalOnlyTurnMaterial(params.rt, params.projectId, params.attachments);
  const matchedProtectedPaths = collectMatchedProtectedPaths(
    params.attachedPaths,
    params.protectedFilePatterns
  );
  const priorTexts: string[] = [];
  let persistedPrivacyNotice = false;
  for (const msg of params.priorMessages ?? []) {
    if (msg.role === "user" && typeof msg.content === "string" && msg.content) {
      priorTexts.push(msg.content);
    }
    if (msg.attachments?.length) {
      priorTexts.push(...collectAttachmentTexts(msg.attachments));
    }
    if (
      !persistedPrivacyNotice &&
      msg.blocks?.some((b) => b.type === "notice" && typeof b.id === "string" && b.id.startsWith("privacy-"))
    ) {
      persistedPrivacyNotice = true;
    }
  }
  const priorTurnPrivacyMarked =
    hasSessionPrivacyTainted(params.rt, params.sessionId) || persistedPrivacyNotice;

  const evaluation = evaluatePrivacySignals({
    texts: [
      params.text,
      ...collectAttachmentTexts(params.attachments),
      ...priorTexts,
      ...(params.extraTexts ?? []),
    ],
    hasLocalOnlyMaterial: hasLocalOnly,
    matchedProtectedPaths,
    explicitMarked: Boolean(params.turnFlags?.privacyProtected),
    priorTurnPrivacyMarked,
  });

  if (!evaluation.isPrivate) {
    return {
      privacyModeEnabled: true,
      triggered: false,
      reasons: [],
      routedToPrivacyModel: false,
      enablePiiShield: false,
      targetOverride: null,
    };
  }

  const profiles = params.profiles ?? (await params.rt.configStore.listApiProfiles().catch(() => []));
  const resolved = resolveConfiguredPrivacyTarget({
    prefs,
    scope: "chat",
    profiles,
    acpProviders: params.acpProviders,
  });

  if (resolved.configured && !resolved.target) {
    return {
      privacyModeEnabled: true,
      triggered: true,
      reasons: evaluation.reasons,
      routedToPrivacyModel: false,
      enablePiiShield: false,
      targetOverride: null,
      unavailableError: resolved.unavailableError,
    };
  }

  const targetOverride = resolved.target;
  const effectiveProfile = targetOverride ? targetOverride.profile : params.currentProfile;
  const effectiveIsLocal = Boolean(effectiveProfile && isLocalOnlyModelEndpoint(effectiveProfile.baseUrl));
  const activeCurrentModelId =
    params.currentModelId ??
    params.currentProfile?.defaultModel ??
    params.currentProfile?.models?.[0] ??
    null;
  const routedToPrivacyModel = Boolean(
    targetOverride &&
      (targetOverride.providerId !== params.currentProviderId ||
        (targetOverride.modelId && targetOverride.modelId !== activeCurrentModelId))
  );

  return {
    privacyModeEnabled: true,
    triggered: true,
    reasons: evaluation.reasons,
    routedToPrivacyModel,
    enablePiiShield: !effectiveIsLocal,
    targetOverride,
  };
}

export function createTurnPrivacyNoticeBlock(decision: ChatTurnPrivacyDecision): TimelineBlock | undefined {
  if (!decision.privacyModeEnabled || !decision.triggered) return undefined;
  const targetLabel = decision.targetOverride
    ? [decision.targetOverride.providerLabel, decision.targetOverride.modelId].filter(Boolean).join(" · ")
    : "";
  if (decision.routedToPrivacyModel && decision.enablePiiShield) {
    return {
      id: `privacy-${randomUUID()}`,
      type: "notice",
      severity: "info",
      title: t("rt.privacy.noticeTitle"),
      description: t("rt.privacy.routedAndShielded", { model: targetLabel }),
    };
  }
  if (decision.routedToPrivacyModel) {
    return {
      id: `privacy-${randomUUID()}`,
      type: "notice",
      severity: "info",
      title: t("rt.privacy.noticeTitle"),
      description: t("rt.privacy.routedLocal", { model: targetLabel }),
    };
  }
  if (decision.enablePiiShield) {
    return {
      id: `privacy-${randomUUID()}`,
      type: "notice",
      severity: "info",
      title: t("rt.privacy.noticeTitle"),
      description: t("rt.privacy.shieldedOnly"),
    };
  }
  return undefined;
}

export function maskAcpContentBlocks(blocks: readonly ContentBlock[]): {
  blocks: ContentBlock[];
  shield: ReversiblePiiShield;
  replacedCount: number;
} {
  const shield = createReversiblePiiShield();
  let replacedCount = 0;
  const masked: ContentBlock[] = blocks.map((block) => {
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      const res = shield.mask(block.text);
      replacedCount += res.replacedCount;
      return res.replacedCount > 0 ? { ...block, text: res.text } : block;
    }
    return block;
  });
  return { blocks: masked, shield, replacedCount };
}
