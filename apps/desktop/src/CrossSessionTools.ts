import type { ApiToolDefinition, ApiToolExecResult, TurnInbox } from "@veloom/acp-gateway";
import type { VeloomDatabase } from "./Database.js";
import { buildSessionTrajectory } from "./SessionTrajectory.js";

export const LIST_SESSIONS_TOOL_NAME = "veloom_list_sessions";
export const SESSION_SEARCH_TOOL_NAME = "veloom_session_search";
export const SESSION_TRACE_TOOL_NAME = "veloom_session_trace";
export const SESSION_SEND_MESSAGE_TOOL_NAME = "veloom_session_send_message";

export const CROSS_SESSION_TOOL_NAMES = new Set([
  LIST_SESSIONS_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_TRACE_TOOL_NAME,
  SESSION_SEND_MESSAGE_TOOL_NAME,
]);

export const CROSS_SESSION_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: LIST_SESSIONS_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List non-archived Veloom sessions (header-only paginated metadata: sessionId, projectId, projectName, title, providerId, modelId, messageCount, updatedAt, isRunning). Filter optionally by projectId or query.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID filter" },
        query: { type: "string", description: "Optional title/project substring filter" },
        limit: { type: "number", description: "Max sessions to return (1..50, default 20)" },
      },
    },
  },
  {
    name: SESSION_SEARCH_TOOL_NAME,
    kind: "search",
    concurrencySafe: true,
    description:
      "Search messages across non-archived workspace sessions (or within a specific sessionId) and return concise matching excerpts.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keyword or phrase" },
        sessionId: { type: "string", description: "Optional specific session ID to search within" },
        limit: { type: "number", description: "Max matches to return (1..30, default 10)" },
      },
      required: ["query"],
    },
  },
  {
    name: SESSION_TRACE_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "Inspect a non-archived session's concise turn outline, runtime statistics, and recent message excerpts via SessionTrajectory.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        limit: { type: "number", description: "Max recent turns to include (1..30, default 10)" },
      },
      required: ["sessionId"],
    },
  },
  {
    name: SESSION_SEND_MESSAGE_TOOL_NAME,
    kind: "other",
    concurrencySafe: false,
    description:
      "Send a runtime-attributed message to another non-archived user session. Rejects self, archived, and subagent-owned sessions. Delivers via steer when target is busy, or queues a follow-up and dispatches a turn when target is idle.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID (must not be the current session)" },
        message: { type: "string", description: "Message text to deliver to the target session" },
      },
      required: ["sessionId", "message"],
    },
  },
];

export function isCrossSessionTool(name: string): boolean {
  return CROSS_SESSION_TOOL_NAMES.has(name);
}

