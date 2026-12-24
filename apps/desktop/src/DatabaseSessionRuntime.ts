import type { DatabaseSync } from "node:sqlite";
import type { SessionRunningState, TimelineBlock, ToolCallItem } from "@veloom/shared/Types.js";

export interface InterruptedSessionRow {
  sessionId: string;
  projectId: string;
  sessionTitle: string;
  runningState: SessionRunningState;
  updatedAt: string;
}

function parseRunningState(raw: unknown): SessionRunningState | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionRunningState> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const turnId = typeof parsed.turnId === "string" && parsed.turnId.trim() ? parsed.turnId.trim() : "";
    const startedAt = Number(parsed.startedAt);
    const lastStepAt = Number(parsed.lastStepAt);
    if (!turnId || !Number.isFinite(startedAt)) return null;
    return {
      turnId,
      startedAt,
      lastStepAt: Number.isFinite(lastStepAt) ? lastStepAt : startedAt,
      ...(parsed.phase === "starting" ||
      parsed.phase === "llm" ||
      parsed.phase === "tool" ||
      parsed.phase === "acp"
        ? { phase: parsed.phase }
        : {}),
      ...(Array.isArray(parsed.activeToolCallIds)
        ? { activeToolCallIds: parsed.activeToolCallIds.filter((id): id is string => typeof id === "string") }
        : {}),
      ...(Array.isArray(parsed.activeToolNames)
        ? {
            activeToolNames: parsed.activeToolNames.filter(
              (name): name is string => typeof name === "string"
            ),
          }
        : {}),
      ...(typeof parsed.providerId === "string" ? { providerId: parsed.providerId } : {}),
      ...(typeof parsed.modelId === "string" || parsed.modelId === null ? { modelId: parsed.modelId } : {}),
      ...(typeof parsed.pid === "number" && Number.isFinite(parsed.pid) ? { pid: parsed.pid } : {}),
      ...(Array.isArray(parsed.priorCrashTimestamps)
        ? {
            priorCrashTimestamps: parsed.priorCrashTimestamps.filter(
              (ts): ts is number => typeof ts === "number" && Number.isFinite(ts)
            ),
          }
        : {}),
      ...(typeof parsed.reconciledAt === "number" && Number.isFinite(parsed.reconciledAt)
        ? { reconciledAt: parsed.reconciledAt }
        : {}),
    };
  } catch {
    return null;
  }
}

export function getSessionPlanModeRow(db: DatabaseSync, sessionId: string): boolean {
  const row = db.prepare("SELECT plan_mode FROM sessions WHERE id = ?").get(sessionId) as
    | { plan_mode?: number }
    | undefined;
  return Boolean(Number(row?.plan_mode ?? 0));
}

export function setSessionPlanModeRow(db: DatabaseSync, sessionId: string, enabled: boolean): void {
  db.prepare("UPDATE sessions SET plan_mode = ? WHERE id = ?").run(enabled ? 1 : 0, sessionId);
}

export function getSessionRunningStateRow(db: DatabaseSync, sessionId: string): SessionRunningState | null {
  const row = db.prepare("SELECT running_state FROM sessions WHERE id = ?").get(sessionId) as
    | { running_state?: string | null }
    | undefined;
  return parseRunningState(row?.running_state);
}

export function setSessionRunningStateRow(
  db: DatabaseSync,
  sessionId: string,
  state: SessionRunningState
): void {
  db.prepare("UPDATE sessions SET running_state = ? WHERE id = ?").run(JSON.stringify(state), sessionId);
}

export function clearSessionRunningStateRow(db: DatabaseSync, sessionId: string): void {
  db.prepare("UPDATE sessions SET running_state = NULL WHERE id = ?").run(sessionId);
}

export function getSessionActiveGoalRow(db: DatabaseSync, sessionId: string): Record<string, unknown> | null {
  const row = db.prepare("SELECT active_goal_json FROM sessions WHERE id = ?").get(sessionId) as
    | { active_goal_json?: string | null }
    | undefined;
  if (typeof row?.active_goal_json !== "string" || !row.active_goal_json.trim()) return null;
  try {
    const parsed = JSON.parse(row.active_goal_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function setSessionActiveGoalRow(
  db: DatabaseSync,
  sessionId: string,
  goal: Record<string, unknown> | null
): void {
  db.prepare("UPDATE sessions SET active_goal_json = ? WHERE id = ?").run(
    goal ? JSON.stringify(goal) : null,
    sessionId
  );
}

export function listInterruptedSessionRows(db: DatabaseSync): InterruptedSessionRow[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, title, running_state, updated_at
       FROM sessions
       WHERE running_state IS NOT NULL AND archived = 0
       ORDER BY updated_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  const out: InterruptedSessionRow[] = [];
  for (const row of rows) {
    const parsed = parseRunningState(row.running_state);
    if (!parsed) continue;
    out.push({
      sessionId: String(row.id),
      projectId: String(row.project_id),
      sessionTitle: String(row.title ?? ""),
      runningState: parsed,
      updatedAt: String(row.updated_at ?? ""),
    });
  }
  return out;
}

export function updateMessageToolStateRow(
  db: DatabaseSync,
  messageId: string,
  toolCalls: readonly ToolCallItem[],
  blocks: readonly TimelineBlock[]
): void {
  db.prepare("UPDATE messages SET tool_calls_json = ?, blocks_json = ? WHERE id = ?").run(
    JSON.stringify(toolCalls),
    JSON.stringify(blocks),
    messageId
  );
}
