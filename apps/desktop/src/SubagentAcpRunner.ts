import { AcpGatewaySession, extractProviderConfigState } from "@veloom/acp-gateway";
import {
  assertAllowedApiRequest,
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  isBlockedCliCommand,
  isBlockedCliProviderId,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import { prepareInteractiveProviderLaunch } from "./AcpProviderLaunchRegistry.js";
import { isPermissiveAcpMode, selectPlanSafeAcpMode } from "./MainAcpConfig.js";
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
    rt.sessionWorkflows?.getPlanMode(params.rootSessionId) || params.access?.readOnly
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

  const baseEnv = await engineSpawnEnv(rt, provider);
  params.signal.throwIfAborted();
  const preparedLaunch = await prepareInteractiveProviderLaunch({
    provider,
    baseEnv,
    projectPath: params.projectRoot,
    extraSearchDirs: rt.cachedPreferences?.runtimeEnv?.extraPathDirs ?? [],
  });
  params.signal.throwIfAborted();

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
      cwd: params.projectRoot,
      mcpServers: [],
      timeoutMs: 30_000,
    });
    params.signal.throwIfAborted();
    let safeModeId: string | null = null;
    if (enforceReadOnlyMode) {
      const initialConfig = extractProviderConfigState(provider.id, created.configOptions, created.modes);
      safeModeId = selectPlanSafeAcpMode(initialConfig.modes, initialConfig.currentModeId);
      if (!safeModeId && isPermissiveAcpMode(initialConfig.currentModeId)) {
        throw new Error(
          `ACP provider "${provider.id}" is in permissive mode "${initialConfig.currentModeId}" and exposes no read-only safe mode while Plan Mode / readOnly is active.`
        );
      }
    }
    const appliedConfig = await client.applySessionPreferences(
      {
        providerId: provider.id,
        modelId: normalizedModelId,
        ...(safeModeId ? { modeId: safeModeId } : {}),
      },
      created.configOptions,
      created.modes
    );
    if (enforceReadOnlyMode && isPermissiveAcpMode(appliedConfig.currentModeId)) {
      throw new Error(
        `ACP provider "${provider.id}" remained in permissive mode "${appliedConfig.currentModeId}"; refusing ACP subagent under Plan Mode / readOnly.`
      );
    }
    const confirmedModel = appliedConfig.currentModelId ?? normalizedModelId ?? undefined;
    if (confirmedModel && isBlockedModelId(confirmedModel)) {
      throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
    }
    params.signal.throwIfAborted();
    const combinedPrompt = [params.systemPrompt, params.promptText].filter(Boolean).join("\n\n");
    inPrompt = true;
    const response = await client.prompt(combinedPrompt, params.signal);
    return {
      text,
      stopReason: params.signal.aborted ? "cancelled" : (response.stopReason ?? "end_turn"),
      modelId: confirmedModel,
    };
  } finally {
    inPrompt = false;
    params.signal.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}
