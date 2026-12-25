import type { ApiToolDefinition, ApiToolExecResult, TurnInbox } from "@veloom/acp-gateway";
import { historyId, scopedHistory } from "./ConversationHistory.js";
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

export const MAX_CROSS_SESSION_HOP_DEPTH = 2;
export const MAX_CONSECUTIVE_CROSS_SESSION_WAKES = 4;
export const MAX_CROSS_SESSION_SENDS_PER_WINDOW = 6;
export const CROSS_SESSION_RATE_WINDOW_MS = 60_000;

export interface CrossSessionDispatchGuardOptions {
  maxHopDepth?: number;
  maxConsecutiveWakes?: number;
  maxSendsPerWindow?: number;
  rateWindowMs?: number;
  now?: () => number;
}

export type CrossSessionDispatchDecision =
  | { ok: true; nextHopDepth: number; consecutiveWakes: number }
  | {
      ok: false;
      errorCode: "hop_limit_exceeded" | "consecutive_wakeup_limit_exceeded" | "rate_limit_exceeded";
      error: string;
      details: Record<string, number>;
    };

export class CrossSessionDispatchGuard {
  readonly maxHopDepth: number;
  readonly maxConsecutiveWakes: number;
  readonly maxSendsPerWindow: number;
  readonly rateWindowMs: number;
  private readonly now: () => number;
  private readonly activeHopBySession = new Map<string, number>();
  private readonly pendingHopBySession = new Map<string, number>();
  private readonly consecutiveWakesBySession = new Map<string, number>();
  private readonly sendTimestampsByCaller = new Map<string, number[]>();

  constructor(options: CrossSessionDispatchGuardOptions = {}) {
    this.maxHopDepth = Math.max(1, Math.trunc(options.maxHopDepth ?? MAX_CROSS_SESSION_HOP_DEPTH));
    this.maxConsecutiveWakes = Math.max(
      1,
      Math.trunc(options.maxConsecutiveWakes ?? MAX_CONSECUTIVE_CROSS_SESSION_WAKES)
    );
    this.maxSendsPerWindow = Math.max(
      1,
      Math.trunc(options.maxSendsPerWindow ?? MAX_CROSS_SESSION_SENDS_PER_WINDOW)
    );
    this.rateWindowMs = Math.max(1000, Math.trunc(options.rateWindowMs ?? CROSS_SESSION_RATE_WINDOW_MS));
    this.now = options.now ?? (() => Date.now());
  }

  onHumanTurn(sessionId: string): void {
    this.consecutiveWakesBySession.delete(sessionId);
    this.activeHopBySession.delete(sessionId);
    this.pendingHopBySession.delete(sessionId);
  }

  beginTurn(sessionId: string, text?: string): number {
    const pending = this.pendingHopBySession.get(sessionId) ?? 0;
    this.pendingHopBySession.delete(sessionId);
    const parsed = text ? extractCrossSessionHopDepth(text) : 0;
    const hop = Math.max(pending, parsed);
    if (hop > 0) this.activeHopBySession.set(sessionId, hop);
    else this.activeHopBySession.delete(sessionId);
    return hop;
  }

  endTurn(sessionId: string): void {
    this.activeHopBySession.delete(sessionId);
  }

  getActiveHopDepth(sessionId: string): number {
    return Math.max(
      this.activeHopBySession.get(sessionId) ?? 0,
      this.pendingHopBySession.get(sessionId) ?? 0
    );
  }

  getConsecutiveWakeCount(sessionId: string): number {
    return this.consecutiveWakesBySession.get(sessionId) ?? 0;
  }

  disposeSession(sessionId: string): void {
    this.activeHopBySession.delete(sessionId);
    this.pendingHopBySession.delete(sessionId);
    this.consecutiveWakesBySession.delete(sessionId);
    this.sendTimestampsByCaller.delete(sessionId);
  }

