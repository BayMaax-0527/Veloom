import { AcpGatewaySession } from "@veloom/acp-gateway";
import {
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  isBlockedCliCommand,
  isBlockedCliProviderId,
} from "@veloom/shared/BlockedProviders.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { engineSpawnEnv, type MainRuntime } from "./MainRuntime.js";
import type { SubagentAcpRunParams } from "./SubagentService.js";

/**
 * Ephemeral ACP child runner for `providerKind: "acp"` subagents.
 * Strictly guards provider, launch binary/args, and model against `BlockedProviders.ts`
 * so Claude/Anthropic ACP adapters or models can never be launched.
 */
export async function runDesktopAcpSubagent(
  rt: MainRuntime,
  params: SubagentAcpRunParams
): Promise<{ text: string; stopReason: string; modelId?: string }> {
  if (params.providerId) {
    assertAllowedCliProvider({ providerId: params.providerId });
  }
  if (params.modelId) {
    assertAllowedApiRequest({ modelId: params.modelId });
    assertAllowedCliProvider({ providerId: params.modelId });
  }

  const detected = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: true,
    includeAuthStatus: true,
  });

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

  const baseEnv = await engineSpawnEnv(rt, provider);
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: params.projectRoot,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });

  let text = "";
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args: preparedLaunch.args,
    cwd: params.projectRoot,
    env: preparedLaunch.env,
    onEvent: (ev) => {
      if (params.signal.aborted) return;
      if (ev.type === "text_delta" && ev.text) {
        text += ev.text;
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
      cwd: params.projectRoot,
      mcpServers: [],
      timeoutMs: 30_000,
    });
    const appliedConfig = await client.applySessionPreferences(
      {
        providerId: provider.id,
        modelId: params.modelId ?? null,
      },
      created.configOptions,
      created.modes
    );
    const confirmedModel = appliedConfig.currentModelId ?? params.modelId;
    params.signal.throwIfAborted();
    const combinedPrompt = [params.systemPrompt, params.promptText].filter(Boolean).join("\n\n");
    const response = await client.prompt(combinedPrompt, params.signal);
    return {
      text,
      stopReason: params.signal.aborted ? "cancelled" : (response.stopReason ?? "end_turn"),
      modelId: confirmedModel,
    };
  } finally {
    params.signal.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}
