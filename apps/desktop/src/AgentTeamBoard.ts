import { randomUUID } from "node:crypto";
import type { AgentTeamBoardState, AgentTeamTask, AgentTeamTaskStatus } from "@veloom/shared/Types.js";

const VALID_TASK_STATUSES = new Set<AgentTeamTaskStatus>(["pending", "in_progress", "completed", "blocked"]);

function normalizeWriteScope(raw: string): string {
  const unified = raw.trim().replaceAll("\\", "/");
  const stripped = unified.replace(/^\.\/+/, "").replace(/\/+$/, "");
  return stripped || ".";
}

function sanitizeWriteScopes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) continue;
    const norm = normalizeWriteScope(item);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeBlockedBy(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function scopesOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*" || a === "." || b === ".") return true;
  const baseA = a.replace(/\/\*+$/, "");
  const baseB = b.replace(/\/\*+$/, "");
  if (baseA === baseB) return true;
  return baseA.startsWith(`${baseB}/`) || baseB.startsWith(`${baseA}/`);
}

function detectWriteScopeOverlaps(
  candidateId: string,
  candidateOwner: string | undefined,
  candidateScopes: readonly string[] | undefined,
  existingTasks: readonly AgentTeamTask[]
): string[] {
  if (!candidateScopes || candidateScopes.length === 0) return [];
  const warnings: string[] = [];
  for (const other of existingTasks) {
    if (other.id === candidateId || other.status === "completed") continue;
    if (!other.writeScopes || other.writeScopes.length === 0) continue;
    const overlapping: string[] = [];
    for (const sA of candidateScopes) {
      for (const sB of other.writeScopes) {
        if (scopesOverlap(sA, sB)) overlapping.push(`${sA} <-> ${sB}`);
      }
    }
    if (overlapping.length > 0) {
      const ownerTag = other.owner ? ` (owner: ${other.owner})` : "";
      const selfTag = candidateOwner ? ` for owner ${candidateOwner}` : "";
      warnings.push(
        `Advisory writeScopes overlap${selfTag} with task ${other.id} "${other.title}"${ownerTag}: ${overlapping.slice(0, 3).join(", ")}`
      );
    }
  }
  return warnings;
}

function wouldCreateCycle(
  tasks: ReadonlyMap<string, AgentTeamTask>,
  taskId: string,
  nextBlockedBy: readonly string[]
): boolean {
  const visited = new Set<string>();
  const stack = [...nextBlockedBy];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === taskId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const node = tasks.get(current);
    if (!node) continue;
    for (const dep of node.blockedBy) stack.push(dep);
  }
  return false;
}

interface InternalBoard {
  enabled: boolean;
  tasks: Map<string, AgentTeamTask>;
}

export interface AgentTeamBoardOptions {
  onUpdated?: (board: AgentTeamBoardState) => void;
}

export interface TeamTaskCreateInput {
  title: string;
  description?: string;
  owner?: string;
  blockedBy?: string[];
  writeScopes?: string[];
}

export interface TeamTaskUpdateInput {
  taskId: string;
  expectedRevision: number;
  title?: string;
  description?: string;
  status?: AgentTeamTaskStatus;
  owner?: string | null;
  blockedBy?: string[];
  writeScopes?: string[] | null;
}

export interface TeamTaskMutationResult {
  ok: boolean;
  task?: AgentTeamTask;
  overlapWarnings?: string[];
  conflictCurrentRevision?: number;
  error?: string;
}

export class AgentTeamBoard {
  private readonly boards = new Map<string, InternalBoard>();
  private readonly onUpdated?: (board: AgentTeamBoardState) => void;

  constructor(options: AgentTeamBoardOptions = {}) {
    this.onUpdated = options.onUpdated;
  }

  private getOrCreate(sessionId: string): InternalBoard {
    let board = this.boards.get(sessionId);
    if (!board) {
      board = { enabled: false, tasks: new Map() };
      this.boards.set(sessionId, board);
    }
    return board;
  }

