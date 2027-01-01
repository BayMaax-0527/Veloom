import type * as acp from "@agentclientprotocol/sdk";
import { AcpGatewaySession, extractProviderConfigState } from "@veloom/acp-gateway";
import {
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { ProviderConfigState, UsageInfo } from "@veloom/shared/Types.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import { buildPlanModeSystemPrompt } from "./AgentWorkflowSchemas.js";
import { isPermissiveAcpMode, selectPlanSafeAcpMode } from "./MainAcpConfig.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { prepareScopedAcpProviderLaunch } from "./MainRuntimeEnv.js";
import type { SubagentAcpRunParams } from "./SubagentService.js";
import { hasSessionPrivacyTainted } from "./TurnPrivacyRouter.js";

function findBlockedConfigModel(options?: readonly acp.SessionConfigOption[] | null): string | null {
  if (!Array.isArray(options)) return null;
  const opt = options.find((o) => o.type === "select" && (o.category === "model" || o.id === "model"));
  if (
    opt &&
    opt.type === "select" &&
    typeof opt.currentValue === "string" &&
    isBlockedModelId(opt.currentValue)
  ) {
    return opt.currentValue;
  }
  return null;
}

export function isUnsolicitedReadOnlyModeViolation(params: {
  enforceReadOnlyMode: boolean;
  lockedSafeModeId: string | null;
  nextModeId: string | null | undefined;
}): boolean {
  if (!params.enforceReadOnlyMode) return false;
  const next = params.nextModeId?.trim() || null;
  if (!next) return false;
  if (isPermissiveAcpMode(next)) return true;
  if (params.lockedSafeModeId) return next !== params.lockedSafeModeId;
  // When no mode was advertised at session creation, only allow an explicit plan/read-only mode.
  return !/^(?:plan|read[-_]?only)(?:[-_:\s/]|$)/i.test(next);
}

/**
 * Ephemeral ACP child runner for `providerKind: "acp"` subagents.
 * Strictly guards provider, launch binary/args, and model against `BlockedProviders.ts`
 * so Claude/Anthropic ACP adapters or models can never be launched.
 */
export async function runDesktopAcpSubagent(
  rt: MainRuntime,
  params: SubagentAcpRunParams
): Promise<{ text: string; stopReason: string; modelId?: string }> {
  if (
    params.localOnly ||
    params.access?.noNetwork ||
    params.access?.noCommands ||
    params.access?.noExtensions ||
    params.access?.noDesktop
  ) {
    throw new Error(
      "Cannot launch external ACP subagent under localOnly, noNetwork, noCommands, noExtensions, or noDesktop restrictions."
    );
  }
  const enforceReadOnlyMode = Boolean(
    rt.sessionWorkflows?.getPlanMode(params.rootSessionId) ||
      rt.db?.getSessionPlanMode?.(params.rootSessionId) ||
      params.access?.readOnly
  );
  if (params.providerId) {
    assertAllowedCliProvider({ providerId: params.providerId });
  }
  const normalizedModelId =
    typeof params.modelId === "string" && params.modelId.trim() && params.modelId.trim() !== "default"
      ? params.modelId.trim()
      : null;
  if (normalizedModelId) {
    assertAllowedApiRequest({ modelId: normalizedModelId });
    assertAllowedCliProvider({ providerId: normalizedModelId });
  }
  params.signal.throwIfAborted();

  const detected = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: true,
    includeAuthStatus: true,
  });
  params.signal.throwIfAborted();

  const allowedReady = detected.filter(
    (p) =>
      p.ready &&
      Boolean(p.launchCommand) &&
      !isBlockedCliProviderId(p.id) &&
      !isBlockedCliCommand(p.launchCommand ?? p.cliPath, p.launchArgs)
  );

  const provider = params.providerId ? allowedReady.find((p) => p.id === params.providerId) : allowedReady[0];

  if (!provider || !provider.launchCommand) {
    throw new Error(
      params.providerId
        ? `Allowed ACP provider "${params.providerId}" is not installed or ready.`
        : "No ready non-blocked ACP provider is available for ACP subagent execution."
    );
  }

  assertAllowedCliProvider({
    providerId: provider.id,
    command: provider.launchCommand ?? provider.cliPath,
    args: provider.launchArgs,
  });

  const preparedLaunch = await prepareScopedAcpProviderLaunch(rt, provider, params.projectRoot, true);
  params.signal.throwIfAborted();

  const startedAt = Date.now();
  let text = "";
  let lastTurnUsage: UsageInfo | null = null;
  let trackedConfig: ProviderConfigState | null = null;
  let lockedSafeModeId: string | null = null;
  let observedModeId: string | null = null;
  let modeGuardArmed = false;
  let modeViolationError: Error | null = null;
  const modeViolationAbort = new AbortController();
  let inPrompt = false;
  let acpSessionId: string | null = null;
  let confirmedModel: string | undefined = normalizedModelId ?? undefined;
  let promptResponse: acp.PromptResponse | null = null;

  const triggerModeViolation = (err: Error) => {
    if (!modeViolationError) modeViolationError = err;
    modeViolationAbort.abort(modeViolationError);
    if (inPrompt && client.sessionId) {
      void client.cancel().catch(() => {});
    }
    void client.close().catch(() => {});
  };

  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: params.projectRoot,
    env: preparedLaunch.env,
    onEvent: (ev) => {
      if (ev.type === "usage_update") {
        lastTurnUsage = ev.usage;
        return;
      }
      if (ev.type === "current_mode_update") {
        observedModeId = ev.currentModeId;
        if (
          modeGuardArmed &&
          isUnsolicitedReadOnlyModeViolation({
            enforceReadOnlyMode,
            lockedSafeModeId,
            nextModeId: ev.currentModeId,
          })
        ) {
          triggerModeViolation(
            new Error(
              `ACP provider "${provider.id}" attempted unsolicited mode switch to "${ev.currentModeId}" while Plan Mode / readOnly is active.`
            )
          );
          return;
        }
        if (trackedConfig) {
          trackedConfig = { ...trackedConfig, currentModeId: ev.currentModeId };
        }
        return;
      }
      if (ev.type === "config_option_update") {
        if (findBlockedConfigModel(ev.configOptions)) {
          triggerModeViolation(new Error(BLOCKED_CLAUDE_POLICY_REASON));
          return;
        }
        const nextConfig = extractProviderConfigState(
          provider.id,
          ev.configOptions,
          undefined,
          trackedConfig
        );
        if (nextConfig.currentModeId) observedModeId = nextConfig.currentModeId;
        if (
          modeGuardArmed &&
          isUnsolicitedReadOnlyModeViolation({
            enforceReadOnlyMode,
            lockedSafeModeId,
            nextModeId: nextConfig.currentModeId,
          })
        ) {
          triggerModeViolation(
            new Error(
              `ACP provider "${provider.id}" attempted unsolicited config mode switch to "${nextConfig.currentModeId ?? "unknown"}" while Plan Mode / readOnly is active.`
            )
          );
          return;
        }
        trackedConfig = nextConfig;
        return;
      }
      if (params.signal.aborted || modeViolationError) return;
      if (ev.type === "text_delta" && ev.text) {
        text += ev.text;
      }
    },
    onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    onElicitation: async () => ({ action: "cancel" }),
  });

  const onAbort = () => {
    if (inPrompt && client.sessionId) {
      void client.cancel().catch(() => {});
    } else {
      void client.close().catch(() => {});
    }
  };
  params.signal.addEventListener("abort", onAbort, { once: true });

  try {
    params.signal.throwIfAborted();
    await client.connect();
    params.signal.throwIfAborted();
    const created = await client.createSession({
      cwd: params.projectRoot,
      mcpServers: [],
      timeoutMs: 30_000,
    });
    acpSessionId = created.sessionId;
    params.signal.throwIfAborted();
    const initialConfig = extractProviderConfigState(provider.id, created.configOptions, created.modes);
    trackedConfig = initialConfig;
    let safeModeId: string | null = null;
    if (enforceReadOnlyMode) {
      safeModeId = selectPlanSafeAcpMode(initialConfig.modes, initialConfig.currentModeId);
      if (
        !safeModeId &&
        (isPermissiveAcpMode(initialConfig.currentModeId) || (initialConfig.modes?.length ?? 0) > 0)
      ) {
        throw new Error(
          `ACP provider "${provider.id}" exposes no read-only safe mode (current: "${initialConfig.currentModeId ?? "unknown"}") while Plan Mode / readOnly is active.`
        );
      }
    }
    observedModeId = null;
    const appliedConfig = await client.applySessionPreferences(
      {
        providerId: provider.id,
        modelId: normalizedModelId,
        ...(safeModeId ? { modeId: safeModeId } : {}),
      },
      created.configOptions,
      created.modes
    );
    trackedConfig = appliedConfig;
    if (enforceReadOnlyMode) {
      const effectiveMode = observedModeId ?? appliedConfig.currentModeId;
      if (
        isPermissiveAcpMode(appliedConfig.currentModeId) ||
        isPermissiveAcpMode(effectiveMode) ||
        (safeModeId && appliedConfig.currentModeId !== safeModeId) ||
        (safeModeId && observedModeId && observedModeId !== safeModeId)
      ) {
        throw new Error(
          `ACP provider "${provider.id}" did not confirm read-only safe mode "${safeModeId ?? "(none)"}" (actual: "${effectiveMode ?? "unknown"}"); refusing ACP subagent under Plan Mode / readOnly.`
        );
      }
      lockedSafeModeId = safeModeId ?? appliedConfig.currentModeId ?? null;
      modeGuardArmed = true;
    }
    confirmedModel = appliedConfig.currentModelId ?? normalizedModelId ?? undefined;
    if (confirmedModel && isBlockedModelId(confirmedModel)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    if (modeViolationError) throw modeViolationError;
    params.signal.throwIfAborted();
    const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
    const combinedPrompt = [
      params.systemPrompt,
      ...(customInstructions
        ? [`<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`]
        : []),
      ...(enforceReadOnlyMode ? [buildPlanModeSystemPrompt(true, { hasExitPlanTool: false })] : []),
      params.promptText,
    ]
      .filter(Boolean)
      .join("\n\n");
    const privacyEnabled = isPrivacyModeEnabled(rt.cachedPreferences);
    const acpShield =
      privacyEnabled &&
      (hasSessionPrivacyTainted(rt, params.rootSessionId) ||
        evaluatePrivacySignals({ texts: [combinedPrompt], hasLocalOnlyMaterial: params.localOnly }).isPrivate)
        ? createReversiblePiiShield()
        : null;
    const outboundPrompt = acpShield ? acpShield.mask(combinedPrompt).text : combinedPrompt;
    const promptSignal = AbortSignal.any([params.signal, modeViolationAbort.signal]);
    inPrompt = true;
    try {
      promptResponse = await client.prompt(outboundPrompt, promptSignal);
    } catch (err) {
      if (modeViolationError) throw modeViolationError;
      throw err;
    }
    if (modeViolationError) throw modeViolationError;
    return {
      text: acpShield ? acpShield.unmask(text) : text,
      stopReason: params.signal.aborted ? "cancelled" : (promptResponse.stopReason ?? "end_turn"),
      modelId: confirmedModel,
    };
  } finally {
    inPrompt = false;
    params.signal.removeEventListener("abort", onAbort);
    if ((promptResponse || lastTurnUsage) && rt.db?.recordUsageEvent) {
      try {
        const extracted = extractAcpPromptUsage(
          promptResponse ?? ({ stopReason: "cancelled" } as acp.PromptResponse),
          lastTurnUsage
        );
        if (promptResponse || extracted.tokensReported || extracted.costAmount !== null) {
          const rootSession = rt.db.getSession?.(params.rootSessionId);
          if (rootSession) {
            rt.db.recordUsageEvent({
              sessionId: params.rootSessionId,
              projectId: rootSession.projectId ?? null,
              source: "chat",
              providerId: provider.id,
              modelId: confirmedModel ?? null,
              ...extracted,
              costAmount: acpSessionId ? extracted.costAmount : null,
              cumulativeCostSessionId: null,
              durationMs: Date.now() - startedAt,
            });
          }
        }
      } catch {
        // ignore usage ledger write failure
      }
    }
    await client.close().catch(() => {});
  }
}
