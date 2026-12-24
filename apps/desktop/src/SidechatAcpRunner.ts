import { AcpGatewaySession, extractProviderConfigState } from "@veloom/acp-gateway";
import { assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import type { ProviderId } from "@veloom/shared/Types.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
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

  const providers = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: false,
    includeAuthStatus: true,
  });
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
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: params.projectPath,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });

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

  const onAbort = () => {
    void client.cancel().catch(() => {});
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
    if (params.modelId && created.configOptions?.length) {
      const cfg = extractProviderConfigState(params.providerId, created.configOptions, created.modes);
      if (cfg.modelConfigId && cfg.currentModelId !== params.modelId) {
        await client.setConfigOption(cfg.modelConfigId, params.modelId).catch(() => {});
      }
    }
    params.signal.throwIfAborted();
    const combinedPrompt = [params.systemPrompt, params.promptText].filter(Boolean).join("\n\n");
    const response = await client.prompt(combinedPrompt, params.signal);
    return {
      stopReason: params.signal.aborted ? "cancelled" : (response.stopReason ?? "end_turn"),
    };
  } finally {
    params.signal.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}
