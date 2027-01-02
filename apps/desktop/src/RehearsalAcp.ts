import type * as acp from "@agentclientprotocol/sdk";
import { AcpGatewaySession } from "@veloom/acp-gateway";
import {
  assertAllowedCliProvider,
  BLOCKED_CLAUDE_POLICY_REASON,
  findBlockedConfigModel,
} from "@veloom/shared/BlockedProviders.js";
import type { UsageInfo } from "@veloom/shared/Types.js";
import { openOfficeWriteApproval } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import { unmaskToolArgsDeep } from "./EgressLedgerService.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { prepareScopedAcpProviderLaunch } from "./MainRuntimeEnv.js";
import type { RehearsalTurn } from "./RehearsalTypes.js";
import { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";

const capabilities = new Map([
  ["veloom_run_python", "python"],
  ["veloom_job_output", "job_output"],
  ["veloom_document_render", "document_render"],
]);

// A separate CLI and session keep the parent's transcript, installed skill
// directories, canvas state and previous tool results out of the rehearsal.
export async function runRehearsalAcp(task: RehearsalTurn): Promise<string> {
  const { rt, model, dir, signal } = task;
  signal.throwIfAborted();
  assertAllowedCliProvider({ providerId: model.providerId });
  const providers = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: false,
    includeAuthStatus: true,
  });
  const provider = providers.find((p) => p.id === model.providerId);
  signal.throwIfAborted();
  if (!provider?.ready || !provider.launchCommand)
    throw new Error("当前 CLI 引擎尚未就绪，无法完成独立彩排。");
  assertAllowedCliProvider({
    providerId: provider.id,
    command: provider.launchCommand,
    args: provider.launchArgs,
  });
  const { env, args } = await prepareScopedAcpProviderLaunch(rt, provider, dir, true);
  signal.throwIfAborted();
  const names = new Set(task.tools.map((tool) => tool.name).filter((name) => capabilities.has(name)));
  const guard = createScheduledAcpRelayGuard(provider.id);
  const blocked = new AbortController();
  const active = AbortSignal.any([signal, blocked.signal]);
  let text = "";
  let usage: UsageInfo | null = null;
  let result: acp.PromptResponse | undefined;
  let selectedModel = model.modelId;
  const started = Date.now();
  const client = new AcpGatewaySession({
    command: provider.launchCommand,
    args,
    env,
    cwd: dir,
    onPermission: async (request) =>
      (!active.aborted && guard.permission(request)) || { outcome: { outcome: "cancelled" } },
    onEvent(event, update) {
      if (update) guard.observe(update);
      if (event.type === "config_option_update" && findBlockedConfigModel(event.configOptions))
        blocked.abort(new Error(BLOCKED_CLAUDE_POLICY_REASON));
      if (event.type === "usage_update") usage = event.usage;
      if (event.type === "text_delta") text += event.text;
    },
  });

  let bridge: Awaited<ReturnType<typeof openOfficeWriteApproval>> | undefined;
  let closing: Promise<void> | undefined;
  const stop = () => {
    closing ??= client.close().catch(() => {});
  };
  active.addEventListener("abort", stop, { once: true });
  try {
    await client.connect();
    active.throwIfAborted();
    bridge = await openOfficeWriteApproval(
      async () => false,
      undefined,
      undefined,
      (name, args, disconnected) => {
        const call = AbortSignal.any([active, disconnected]);
        call.throwIfAborted();
        if (!names.has(name)) throw new Error("当前彩排未提供此工具。");
        return task.execute(name, args, call);
      },
      undefined,
      task.shield
        ? async (req) =>
            req.op === "mask_output"
              ? {
                  text: task.shield!.mask(req.text).text,
                  shieldActive: true,
                  blockRawCloudImages: true,
                }
              : {
                  args: unmaskToolArgsDeep(task.shield!, req.args),
                  shieldActive: true,
                  blockRawCloudImages: true,
                }
        : undefined
    );
    active.throwIfAborted();
    const workspace = {
      name: "veloom-workspace",
      command: process.execPath,
      args: [rt.workspaceMcpScript],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "VELOOM_PROJECT_ROOT", value: dir },
        { name: "VELOOM_OFFICE_APPROVAL_SOCKET", value: bridge.endpoint },
        { name: "VELOOM_HOST_TOOLS", value: Array.from(names, (name) => capabilities.get(name)).join(",") },
        ...(task.shield ? [{ name: "VELOOM_PRIVACY_SHIELD", value: "1" }] : []),
        ...(task.shield || task.localOnly ? [{ name: "VELOOM_BLOCK_RAW_CLOUD_IMAGES", value: "1" }] : []),
      ],
    };
    const created = await client.createSession({
      cwd: dir,
      additionalDirectories: [],
      mcpServers: [workspace],
    });
    active.throwIfAborted();
    guard.bind(created.sessionId, workspace.name, ["veloom_read_document", ...names]);
    const config = await client.applySessionPreferences(
      {
        providerId: provider.id,
        modelId: model.modelId,
        thoughtLevel: model.thoughtLevel,
      },
      created.configOptions,
      created.modes
    );
    selectedModel = config.currentModelId ?? selectedModel;
    active.throwIfAborted();
    result = await client.prompt(task.prompt, active);
    active.throwIfAborted();
    if (result.stopReason === "cancelled") throw new Error("独立彩排已取消。");
    return text;
  } catch (error) {
    active.throwIfAborted();
    throw error;
  } finally {
    active.removeEventListener("abort", stop);
    stop();
    await Promise.all([closing, bridge?.close()]);
    if (result || usage) {
      try {
        rt.db.recordUsageEvent({
          sessionId: task.sessionId,
          projectId: null,
          source: "chat",
          providerId: provider.id,
          modelId: selectedModel,
          ...extractAcpPromptUsage(result ?? { stopReason: "cancelled" }, usage),
          cumulativeCostSessionId: null,
          durationMs: Date.now() - started,
        });
      } catch {
        // Usage bookkeeping must not discard a completed trial file.
      }
    }
  }
}
