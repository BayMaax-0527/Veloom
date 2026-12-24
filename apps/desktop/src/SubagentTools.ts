import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { ProviderId, SubagentProviderKind } from "@veloom/shared/Types.js";
import type { SubagentService } from "./SubagentService.js";

export const SUBAGENT_SPAWN_TOOL_NAME = "veloom_subagent";
export const SUBAGENT_FORK_TOOL_NAME = "veloom_subagent_fork";
export const SUBAGENT_LIST_TOOL_NAME = "veloom_list_agents";
export const SUBAGENT_SEND_MESSAGE_TOOL_NAME = "veloom_send_agent_message";
export const SUBAGENT_WAIT_TOOL_NAME = "veloom_wait_agent";
export const SUBAGENT_INTERRUPT_TOOL_NAME = "veloom_interrupt_agent";

export const SUBAGENT_TOOL_NAMES = new Set([
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_FORK_TOOL_NAME,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_SEND_MESSAGE_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  SUBAGENT_INTERRUPT_TOOL_NAME,
]);

const SUBAGENT_LAUNCH_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: SUBAGENT_SPAWN_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Launch a full-capable child subagent asynchronously (non-blocking) with access to workspace tools. Returns immediately with child { id, name, status }; a <subagent_completed> notice is delivered automatically when it finishes.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Optional short readable name for the subagent" },
        prompt: { type: "string", description: "Self-contained task instructions for the subagent" },
        role: { type: "string", description: "Optional role label (e.g. researcher, coder, reviewer)" },
        providerKind: {
          type: "string",
          enum: ["spawn", "fork", "acp"],
          description:
            "Provider kind: 'spawn' (fresh context, default), 'fork' (inherits parent turns), or 'acp' (external CLI ACP agent)",
        },
        providerId: {
          type: "string",
          description:
            "Optional ACP CLI provider ID (e.g. 'codex', 'antigravity', 'qwen', 'kimi', 'copilot', 'opencode') when providerKind is 'acp'",
        },
        modelId: { type: "string", description: "Optional allowed model override" },
      },
      required: ["prompt"],
    },
  },
  {
    name: SUBAGENT_FORK_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Launch a forked child subagent asynchronously that inherits the parent session's completed conversation turns as prefix context (enabling prompt-cache reuse) before executing the child task.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Optional short readable name for the forked subagent" },
        prompt: { type: "string", description: "Task instructions appended after the forked parent prefix" },
        role: { type: "string", description: "Optional role label (e.g. verifier, explorer)" },
      },
      required: ["prompt"],
    },
  },
];

const SUBAGENT_MANAGE_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: SUBAGENT_LIST_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List child subagents in this session along with current running/maxConcurrent capacity and depth limits.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: SUBAGENT_SEND_MESSAGE_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Send a follow-up message to a child subagent. Continues or cold-resumes an idle/completed child while preserving its full transcript, or steers a running child.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Child subagent ID" },
        message: { type: "string", description: "Follow-up instruction or question for the subagent" },
      },
      required: ["agentId", "message"],
    },
  },
  {
    name: SUBAGENT_WAIT_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 0,
    description:
      "Event-driven wait for a specific child subagent (or any running child if agentId is omitted) to settle. Wakes immediately on child completion, parent steer, or abort.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Optional specific subagent ID to wait for" },
        timeoutSec: {
          type: "number",
          description: "Optional timeout in seconds (1..300, default 60)",
        },
      },
    },
  },
  {
    name: SUBAGENT_INTERRUPT_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description: "Interrupt a currently running child subagent (and any nested descendants).",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Running child subagent ID to interrupt" },
      },
      required: ["agentId"],
    },
  },
];

export interface WorkspaceSubagentBinding {
  sessionId: string;
  depth: number;
  service: SubagentService;
}

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOL_NAMES.has(name);
}

export function getSubagentToolDefinitions(binding: WorkspaceSubagentBinding): ApiToolDefinition[] {
  const canSpawn = binding.depth < binding.service.maxDepth;
  return canSpawn
    ? [...SUBAGENT_LAUNCH_TOOL_DEFINITIONS, ...SUBAGENT_MANAGE_TOOL_DEFINITIONS]
    : [...SUBAGENT_MANAGE_TOOL_DEFINITIONS];
}