  setTeamMode(sessionId: string, enabled: boolean): AgentTeamBoardState {
    const board = this.getOrCreate(sessionId);
    board.enabled = Boolean(enabled);
    const snap = this.getBoard(sessionId);
    this.emit(snap);
    return snap;
  }

  isTeamModeEnabled(sessionId: string): boolean {
    return this.boards.get(sessionId)?.enabled ?? false;
  }

  getBoard(sessionId: string): AgentTeamBoardState {
    const board = this.boards.get(sessionId);
    const tasks = board ? [...board.tasks.values()].map((t) => this.cloneTask(t)) : [];
    return { sessionId, enabled: board?.enabled ?? false, tasks };
  }

  createTask(sessionId: string, input: TeamTaskCreateInput): TeamTaskMutationResult {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) return { ok: false, error: "Task title is required." };

    const board = this.getOrCreate(sessionId);
    const blockedBy = sanitizeBlockedBy(input.blockedBy);
    for (const depId of blockedBy) {
      if (!board.tasks.has(depId)) {
        return { ok: false, error: `Unknown blockedBy task ID "${depId}".` };
      }
    }

    const id = `task_${randomUUID().slice(0, 8)}`;
    const owner = typeof input.owner === "string" && input.owner.trim() ? input.owner.trim() : undefined;
    const writeScopes = sanitizeWriteScopes(input.writeScopes);
    const overlapWarnings = detectWriteScopeOverlaps(id, owner, writeScopes, [...board.tasks.values()]);

