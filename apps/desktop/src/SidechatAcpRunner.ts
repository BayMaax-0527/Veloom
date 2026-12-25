import type * as acp from "@agentclientprotocol/sdk";
import { AcpGatewaySession, extractProviderConfigState } from "@veloom/acp-gateway";
import {
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type { ProviderConfigState, ProviderId, UsageInfo } from "@veloom/shared/Types.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { isPermissiveAcpMode, selectPlanSafeAcpMode } from "./MainAcpConfig.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { engineSpawnEnv, type MainRuntime } from "./MainRuntime.js";
import { isUnsolicitedReadOnlyModeViolation } from "./SubagentAcpRunner.js";

export interface SidechatAcpPromptParams {
  parentSessionId?: string;
  projectId?: string;
  providerId: ProviderId;
  modelId?: string | null;
  projectPath: string;
  systemPrompt: string;
  promptText: string;
  signal: AbortSignal;
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
}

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

/**
 * Lightweight ephemeral ACP runner for Sidechat threads when the parent session uses
 * a CLI/ACP provider and no Direct API fallback profile is configured.
 * Connects read-only (no MCP servers, auto-declines mutating permission requests),
 * streams text/thought deltas, and cleanly closes the ephemeral session on completion or abort.
 */
export async function runDesktopAcpSidechatPrompt(
  rt: MainRuntime,
  params: SidechatAcpPromptParams
): Promise<{ stopReason: string }> {
  assertAllowedCliProvider({ providerId: params.providerId });
  const normalizedModelId =
    typeof params.modelId === "string" && params.modelId.trim() && params.modelId.trim() !== "default"
      ? params.modelId.trim()
      : null;
  if (normalizedModelId) {
    assertAllowedApiRequest({ modelId: normalizedModelId });
  }
  params.signal.throwIfAborted();

  const providers = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: false,
    includeAuthStatus: true,
  });
  params.signal.throwIfAborted();
  const provider = providers.find((p) => p.id === params.providerId);
  if (provider) {
    assertAllowedCliProvider({
      providerId: provider.id,
      command: provider.launchCommand ?? provider.cliPath,
      args: provider.launchArgs,
    });
  }
  if (!provider || !provider.ready || !provider.launchCommand) {
    throw new Error(`ACP provider "${provider?.label ?? params.providerId}" is not ready for sidechat.`);
  }

  const baseEnv = await engineSpawnEnv(rt, provider);
  params.signal.throwIfAborted();
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: params.projectPath,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });
  params.signal.throwIfAborted();

  const startedAt = Date.now();
  let lastTurnUsage: UsageInfo | null = null;
  let trackedConfig: ProviderConfigState | null = null;
  let lockedSafeModeId: string | null = null;
  let observedModeId: string | null = null;
  let modeGuardArmed = false;
  let modeViolationError: Error | null = null;
  const modeViolationAbort = new AbortController();
  let inPrompt = false;
  let acpSessionId: string | null = null;
  let confirmedModel: string | null = normalizedModelId;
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
    cwd: params.projectPath,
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
            enforceReadOnlyMode: true,
            lockedSafeModeId,
            nextModeId: ev.currentModeId,
          })
        ) {
          triggerModeViolation(
            new Error(
              `ACP provider "${params.providerId}" attempted unsolicited mode switch to "${ev.currentModeId}" during read-only Sidechat.`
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
          params.providerId,
          ev.configOptions,
          undefined,
          trackedConfig
        );
        if (nextConfig.currentModeId) observedModeId = nextConfig.currentModeId;
        if (
          modeGuardArmed &&
          isUnsolicitedReadOnlyModeViolation({
            enforceReadOnlyMode: true,
            lockedSafeModeId,
            nextModeId: nextConfig.currentModeId,
          })
        ) {
          triggerModeViolation(
            new Error(
              `ACP provider "${params.providerId}" attempted unsolicited config mode switch to "${nextConfig.currentModeId ?? "unknown"}" during read-only Sidechat.`
            )
          );
          return;
        }
        trackedConfig = nextConfig;
        return;
      }
      if (params.signal.aborted || modeViolationError) return;
      if (ev.type === "text_delta" && ev.text) {
        params.onTextDelta(ev.text);
      } else if (ev.type === "thought_delta" && ev.text) {
        params.onThoughtDelta(ev.text);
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
      cwd: params.projectPath,
      mcpServers: [],
      timeoutMs: 30_000,
    });
    acpSessionId = created.sessionId;
    params.signal.throwIfAborted();
    const initialConfig = extractProviderConfigState(params.providerId, created.configOptions, created.modes);
    trackedConfig = initialConfig;
    const safeMode = selectPlanSafeAcpMode(initialConfig.modes, initialConfig.currentModeId);
    if (
      !safeMode &&
      (isPermissiveAcpMode(initialConfig.currentModeId) || (initialConfig.modes?.length ?? 0) > 0)
    ) {
      throw new Error(
        `ACP provider "${params.providerId}" exposes no read-only safe mode (current: "${initialConfig.currentModeId ?? "unknown"}") for Sidechat.`
      );
    }
    observedModeId = null;
    const appliedConfig = await client.applySessionPreferences(
      {
        providerId: params.providerId,
        modelId: normalizedModelId,
        ...(safeMode ? { modeId: safeMode } : {}),
      },
      created.configOptions,
      created.modes
    );
    trackedConfig = appliedConfig;
    const effectiveMode = observedModeId ?? appliedConfig.currentModeId;
    if (
      isPermissiveAcpMode(appliedConfig.currentModeId) ||
      isPermissiveAcpMode(effectiveMode) ||
      Boolean(safeMode && appliedConfig.currentModeId !== safeMode) ||
      Boolean(safeMode && observedModeId && observedModeId !== safeMode)
    ) {
      throw new Error(
        `ACP provider "${params.providerId}" did not confirm read-only safe mode "${safeMode ?? "(none)"}" (actual: "${effectiveMode ?? "unknown"}"); refusing read-only Sidechat turn.`
      );
    }
    lockedSafeModeId = safeMode ?? appliedConfig.currentModeId ?? null;
    modeGuardArmed = true;
    confirmedModel = appliedConfig.currentModelId ?? normalizedModelId ?? null;
    if (confirmedModel && isBlockedModelId(confirmedModel)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    if (modeViolationError) throw modeViolationError;
    params.signal.throwIfAborted();
    const combinedPrompt = [params.systemPrompt, params.promptText].filter(Boolean).join("\n\n");
    const promptSignal = AbortSignal.any([params.signal, modeViolationAbort.signal]);
    inPrompt = true;
    try {
      promptResponse = await client.prompt(combinedPrompt, promptSignal);
    } catch (err) {
      if (modeViolationError) throw modeViolationError;
      throw err;
    }
    if (modeViolationError) throw modeViolationError;
    return {
      stopReason: params.signal.aborted ? "cancelled" : (promptResponse.stopReason ?? "end_turn"),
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
          const parentSession = params.parentSessionId ? rt.db.getSession?.(params.parentSessionId) : null;
          rt.db.recordUsageEvent({
            sessionId: params.parentSessionId ?? null,
            projectId: params.projectId ?? parentSession?.projectId ?? null,
            source: "chat",
            providerId: params.providerId,
            modelId: confirmedModel,
            ...extracted,
            costAmount: acpSessionId ? extracted.costAmount : null,
            cumulativeCostSessionId: null,
            durationMs: Date.now() - startedAt,
          });
        }
      } catch {
        // ignore usage ledger write failure
      }
    }
    await client.close().catch(() => {});
  }
}