export function buildSubagentToolsPrompt(binding: WorkspaceSubagentBinding): string {
  const canSpawn = binding.depth < binding.service.maxDepth;
  if (!canSpawn) {
    return `You are at maximum subagent nesting depth (${binding.depth}/${binding.service.maxDepth}); do not spawn additional subagents.`;
  }
  return [
    `For parallelizable investigations or independent subtasks, delegate cleanly using \`${SUBAGENT_SPAWN_TOOL_NAME}\` or \`${SUBAGENT_FORK_TOOL_NAME}\` (non-blocking; maxConcurrent=${binding.service.getMaxConcurrent()}, maxDepth=${binding.service.maxDepth}).`,
    `Track or coordinate children via \`${SUBAGENT_LIST_TOOL_NAME}\`, \`${SUBAGENT_WAIT_TOOL_NAME}\`, \`${SUBAGENT_SEND_MESSAGE_TOOL_NAME}\`, and \`${SUBAGENT_INTERRUPT_TOOL_NAME}\`.`,
  ].join(" ");
}

export async function executeSubagentTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceSubagentBinding,
  signal?: AbortSignal
): Promise<ApiToolExecResult> {
  const { sessionId, service } = binding;

  if (name === SUBAGENT_SPAWN_TOOL_NAME) {
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const providerKind =
      args.providerKind === "fork" || args.providerKind === "acp"
        ? (args.providerKind as SubagentProviderKind)
        : "spawn";
    const res = await service.launchSubagent({
      parentSessionId: sessionId,
      prompt,
      name: typeof args.name === "string" ? args.name : undefined,
      role: typeof args.role === "string" ? args.role : undefined,
      providerKind,
      providerId:
        typeof args.providerId === "string" && args.providerId.trim()
          ? (args.providerId.trim() as ProviderId)
          : undefined,
      modelId: typeof args.modelId === "string" ? args.modelId : undefined,
    });
    if (!res.ok) return { isError: true, outputText: res.error ?? "Failed to launch subagent." };
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          id: res.agent!.id,
          name: res.agent!.name,
          status: res.agent!.status,
          providerKind: res.agent!.providerKind,
          depth: res.agent!.depth,
          ...(res.agent!.modelId ? { modelId: res.agent!.modelId } : {}),
        },
        null,
        2
      ),
    };
  }

  if (name === SUBAGENT_FORK_TOOL_NAME) {
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const res = await service.launchSubagent({
      parentSessionId: sessionId,
      prompt,
      name: typeof args.name === "string" ? args.name : undefined,
      role: typeof args.role === "string" ? args.role : undefined,
      providerKind: "fork",
    });
    if (!res.ok) return { isError: true, outputText: res.error ?? "Failed to fork subagent." };
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          id: res.agent!.id,
          name: res.agent!.name,
          status: res.agent!.status,
          providerKind: res.agent!.providerKind,
          depth: res.agent!.depth,
          ...(res.agent!.modelId ? { modelId: res.agent!.modelId } : {}),
        },
        null,
        2
      ),
    };
  }

  if (name === SUBAGENT_LIST_TOOL_NAME) {
    const agents = service.listSubagents(sessionId);
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          running: service.getRunningCount(),
          maxConcurrent: service.getMaxConcurrent(),
          depth: binding.depth,
          maxDepth: service.maxDepth,
          agents: agents.map((a) => ({
            id: a.id,
            name: a.name,
            role: a.role,
            providerKind: a.providerKind,
            status: a.status,
            depth: a.depth,
            ...(a.modelId ? { modelId: a.modelId } : {}),
            ...(a.lastMessagePreview ? { lastMessagePreview: a.lastMessagePreview } : {}),
            messageCount: a.transcript.length,
            updatedAt: a.updatedAt,
          })),
        },
        null,
        2
      ),
    };
  }

  if (name === SUBAGENT_SEND_MESSAGE_TOOL_NAME) {
    const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
    const message = typeof args.message === "string" ? args.message : "";
    if (!agentId) return { isError: true, outputText: "veloom_send_agent_message requires `agentId`." };
    const res = await service.sendSubagentMessage(agentId, message, sessionId);
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === SUBAGENT_WAIT_TOOL_NAME) {
    const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
    const timeoutSec =
      typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec) ? args.timeoutSec : undefined;
    const res = await service.waitForAgent({
      parentSessionId: sessionId,
      agentId,
      timeoutSec,
      signal,
    });
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  if (name === SUBAGENT_INTERRUPT_TOOL_NAME) {
    const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
    if (!agentId) return { isError: true, outputText: "veloom_interrupt_agent requires `agentId`." };
    const res = service.interruptSubagent(agentId, sessionId);
    return { isError: !res.ok, outputText: JSON.stringify(res, null, 2) };
  }

  return { isError: true, outputText: `Unknown subagent tool: ${name}` };
}
