import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  runApiTurn,
  type ApiToolDefinition,
} from "../../../packages/acp-gateway/src/Index.js";
import {
  LOOM_TOOL_SPECS,
  type LoomPhaseRunner,
  type LoomPhaseRunRequest,
} from "../../../packages/context-loom/src/Index.js";
import type { ApiProviderProfile, ProviderId, UsageInfo } from "../../../packages/shared/src/Types.js";
import { extractAcpPromptUsage } from "./AcpPromptUsage.js";
import {
  createScheduledAcpRelayGuard,
  describeDeniedPermissionRequest,
  matchScopedMcpPermissionRequest,
} from "./ScheduledAcpRelay.js";

/**
 * Direct LLM API implementation of CoALA's stateless LoomPhaseRunner.
 * Exposes strictly the phase-allowed minimal tool subset for each stage.
 */
export function createDirectApiLoomPhaseRunner(options: {
  profile: ApiProviderProfile;
  modelId?: string | null;
  thoughtLevel?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onUsage?: (usage: UsageInfo) => void;
  onTextDelta?: (text: string) => void;
}): LoomPhaseRunner {
  return async (req: LoomPhaseRunRequest) => {
    const tools: ApiToolDefinition[] = req.allowedTools.map((name) => {
      const spec = LOOM_TOOL_SPECS[name];
      const isRead =
        name === "loom_list_clusters" ||
        name === "loom_search_docs" ||
        name === "loom_read_doc" ||
        name === "loom_list_doc_links" ||
        name === "loom_traverse_inferences" ||
        name === "loom_get_user_context" ||
        name === "loom_read_evidence" ||
        name === "loom_sense_delta";
      return {
        name: spec.name,
        kind: isRead ? (name === "loom_search_docs" ? "search" : "read") : "edit",
        description: spec.description,
        inputSchema: spec.jsonSchema,
      };
    });

    let summaryText = "";
    let toolCallsExecuted = 0;
    let approvedPermissions = 0;
    let deniedPermissions = 0;
    let firstDeniedSample = "";

    options.signal?.throwIfAborted();
    const { stopReason } = await runApiTurn({
      profile: options.profile,
      modelId: options.modelId ?? null,
      thoughtLevel: options.thoughtLevel ?? null,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      maxToolRounds: 12,
      systemPrompt: req.systemPrompt,
      messages: [{ role: "user", content: req.workingMemoryPrompt, images: req.images }],
      tools,
      executeTool: async (name, args) => {
        options.signal?.throwIfAborted();
        toolCallsExecuted++;
        try {
          const out = req.executeTool(name, args);
          return { outputText: JSON.stringify(out, null, 2) };
        } catch (error) {
          return {
            outputText: `脉络原语执行被拒绝：${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          };
        }
      },
      callbacks: {
        onTextDelta: (text) => {
          summaryText += text;
          options.onTextDelta?.(text);
        },
        onUsage: options.onUsage,
      },
    });
    options.signal?.throwIfAborted();
    if (stopReason === "cancelled") {
      throw new Error("脉络阶段已被取消或超时");
    }

    return { summaryText: summaryText.trim(), toolCallsExecuted };
  };
}

/**
 * Official ACP CLI implementation of CoALA's stateless LoomPhaseRunner.
 * Launches workspace-mcp scoped strictly to `VELOOM_LOOM_PHASE = req.phase`
 * and guards every tool approval with `createScheduledAcpRelayGuard`.
 */
export function createAcpLoomPhaseRunner(options: {
  providerId: Exclude<ProviderId, `api:${string}`>;
  command: string;
  args: string[];
  projectId: string;
  projectName: string;
  projectRoot: string;
  dataRoot: string;
  workspaceMcpScript: string;
  modelId?: string | null;
  thoughtLevel?: string | null;
  onUsage?: (usage: UsageInfo) => void;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  onTextDelta?: (text: string) => void;
}): LoomPhaseRunner {
  return async (req: LoomPhaseRunRequest) => {
    options.signal?.throwIfAborted();
    const serverName = `veloom-loom-${req.phase}-${randomUUID().slice(0, 8)}`;
    const relayGuard = createScheduledAcpRelayGuard(options.providerId);
    let summaryText = "";
    let toolCallsExecuted = 0;
    let approvedPermissions = 0;
    let deniedPermissions = 0;
    let firstDeniedSample = "";

    let lastUsage: UsageInfo | null = null;
    const mcpServer: acp.McpServer = {
      name: serverName,
      command: process.execPath,
      args: [options.workspaceMcpScript],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "VELOOM_WORKSPACE_NAME", value: options.projectName },
        { name: "VELOOM_PROJECT_ROOT", value: options.projectRoot },
        { name: "VELOOM_OFFICE_WRITE_MODE", value: "disabled" },
        { name: "VELOOM_LOOM_DATA_ROOT", value: options.dataRoot },
        { name: "VELOOM_PROJECT_ID", value: options.projectId },
        { name: "VELOOM_LOOM_PHASE", value: req.phase },
        { name: "VELOOM_LOOM_ALLOWED_TOOLS", value: JSON.stringify(req.allowedTools) },
        { name: "VELOOM_LOOM_ISOLATION_KEY", value: req.forcedIsolationKey ?? "" },
        { name: "VELOOM_LOOM_CYCLE_ID", value: req.cycleRunId },
      ],
    };

    const client = new AcpGatewaySession({
      command: options.command,
      args: options.args,
      cwd: options.projectRoot,
      env: options.env,
      onEvent: (ev, update) => {
        if (ev.type === "usage_update") lastUsage = ev.usage;
        if (update) relayGuard.observe(update);
        if (ev.type === "text_delta" && ev.text) {
          summaryText += ev.text;
          options.onTextDelta?.(ev.text);
        } else if (ev.type === "tool_call_update" && ev.status === "completed") {
          toolCallsExecuted++;
        }
      },
      onPermission: async (request) => {
        if (options.signal?.aborted) return { outcome: { outcome: "cancelled" } };
        const guarded = relayGuard.permission(request);
        if (guarded) {
          if (guarded.outcome.outcome === "selected") {
            approvedPermissions++;
          } else {
            deniedPermissions++;
            if (!firstDeniedSample) firstDeniedSample = describeDeniedPermissionRequest(request);
          }
          return guarded;
        }
        const allowedSet = new Set<string>(req.allowedTools);
        if (matchScopedMcpPermissionRequest(request, serverName, allowedSet)) {
          const allow = request.options.find((o) => o.kind === "allow_once");
          if (allow) {
            approvedPermissions++;
            return { outcome: { outcome: "selected", optionId: allow.optionId } };
          }
        }
        deniedPermissions++;
        if (!firstDeniedSample) firstDeniedSample = describeDeniedPermissionRequest(request);
        return { outcome: { outcome: "cancelled" } };
      },
    });

    let closing: Promise<void> | undefined;
    let cancelTimeout: ReturnType<typeof setTimeout> | undefined;
    const close = () => closing ??= client.close();
    const stop = () => {
      if (!client.sessionId) {
        void close();
        return;
      }
      void client.cancel().catch(close);
      cancelTimeout = setTimeout(close, 250);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      await client.connect();
      options.signal?.throwIfAborted();
      const created = await client.createSession({
        cwd: options.projectRoot,
        mcpServers: [mcpServer],
      });
      if (created.sessionId) {
        relayGuard.bind(created.sessionId, serverName, req.allowedTools);
      }
      options.signal?.throwIfAborted();
      await client.applySessionPreferences(options, created.configOptions);
      options.signal?.throwIfAborted();
      const promptBlocks: acp.ContentBlock[] = [
        {
          type: "text",
          text: `${req.systemPrompt}\n\n${req.workingMemoryPrompt}`,
        },
        ...(req.images ?? []).map((img) => ({
          type: "image" as const,
          mimeType: img.mimeType,
          data: img.dataBase64,
        })),
      ];
      let result: acp.PromptResponse;
      try {
        result = await client.prompt(promptBlocks);
      } catch (err) {
        if (!req.images?.length || options.signal?.aborted) throw err;
        // Fallback to text-only if the selected ACP agent does not support inline image blocks.
        result = await client.prompt([promptBlocks[0]]);
      }
      const usage = extractAcpPromptUsage(result, lastUsage);
      if (usage.tokensReported) {
        options.onUsage?.({
          used: usage.contextUsed, size: usage.contextSize,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          thoughtTokens: usage.thoughtTokens, cachedTokens: usage.cachedTokens, totalTokens: usage.totalTokens,
          cost: usage.costAmount !== null && usage.costCurrency ? { amount: usage.costAmount, currency: usage.costCurrency } : null,
        });
      }
      options.signal?.throwIfAborted();
      if (result.stopReason === "cancelled") throw new Error("引擎已停止执行");
      if (deniedPermissions > 0 && approvedPermissions === 0 && toolCallsExecuted === 0) {
        throw new Error(
          `脉络引擎（${options.providerId}）发起 ${deniedPermissions} 次工具权限请求但全部被拦截，且未成功执行任何脉络工具（${firstDeniedSample}）。可能是当前 CLI 的 ACP 权限字段格式不兼容或尝试了越权工具；本轮已中止，待梳理项已保留。`,
        );
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", stop);
      clearTimeout(cancelTimeout);
      await close();
    }

    return { summaryText: summaryText.trim(), toolCallsExecuted };
  };
}
