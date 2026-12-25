import { AcpGatewaySession, extractProviderConfigState } from "@veloom/acp-gateway";
import { assertAllowedApiRequest, assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import type { ProviderId } from "@veloom/shared/Types.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { isPermissiveAcpMode, selectPlanSafeAcpMode } from "./MainAcpConfig.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { engineSpawnEnv, type MainRuntime } from "./MainRuntime.js";

export interface SidechatAcpPromptParams {
  providerId: ProviderId;
  modelId?: string | null;
  projectPath: string;
  systemPrompt: string;
  promptText: string;
  signal: AbortSignal;
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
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

  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: params.projectPath,
    env: preparedLaunch.env,
    onEvent: (ev) => {
      if (params.signal.aborted) return;
      if (ev.type === "text_delta" && ev.text) {
        params.onTextDelta(ev.text);
      } else if (ev.type === "thought_delta" && ev.text) {
        params.onThoughtDelta(ev.text);
      }
    },
    onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    onElicitation: async () => ({ action: "cancel" }),
  });

  let inPrompt = false;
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
    params.signal.throwIfAborted();
    const initialConfig = extractProviderConfigState(params.providerId, created.configOptions, created.modes);
    const safeMode = selectPlanSafeAcpMode(initialConfig.modes, initialConfig.currentModeId);
    if (!safeMode && isPermissiveAcpMode(initialConfig.currentModeId)) {
      throw new Error(
        `ACP provider "${params.providerId}" is in permissive mode "${initialConfig.currentModeId}" and exposes no read-only safe mode for Sidechat.`
      );
    }
    const appliedConfig = await client.applySessionPreferences(
      {
        providerId: params.providerId,
        modelId: normalizedModelId,
        ...(safeMode ? { modeId: safeMode } : {}),
      },
      created.configOptions,
      created.modes
    );
    if (isPermissiveAcpMode(appliedConfig.currentModeId)) {
      throw new Error(
        `ACP provider "${params.providerId}" remained in permissive mode "${appliedConfig.currentModeId}"; refusing read-only Sidechat turn.`
      );
    }
    params.signal.throwIfAborted();
    const combinedPrompt = [params.systemPrompt, params.promptText].filter(Boolean).join("\n\n");
    inPrompt = true;
    const response = await client.prompt(combinedPrompt, params.signal);
    return {
      stopReason: params.signal.aborted ? "cancelled" : (response.stopReason ?? "end_turn"),
    };
  } finally {
    inPrompt = false;
    params.signal.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}
