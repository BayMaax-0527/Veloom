import type { SessionGoalState, SessionGoalStatus } from "@veloom/shared/Types.js";
import type { ReplicationFile } from "./ReplicationFiles.js";

export const DEFAULT_GOAL_MAX_ROUNDS = 10;
export const MAX_GOAL_ROUNDS_CAP = 50;
export const BLOCKED_CHECK_FLOOR = 2;

export const VALID_GOAL_STATUSES = new Set<SessionGoalStatus>([
  "active",
  "paused",
  "waiting_user",
  "blocked",
  "complete",
]);

export type GoalSlashParseResult =
  | { matched: false }
  | { matched: true; action: "status" | "pause" | "resume" | "clear" }
  | { matched: true; action: "create"; objective: string };

/**
 * Strictly parses ASCII `/goal`, `/goal <objective>`, `/goal pause`, `/goal resume`, `/goal clear`.
 * Zero natural-language prefix heuristics.
 */
export function parseGoalSlashCommand(text: string): GoalSlashParseResult {
  const trimmed = text.trim();
  if (/^\/goal$/i.test(trimmed)) return { matched: true, action: "status" };
  const match = /^\/goal\s+([\s\S]+)$/i.exec(trimmed);
  if (!match) return { matched: false };
  const arg = match[1]!.trim();
  const lower = arg.toLowerCase();
  if (lower === "status") return { matched: true, action: "status" };
  if (lower === "pause") return { matched: true, action: "pause" };
  if (lower === "resume") return { matched: true, action: "resume" };
  if (lower === "clear" || lower === "off" || lower === "stop") {
    return { matched: true, action: "clear" };
  }
  return { matched: true, action: "create", objective: arg };
}

export function clampGoalMaxRounds(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_GOAL_MAX_ROUNDS;
  return Math.max(1, Math.min(MAX_GOAL_ROUNDS_CAP, Math.round(raw)));
}

export function parsePersistedGoal(
  sessionId: string,
  raw: Record<string, unknown> | null | undefined
): SessionGoalState | null {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
  const objective = typeof raw.objective === "string" && raw.objective.trim() ? raw.objective.trim() : "";
  if (!id || !objective) return null;
  const status: SessionGoalStatus = VALID_GOAL_STATUSES.has(raw.status as SessionGoalStatus)
    ? (raw.status as SessionGoalStatus)
    : "paused";
  const revision =
    typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 1
      ? raw.revision
      : 1;
  const roundCount =
    typeof raw.roundCount === "number" && Number.isInteger(raw.roundCount) && raw.roundCount >= 0
      ? raw.roundCount
      : 0;
  const maxRounds = clampGoalMaxRounds(typeof raw.maxRounds === "number" ? raw.maxRounds : undefined);
  const consecutiveBlockedChecks =
    typeof raw.consecutiveBlockedChecks === "number" &&
    Number.isInteger(raw.consecutiveBlockedChecks) &&
    raw.consecutiveBlockedChecks >= 0
      ? raw.consecutiveBlockedChecks
      : 0;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
  const q = raw.question as SessionGoalState["question"];
  const question =
    q &&
    q.sessionId === sessionId &&
    typeof q.id === "string" &&
    typeof q.question === "string" &&
    (q.mode === "blocking" || q.mode === "timed") &&
    (!q.options ||
      (Array.isArray(q.options) && q.options.every((option) => typeof option?.label === "string")))
      ? q
      : undefined;
  return {
    id,
    sessionId,
    ...(question ? { question } : {}),
    ...(Array.isArray(raw.questionAnswers)
      ? { questionAnswers: raw.questionAnswers.filter((value): value is string => typeof value === "string") }
      : {}),
    objective,
    ...(raw.replication &&
    typeof raw.replication === "object" &&
    "mode" in raw.replication &&
    (raw.replication.mode === "replicate" || raw.replication.mode === "replay")
      ? {
          replication: {
            mode: raw.replication.mode,
            ...("skillId" in raw.replication && typeof raw.replication.skillId === "string"
              ? { skillId: raw.replication.skillId }
              : {}),
            ...("inputMessageId" in raw.replication && typeof raw.replication.inputMessageId === "string"
              ? { inputMessageId: raw.replication.inputMessageId }
              : {}),
            ...("supplementIds" in raw.replication && Array.isArray(raw.replication.supplementIds)
              ? {
                  supplementIds: raw.replication.supplementIds.filter(
                    (id): id is string => typeof id === "string"
                  ),
                }
              : {}),
          },
        }
      : {}),
    status,
    // Restart safety invariant: goals loaded from SQLite ALWAYS start disarmed!
    activation: "disarmed",
    revision,
    roundCount,
    maxRounds,
    consecutiveBlockedChecks,
    ...(typeof raw.lastProgressSummary === "string" && raw.lastProgressSummary.trim()
      ? { lastProgressSummary: raw.lastProgressSummary.trim() }
      : {}),
    ...(typeof raw.blockedReason === "string" && raw.blockedReason.trim()
      ? { blockedReason: raw.blockedReason.trim() }
      : {}),
    updatedAt,
  };
}

function suspendedRows(raw: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return Array.isArray(raw?.suspendedGoals)
    ? raw.suspendedGoals.filter((row) => row && typeof row === "object")
    : [];
}

export function parseSuspendedGoals(sessionId: string, raw: Record<string, unknown> | null | undefined) {
  return suspendedRows(raw)
    .map((row) => parsePersistedGoal(sessionId, row))
    .filter((goal): goal is SessionGoalState => goal !== null && goal.status !== "complete");
}