  tryRecordDispatch(params: {
    callerSessionId: string;
    targetSessionId: string;
    callerHopDepth?: number;
    targetActive?: boolean;
  }): CrossSessionDispatchDecision {
    const safeCallerHop =
      typeof params.callerHopDepth === "number" && Number.isFinite(params.callerHopDepth)
        ? Math.max(0, Math.trunc(params.callerHopDepth))
        : 0;
    const currentHop = Math.max(safeCallerHop, this.getActiveHopDepth(params.callerSessionId));
    const nextHopDepth = currentHop + 1;
    if (nextHopDepth > this.maxHopDepth) {
      return {
        ok: false,
        errorCode: "hop_limit_exceeded",
        error: `Rejected: cross-session hop depth ${nextHopDepth} exceeds maximum allowed depth (${this.maxHopDepth}). A human turn is required to continue further hops.`,
        details: { currentHopDepth: currentHop, nextHopDepth, maxHopDepth: this.maxHopDepth },
      };
    }

    const consecutiveWakes = this.consecutiveWakesBySession.get(params.targetSessionId) ?? 0;
    if (consecutiveWakes >= this.maxConsecutiveWakes) {
      return {
        ok: false,
        errorCode: "consecutive_wakeup_limit_exceeded",
        error: `Rejected: target session "${params.targetSessionId}" reached the maximum consecutive autonomous cross-session wakeups (${consecutiveWakes}/${this.maxConsecutiveWakes}). A human message resets this limit.`,
        details: { consecutiveWakes, maxConsecutiveWakes: this.maxConsecutiveWakes },
      };
    }

    const nowMs = this.now();
    const cutoff = nowMs - this.rateWindowMs;
    const recent = (this.sendTimestampsByCaller.get(params.callerSessionId) ?? []).filter(
      (ts) => ts > cutoff
    );
    if (recent.length >= this.maxSendsPerWindow) {
      const oldest = recent[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + this.rateWindowMs - nowMs);
      this.sendTimestampsByCaller.set(params.callerSessionId, recent);
      return {
        ok: false,
        errorCode: "rate_limit_exceeded",
        error: `Rejected: cross-session send rate limit exceeded (${recent.length}/${this.maxSendsPerWindow} within ${Math.round(this.rateWindowMs / 1000)}s). Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
        details: {
          recentSends: recent.length,
          maxSendsPerWindow: this.maxSendsPerWindow,
          windowMs: this.rateWindowMs,
          retryAfterMs,
        },
      };
    }

    recent.push(nowMs);
    this.sendTimestampsByCaller.set(params.callerSessionId, recent);
    const nextWakes = consecutiveWakes + 1;
    this.consecutiveWakesBySession.set(params.targetSessionId, nextWakes);
    const prevPending = this.pendingHopBySession.get(params.targetSessionId) ?? 0;
    this.pendingHopBySession.set(params.targetSessionId, Math.max(prevPending, nextHopDepth));
    if (params.targetActive) {
      const prevActive = this.activeHopBySession.get(params.targetSessionId) ?? 0;
      this.activeHopBySession.set(params.targetSessionId, Math.max(prevActive, nextHopDepth));
    }
    return { ok: true, nextHopDepth, consecutiveWakes: nextWakes };
  }
}

const defaultGuardsByDb = new WeakMap<object, CrossSessionDispatchGuard>();

function getGuardForBinding(binding: WorkspaceCrossSessionBinding): CrossSessionDispatchGuard {
  if (binding.guard) return binding.guard;
  let guard = defaultGuardsByDb.get(binding.db);
  if (!guard) {
    guard = new CrossSessionDispatchGuard();
    defaultGuardsByDb.set(binding.db, guard);
  }
  return guard;
}

export function extractCrossSessionHopDepth(text: string): number {
  let maxDepth = 0;
  const re = /<cross_session_message\b[^>]*\bhop_depth="(\d+)"/gi;
  for (const match of text.matchAll(re)) {
    const parsed = Number.parseInt(match[1] ?? "0", 10);
    if (Number.isFinite(parsed) && parsed > maxDepth) maxDepth = parsed;
  }
  return maxDepth;
}

export interface WorkspaceCrossSessionBinding {
  callerSessionId: string;
  callerTitle: string;
  currentProjectId?: string;
  currentHopDepth?: number;
  getCurrentHopDepth?: () => number;
  isCallerPlanMode?: () => boolean;
  isSendAllowed?: () => boolean;
  guard?: CrossSessionDispatchGuard;
  db: Pick<
    VeloomDatabase,
    | "listProjects"
    | "getProject"
    | "listSessions"
    | "getSession"
    | "listMessages"
    | "searchMessages"
    | "listSessionUsageEvents"
  > & {
    historyScope?: VeloomDatabase["historyScope"];
  };
  getInbox: (sessionId: string) => TurnInbox;
  isSessionActive: (sessionId: string) => boolean;
  isSubagentSession?: (sessionId: string) => boolean;
  dispatchIdleTurn: (sessionId: string) => void;
}

export function formatCrossSessionMessage(params: {
  fromSessionId: string;
  fromTitle: string;
  message: string;
  hopDepth?: number;
}): string {
  const hopAttr =
    typeof params.hopDepth === "number" && Number.isFinite(params.hopDepth) && params.hopDepth > 0
      ? ` hop_depth="${Math.trunc(params.hopDepth)}"`
      : "";
  return [
    `<cross_session_message from_session="${escapeXmlAttr(params.fromSessionId)}" from_title="${escapeXmlAttr(params.fromTitle)}"${hopAttr}>`,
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
  const scopedProjectId = binding.currentProjectId?.trim() || "";
  const isLoomiCaller = callerSessionId.startsWith("loomi:") || callerSessionId.startsWith("loomi-scope:");
  if (!scopedProjectId || isLoomiCaller) {
    return {
      isError: true,
      outputText: "Rejected: cross-session tools require a project-scoped interactive chat session.",
    };
  }

  const getScopedMessages = (sessionId: string) => {
    const raw = db.listMessages(sessionId);
    try {
      return scopedHistory(raw, db.historyScope?.(sessionId) ?? null);
    } catch {
      return [];
    }
  };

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

    const projects =
      projectIdFilter && projectIdFilter !== scopedProjectId
        ? []
        : [db.getProject(scopedProjectId)].filter((p): p is NonNullable<typeof p> => Boolean(p));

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
      if (sess.projectId !== scopedProjectId) {
        return {
          isError: true,
          outputText: `Rejected: session "${targetSessionId}" belongs to another project.`,
        };
      }
      const proj = db.getProject(sess.projectId);
      const qLower = query.toLowerCase();
      const hits = getScopedMessages(targetSessionId)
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

    const rawHits = db.searchMessages(query, scopedProjectId, limit * 2, {
      projectId: scopedProjectId,
      excludeArchived: true,
    });
    const allowedIdsBySession = new Map<string, Set<string>>();
    const filtered = rawHits
      .filter((hit) => {
        if (binding.isSubagentSession?.(hit.sessionId)) return false;
        const sess = db.getSession(hit.sessionId);
        if (!sess || sess.archived) return false;
        if (sess.projectId !== scopedProjectId) return false;
        let allowed = allowedIdsBySession.get(hit.sessionId);
        if (!allowed) {
          allowed = new Set(getScopedMessages(hit.sessionId).map((m) => historyId(m)));
          allowedIdsBySession.set(hit.sessionId, allowed);
        }
        if (allowed.size > 0 && !allowed.has(hit.messageId)) {
          // Also match original message id if hit.messageId is the row id while historyId uses originMessageId.
          const scopedMsgs = getScopedMessages(hit.sessionId);
          if (!scopedMsgs.some((m) => m.id === hit.messageId)) return false;
        }
        return true;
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
    if (sess.projectId !== scopedProjectId) {
      return {
        isError: true,
        outputText: `Rejected: session "${targetSessionId}" belongs to another project.`,
      };
    }
    const limit = Math.max(
      1,
      Math.min(
        30,
        Math.round(typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 10)
      )
    );
    const messages = getScopedMessages(targetSessionId);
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
    const callerPlanMode = Boolean(
      binding.isCallerPlanMode?.() ?? db.getSession?.(callerSessionId)?.planMode
    );
    if (callerPlanMode) {
      return {
        isError: true,
        outputText:
          "Rejected: cannot send cross-session messages while Plan Mode is active (read-only research).",
      };
    }
    if (binding.isSendAllowed && !binding.isSendAllowed()) {
      return {
        isError: true,
        outputText:
          "Rejected: cross-session message dispatch is disabled for read-only or no-commands turns.",
      };
    }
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
    if (target.projectId !== scopedProjectId) {
      return {
        isError: true,
        outputText: `Rejected: target session "${targetSessionId}" belongs to another project.`,
      };
    }

    const targetActive = binding.isSessionActive(targetSessionId);
    const guard = getGuardForBinding(binding);
    const staticHop =
      typeof binding.currentHopDepth === "number" && Number.isFinite(binding.currentHopDepth)
        ? Math.max(0, Math.trunc(binding.currentHopDepth))
        : 0;
    const rawDynamicHop = binding.getCurrentHopDepth?.();
    const dynamicHop =
      typeof rawDynamicHop === "number" && Number.isFinite(rawDynamicHop)
        ? Math.max(0, Math.trunc(rawDynamicHop))
        : 0;
    const decision = guard.tryRecordDispatch({
      callerSessionId,
      targetSessionId,
      callerHopDepth: Math.max(staticHop, dynamicHop),
      targetActive,
    });
    if (!decision.ok) {
      return {
        isError: true,
        outputText: JSON.stringify(
          {
            ok: false,
            errorCode: decision.errorCode,
            error: decision.error,
            ...decision.details,
          },
          null,
          2
        ),
      };
    }

    const attributed = formatCrossSessionMessage({
      fromSessionId: callerSessionId,
      fromTitle: callerTitle || callerSessionId,
      message,
      hopDepth: decision.nextHopDepth,
    });
    const inbox = binding.getInbox(targetSessionId);
    if (targetActive) {
      const item = inbox.steer(attributed, "cross-session");
      return {
        outputText: JSON.stringify(
          {
            ok: true,
            targetSessionId: target.id,
            targetTitle: target.title,
            deliveryMode: "steer",
            hopDepth: decision.nextHopDepth,
            consecutiveWakes: decision.consecutiveWakes,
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
          hopDepth: decision.nextHopDepth,
          consecutiveWakes: decision.consecutiveWakes,
          inboxItemId: item.id,
        },
        null,
        2
      ),
    };
  }

  return { isError: true, outputText: `Unknown cross-session tool: ${name}` };
}