export function buildCrossSessionToolsPrompt(): string {
  return [
    `To inspect or coordinate with other Veloom sessions, use the native tools \`${LIST_SESSIONS_TOOL_NAME}\`, \`${SESSION_SEARCH_TOOL_NAME}\`, \`${SESSION_TRACE_TOOL_NAME}\`, and \`${SESSION_SEND_MESSAGE_TOOL_NAME}\`.`,
    "When sending a message to another session, inspect its metadata or trace first so you target the exact right sessionId.",
  ].join(" ");
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildExcerpt(content: string, query: string, maxLen = 220): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  const idx = flat.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${flat.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - 60);
  const end = Math.min(flat.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

export interface WorkspaceCrossSessionBinding {
  callerSessionId: string;
  callerTitle: string;
  currentProjectId?: string;
  db: Pick<
    VeloomDatabase,
    | "listProjects"
    | "getProject"
    | "listSessions"
    | "getSession"
    | "listMessages"
    | "searchMessages"
    | "listSessionUsageEvents"
  >;
  getInbox: (sessionId: string) => TurnInbox;
  isSessionActive: (sessionId: string) => boolean;
  isSubagentSession?: (sessionId: string) => boolean;
  dispatchIdleTurn: (sessionId: string) => void;
}

export function formatCrossSessionMessage(params: {
  fromSessionId: string;
  fromTitle: string;
  message: string;
}): string {
  return [
    `<cross_session_message from_session="${escapeXmlAttr(params.fromSessionId)}" from_title="${escapeXmlAttr(params.fromTitle)}">`,
    params.message.trim(),
    "</cross_session_message>",
  ].join("\n");
}

export function executeCrossSessionTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceCrossSessionBinding
): ApiToolExecResult {
  const { db, callerSessionId, callerTitle } = binding;

  if (name === LIST_SESSIONS_TOOL_NAME) {
    const projectIdFilter = typeof args.projectId === "string" ? args.projectId.trim() : "";
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const limit = Math.max(
      1,
      Math.min(
        50,
        Math.round(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 20)
      )
    );

    const projects = projectIdFilter
      ? [db.getProject(projectIdFilter)].filter((p): p is NonNullable<typeof p> => Boolean(p))
      : db.listProjects();

    const rows: Array<{
      sessionId: string;
      projectId: string;
      projectName: string;
      title: string;
      providerId: string;
      modelId: string | null;
      messageCount: number;
      updatedAt: string;
      isCurrentSession: boolean;
      isRunning: boolean;
    }> = [];

    for (const proj of projects) {
      const sessions = db.listSessions(proj.id);
      for (const sess of sessions) {
        if (sess.archived) continue;
        if (binding.isSubagentSession?.(sess.id)) continue;
        if (
          query &&
          !sess.title.toLowerCase().includes(query) &&
          !proj.name.toLowerCase().includes(query) &&
          !sess.id.toLowerCase().includes(query)
        ) {
          continue;
        }
        rows.push({
          sessionId: sess.id,
          projectId: proj.id,
          projectName: proj.name,
          title: sess.title,
          providerId: sess.providerId,
          modelId: sess.modelId,
          messageCount: sess.messageCount ?? 0,
          updatedAt: sess.updatedAt,
          isCurrentSession: sess.id === callerSessionId,
          isRunning: binding.isSessionActive(sess.id),
        });
      }
    }

    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const sliced = rows.slice(0, limit);
    return {
      outputText: JSON.stringify(
        { ok: true, total: rows.length, returned: sliced.length, sessions: sliced },
        null,
        2
      ),
    };
  }

  if (name === SESSION_SEARCH_TOOL_NAME) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return { isError: true, outputText: "veloom_session_search requires a non-empty `query`." };
    }
    const targetSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const limit = Math.max(
      1,
      Math.min(
        30,
        Math.round(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 10)
      )
    );

    if (targetSessionId) {
      if (binding.isSubagentSession?.(targetSessionId)) {
        return { isError: true, outputText: `Session "${targetSessionId}" is owned by a subagent.` };
      }
      const sess = db.getSession(targetSessionId);
      if (!sess || sess.archived) {
        return { isError: true, outputText: `Session "${targetSessionId}" not found or archived.` };
      }
      const proj = db.getProject(sess.projectId);
      const qLower = query.toLowerCase();
      const hits = db
        .listMessages(targetSessionId)
        .filter((m) => m.content.toLowerCase().includes(qLower))
        .slice(-limit)
        .reverse()
        .map((m) => ({
          messageId: m.id,
          sessionId: sess.id,
          projectId: sess.projectId,
          projectName: proj?.name ?? "",
          sessionTitle: sess.title,
          role: m.role,
          snippet: buildExcerpt(m.content, query),
          createdAt: m.createdAt,
        }));
      return { outputText: JSON.stringify({ ok: true, query, count: hits.length, hits }, null, 2) };
    }

    const rawHits = db.searchMessages(query, binding.currentProjectId ?? null, limit * 2);
    const filtered = rawHits
      .filter((hit) => {
        if (binding.isSubagentSession?.(hit.sessionId)) return false;
        const sess = db.getSession(hit.sessionId);
        return Boolean(sess && !sess.archived);
      })
      .slice(0, limit);
    return {
      outputText: JSON.stringify({ ok: true, query, count: filtered.length, hits: filtered }, null, 2),
    };
  }

  if (name === SESSION_TRACE_TOOL_NAME) {
    const targetSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (!targetSessionId) {
      return { isError: true, outputText: "veloom_session_trace requires a non-empty `sessionId`." };
    }
    if (binding.isSubagentSession?.(targetSessionId)) {
      return { isError: true, outputText: `Session "${targetSessionId}" is owned by a subagent.` };
    }
    const sess = db.getSession(targetSessionId);
    if (!sess || sess.archived) {
      return { isError: true, outputText: `Session "${targetSessionId}" not found or archived.` };
    }
    const limit = Math.max(
      1,
      Math.min(
        30,
        Math.round(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 10)
      )
    );
    const messages = db.listMessages(targetSessionId);
    const usageEvents = db.listSessionUsageEvents(targetSessionId);
    const trajectory = buildSessionTrajectory(targetSessionId, messages, usageEvents);
    const recentTurns = trajectory.turns.slice(-limit);
    const recentMessages = messages.slice(-Math.min(limit * 2, 12)).map((m) => ({
      id: m.id,
      role: m.role,
      createdAt: m.createdAt,
      excerpt: m.content.replace(/\s+/g, " ").trim().slice(0, 320),
    }));
    const proj = db.getProject(sess.projectId);
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          session: {
            sessionId: sess.id,
            title: sess.title,
            projectId: sess.projectId,
            projectName: proj?.name ?? "",
            providerId: sess.providerId,
            modelId: sess.modelId,
            isRunning: binding.isSessionActive(sess.id),
          },
          stats: trajectory.stats,
          totalTurns: trajectory.turns.length,
          turns: recentTurns,
          recentMessages,
        },
        null,
        2
      ),
    };
  }

  if (name === SESSION_SEND_MESSAGE_TOOL_NAME) {
    const targetSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!targetSessionId) {
      return { isError: true, outputText: "veloom_session_send_message requires a non-empty `sessionId`." };
    }
    if (!message) {
      return { isError: true, outputText: "veloom_session_send_message requires a non-empty `message`." };
    }
    if (targetSessionId === callerSessionId) {
      return {
        isError: true,
        outputText: "Rejected: cannot send a cross-session message to the current session itself.",
      };
    }
    if (binding.isSubagentSession?.(targetSessionId)) {
      return {
        isError: true,
        outputText: "Rejected: target session is owned by a subagent. Use veloom_send_agent_message instead.",
      };
    }
    const target = db.getSession(targetSessionId);
    if (!target) {
      return { isError: true, outputText: `Target session "${targetSessionId}" not found.` };
    }
    if (target.archived) {
      return {
        isError: true,
        outputText: `Rejected: target session "${targetSessionId}" is archived and cannot receive messages.`,
      };
    }

    const attributed = formatCrossSessionMessage({
      fromSessionId: callerSessionId,
      fromTitle: callerTitle || callerSessionId,
      message,
    });
    const inbox = binding.getInbox(targetSessionId);
    if (binding.isSessionActive(targetSessionId)) {
      const item = inbox.steer(attributed, "cross-session");
      return {
        outputText: JSON.stringify(
          {
            ok: true,
            targetSessionId: target.id,
            targetTitle: target.title,
            deliveryMode: "steer",
            inboxItemId: item.id,
          },
          null,
          2
        ),
      };
    }

    const item = inbox.followup(attributed, "cross-session");
    binding.dispatchIdleTurn(targetSessionId);
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          targetSessionId: target.id,
          targetTitle: target.title,
          deliveryMode: "followup_dispatched",
          inboxItemId: item.id,
        },
        null,
        2
      ),
    };
  }

  return { isError: true, outputText: `Unknown cross-session tool: ${name}` };
}
