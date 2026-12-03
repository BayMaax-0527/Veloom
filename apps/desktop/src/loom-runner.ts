import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  runApiTurn,
  type ApiToolDefinition,
} from "../../../packages/acp-gateway/src/index.js";
import {
  LOOM_TOOL_SPECS,
  type LoomPhaseRunner,
  type LoomPhaseRunRequest,
} from "../../../packages/context-loom/src/index.js";
import type { ApiProviderProfile, ProviderId, UsageInfo } from "../../../packages/shared/src/types.js";
import { createScheduledAcpRelayGuard } from "./scheduled-acp-relay.js";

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

    await runApiTurn({
      profile: options.profile,
      modelId: options.modelId ?? null,
      thoughtLevel: options.thoughtLevel ?? null,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      maxToolRounds: 12,
      systemPrompt: req.systemPrompt,
      messages: [{ role: "user", content: req.workingMemoryPrompt }],
      tools,
      executeTool: async (name, args) => {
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
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  onTextDelta?: (text: string) => void;
}): LoomPhaseRunner {
  return async (req: LoomPhaseRunRequest) => {
    const serverName = `veloom-loom-${req.phase}-${randomUUID().slice(0, 8)}`;
    const relayGuard = createScheduledAcpRelayGuard(options.providerId);
    let summaryText = "";
    let toolCallsExecuted = 0;

    const mcpServer: acp.McpServer = {
      name: serverName,
      command: process.execPath,
      args: [options.workspaceMcpScript],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "VELOOM_WORKSPACE_NAME", value: options.projectName },
        { name: "VELOOM_PROJECT_ROOT", value: options.projectRoot },
        { name: "VELOOM_LOOM_DATA_ROOT", value: options.dataRoot },
        { name: "VELOOM_PROJECT_ID", value: options.projectId },
        { name: "VELOOM_LOOM_PHASE", value: req.phase },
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
        if (update) relayGuard.observe(update);
        if (ev.type === "text_delta" && ev.text) {
          summaryText += ev.text;
          options.onTextDelta?.(ev.text);
        } else if (ev.type === "tool_call") {
          toolCallsExecuted++;
        }
      },
      onPermission: async (request) => {
        if (options.signal?.aborted) return { outcome: { outcome: "cancelled" } };
        const guarded = relayGuard.permission(request);
        if (guarded) return guarded;
        const rawInput = request.toolCall.rawInput as { server?: string; tool?: string } | undefined;
        const isPhaseLoomCall =
          rawInput?.server === serverName &&
          typeof rawInput.tool === "string" &&
          req.allowedTools.includes(rawInput.tool as (typeof req.allowedTools)[number]);
        if (isPhaseLoomCall) {
          const allow = request.options.find((o) => o.kind === "allow_once");
          if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
      },
    });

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
      await client.prompt([
        {
          type: "text",
          text: `${req.systemPrompt}\n\n${req.workingMemoryPrompt}`,
        },
      ]);
    } finally {
      await client.close().catch(() => {});
    }

    return { summaryText: summaryText.trim(), toolCallsExecuted };
  };
}