    const task: AgentTeamTask = {
      id,
      title: title.slice(0, 200),
      description: typeof input.description === "string" ? input.description.trim().slice(0, 8000) : "",
      status: "pending",
      ...(owner ? { owner } : {}),
      blockedBy,
      ...(writeScopes ? { writeScopes } : {}),
      revision: 1,
      updatedAt: Date.now(),
    };
    board.tasks.set(id, task);
    this.emit(this.getBoard(sessionId));
    return {
      ok: true,
      task: this.cloneTask(task),
      ...(overlapWarnings.length > 0 ? { overlapWarnings } : {}),
    };
  }

  listTasks(sessionId: string, filter?: { status?: AgentTeamTaskStatus; owner?: string }): AgentTeamTask[] {
    const board = this.boards.get(sessionId);
    if (!board) return [];
    const ownerNeedle = filter?.owner?.trim().toLowerCase();
    return [...board.tasks.values()]
      .filter((t) => {
        if (filter?.status && t.status !== filter.status) return false;
        if (ownerNeedle && (t.owner ?? "").toLowerCase() !== ownerNeedle) return false;
        return true;
      })
      .map((t) => this.cloneTask(t));
  }

  getTask(sessionId: string, taskId: string): AgentTeamTask | null {
    const task = this.boards.get(sessionId)?.tasks.get(taskId);
    return task ? this.cloneTask(task) : null;
  }

  updateTask(sessionId: string, input: TeamTaskUpdateInput): TeamTaskMutationResult {
    const board = this.boards.get(sessionId);
    const existing = board?.tasks.get(input.taskId);
    if (!board || !existing) return { ok: false, error: `Team task "${input.taskId}" not found.` };
    if (
      typeof input.expectedRevision !== "number" ||
      !Number.isInteger(input.expectedRevision) ||
      input.expectedRevision !== existing.revision
    ) {
      return {
        ok: false,
        conflictCurrentRevision: existing.revision,
        task: this.cloneTask(existing),
        error: `Revision conflict on task "${existing.id}": expected ${String(input.expectedRevision)}, current is ${existing.revision}.`,
      };
    }

    let nextBlockedBy = existing.blockedBy;
    if (input.blockedBy !== undefined) {
      const sanitized = sanitizeBlockedBy(input.blockedBy);
      for (const depId of sanitized) {
        if (depId === existing.id) {
          return { ok: false, error: `Cycle detected: task "${existing.id}" cannot block itself.` };
        }
        if (!board.tasks.has(depId)) {
          return { ok: false, error: `Unknown blockedBy task ID "${depId}".` };
        }
      }
      if (wouldCreateCycle(board.tasks, existing.id, sanitized)) {
        return {
          ok: false,
          error: `Cycle detected in blockedBy DAG when updating task "${existing.id}".`,
        };
      }
      nextBlockedBy = sanitized;
    }

    let nextStatus = existing.status;
    if (input.status !== undefined) {
      if (!VALID_TASK_STATUSES.has(input.status)) {
        return { ok: false, error: `Invalid task status "${String(input.status)}".` };
      }
      nextStatus = input.status;
    }

    const nextTitle =
      typeof input.title === "string" && input.title.trim()
        ? input.title.trim().slice(0, 200)
        : existing.title;
    const nextDescription =
      typeof input.description === "string" ? input.description.trim().slice(0, 8000) : existing.description;
    const nextOwner =
      input.owner === null
        ? undefined
        : typeof input.owner === "string"
          ? input.owner.trim() || undefined
          : existing.owner;
    const nextWriteScopes =
      input.writeScopes === null
        ? undefined
        : input.writeScopes !== undefined
          ? sanitizeWriteScopes(input.writeScopes)
          : existing.writeScopes;

    const overlapWarnings =
      nextStatus !== "completed"
        ? detectWriteScopeOverlaps(existing.id, nextOwner, nextWriteScopes, [...board.tasks.values()])
        : [];

    const updated: AgentTeamTask = {
      id: existing.id,
      title: nextTitle,
      description: nextDescription,
      status: nextStatus,
      ...(nextOwner ? { owner: nextOwner } : {}),
      blockedBy: nextBlockedBy,
      ...(nextWriteScopes ? { writeScopes: nextWriteScopes } : {}),
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    board.tasks.set(updated.id, updated);
    this.emit(this.getBoard(sessionId));
    return {
      ok: true,
      task: this.cloneTask(updated),
      ...(overlapWarnings.length > 0 ? { overlapWarnings } : {}),
    };
  }

  disposeSession(sessionId: string): void {
    if (!this.boards.delete(sessionId)) return;
    this.emit({ sessionId, enabled: false, tasks: [] });
  }

  hydrateFromSnapshot(
    snapshots: ReadonlyArray<{
      sessionId: string;
      tasks: ReadonlyArray<{ id: string; title: string; status: string; owner?: string }>;
      updatedAt?: number;
    }>
  ): void {
    for (const snap of snapshots) {
      if (!snap.sessionId || this.boards.has(snap.sessionId)) continue;
      const tasks = new Map<string, AgentTeamTask>();
      for (const item of snap.tasks) {
        if (!item.id || !item.title) continue;
        const rawStatus = item.status === "in_progress" ? "pending" : item.status;
        const status: AgentTeamTaskStatus = VALID_TASK_STATUSES.has(rawStatus as AgentTeamTaskStatus)
          ? (rawStatus as AgentTeamTaskStatus)
          : "pending";
        tasks.set(item.id, {
          id: item.id,
          title: item.title.slice(0, 200),
          description: "",
          status,
          ...(item.owner ? { owner: item.owner } : {}),
          blockedBy: [],
          revision: 1,
          updatedAt: snap.updatedAt ?? Date.now(),
        });
      }
      if (tasks.size > 0) {
        this.boards.set(snap.sessionId, { enabled: true, tasks });
      }
    }
  }

  private emit(board: AgentTeamBoardState): void {
    try {
      this.onUpdated?.(board);
    } catch {
      // Never let listener failures break task board transitions.
    }
  }

  private cloneTask(task: AgentTeamTask): AgentTeamTask {
    return {
      ...task,
      blockedBy: [...task.blockedBy],
      ...(task.writeScopes ? { writeScopes: [...task.writeScopes] } : {}),
    };
  }
}