export function hasPendingGoalRun(raw: Record<string, unknown> | null | undefined, runId: string) {
  return [raw, ...suspendedRows(raw)].some((goal) => goal?.id === runId && goal.status !== "complete");
}

export function serializeGoalForDb(
  goal: SessionGoalState,
  suspended?: SessionGoalState[]
): Record<string, unknown> {
  return {
    ...(suspended?.length ? { suspendedGoals: suspended.map((item) => serializeGoalForDb(item)) } : {}),
    id: goal.id,
    ...(goal.question ? { question: goal.question } : {}),
    ...(goal.questionAnswers ? { questionAnswers: goal.questionAnswers } : {}),
    sessionId: goal.sessionId,
    objective: goal.objective,
    ...(goal.replication ? { replication: goal.replication } : {}),
    status: goal.status,
    revision: goal.revision,
    roundCount: goal.roundCount,
    maxRounds: goal.maxRounds,
    consecutiveBlockedChecks: goal.consecutiveBlockedChecks,
    ...(goal.lastProgressSummary ? { lastProgressSummary: goal.lastProgressSummary } : {}),
    ...(goal.blockedReason ? { blockedReason: goal.blockedReason } : {}),
    updatedAt: goal.updatedAt,
  };
}

export function buildGoalRoundPrompt(goal: SessionGoalState): string {
  const safeId = goal.id.replace(/["<>]/g, "");
  return [
    `<goal_round goal_id="${safeId}" round="${goal.roundCount}" max_rounds="${goal.maxRounds}" revision="${goal.revision}">`,
    `Objective: ${goal.objective}`,
    ...(goal.lastProgressSummary ? [`Last progress summary: ${goal.lastProgressSummary}`] : []),
    "Continue advancing this continuous goal using all available workspace tools, skills, and subagents as needed.",
    `When you finish this round, call \`veloom_update_goal\` with \`expectedRevision: ${goal.revision}\` to record your \`progressSummary\`, or set \`status: "complete"\` once the objective is fully verified.`,
    "</goal_round>",
  ].join("\n");
}

export interface GoalSlashHandlerContext {
  sessionExists: (sessionId: string) => boolean;
  getGoal: (sessionId: string) => SessionGoalState | null;
  createGoal: (
    sessionId: string,
    objective: string,
    options?: { initialRoundCount?: number }
  ) => { ok: boolean; goal?: SessionGoalState; error?: string };
  pauseGoal: (sessionId: string) => { ok: boolean; goal?: SessionGoalState; error?: string };
  resumeGoal: (
    sessionId: string,
    options?: { advanceRound?: boolean }
  ) => { ok: boolean; goal?: SessionGoalState; error?: string };
  clearGoal: (sessionId: string) => { ok: boolean; cleared: boolean };
  emitNotice: (severity: "info" | "warning", title: string, description: string) => void;
}

export function applyGoalSlashCommand(
  ctx: GoalSlashHandlerContext,
  sessionId: string,
  text: string,
  isRetry: boolean
): { handled: boolean; text: string } {
  if (isRetry) return { handled: false, text };
  const parsed = parseGoalSlashCommand(text);
  if (!parsed.matched) return { handled: false, text };
  if (!ctx.sessionExists(sessionId)) return { handled: false, text };

  if (parsed.action === "status") {
    const goal = ctx.getGoal(sessionId);
    ctx.emitNotice(
      "info",
      "Goal Status",
      goal
        ? `[${goal.status}/${goal.activation}] Round ${goal.roundCount}/${goal.maxRounds}: ${goal.objective}`
        : "No active continuous goal in this session."
    );
    return { handled: true, text: "" };
  }
  if (parsed.action === "pause") {
    const res = ctx.pauseGoal(sessionId);
    ctx.emitNotice(
      "info",
      "Goal Paused",
      res.ok ? `Paused goal: ${res.goal?.objective ?? ""}` : (res.error ?? "No goal to pause.")
    );
    return { handled: true, text: "" };
  }
  if (parsed.action === "clear") {
    const res = ctx.clearGoal(sessionId);
    ctx.emitNotice(
      "info",
      "Goal Cleared",
      res.cleared ? "Cleared continuous goal for this session." : "No active goal to clear."
    );
    return { handled: true, text: "" };
  }
  if (parsed.action === "resume") {
    const res = ctx.resumeGoal(sessionId, { advanceRound: true });
    if (!res.ok || !res.goal) {
      ctx.emitNotice("warning", "Goal Resume", res.error ?? "No goal exists to resume.");
      return { handled: true, text: "" };
    }
    if (res.goal.status === "waiting_user") return { handled: true, text: "" };
    return { handled: false, text: buildGoalRoundPrompt(res.goal) };
  }
  if (parsed.action !== "create") return { handled: true, text: "" };

  const created = ctx.createGoal(sessionId, parsed.objective, { initialRoundCount: 1 });
  if (!created.ok) {
    ctx.emitNotice("warning", "Goal Creation Failed", created.error ?? "Unable to create goal.");
    return { handled: true, text: "" };
  }
  return { handled: false, text: parsed.objective };
}

export function readReplicationFiles(raw: unknown): ReplicationFile[] | undefined {
  if (!Array.isArray(raw)) return;
  return raw.filter(
    (file) =>
      typeof file?.path === "string" &&
      typeof file.identity === "string" &&
      typeof file.manual === "boolean" &&
      (file.role === undefined || file.role === "source" || file.role === "target")
  );
}
