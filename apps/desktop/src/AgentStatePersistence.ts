import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";

export interface PersistedSubagentSummary {
  id: string;
  parentSessionId: string;
  label: string;
  status: string;
  summary: string;
  updatedAt: number;
}

export interface PersistedTeamBoardSnapshot {
  sessionId: string;
  tasks: Array<{ id: string; title: string; status: string; owner?: string }>;
  messages: Array<{ id: string; from: string; text: string; at: number }>;
  updatedAt: number;
}

export interface PersistedAgentRuntimeState {
  version: 1;
  subagents: PersistedSubagentSummary[];
  teamBoards: PersistedTeamBoardSnapshot[];
}

const MAX_PERSISTED_SUBAGENTS = 200;
const MAX_PERSISTED_BOARDS = 50;
const STATE_FILENAME = "agent-runtime-state.json";

function statePath(dataDir: string): string {
  return join(dataDir, STATE_FILENAME);
}

export function loadPersistedAgentRuntimeState(dataDir: string): PersistedAgentRuntimeState {
  const path = statePath(dataDir);
  if (!existsSync(path)) {
    return { version: 1, subagents: [], teamBoards: [] };
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PersistedAgentRuntimeState>;
    const subagents = Array.isArray(raw.subagents)
      ? raw.subagents
          .filter((s) => s && typeof s.id === "string" && typeof s.parentSessionId === "string")
          .map((s) => ({
            id: String(s.id),
            parentSessionId: String(s.parentSessionId),
            label: String(s.label ?? ""),
            // Any previously running subagent cannot still be executing after restart.
            status: s.status === "running" || s.status === "queued" ? "interrupted" : String(s.status),
            summary: String(s.summary ?? ""),
            updatedAt: Number(s.updatedAt ?? 0),
          }))
          .slice(-MAX_PERSISTED_SUBAGENTS)
      : [];
    const teamBoards = Array.isArray(raw.teamBoards)
      ? raw.teamBoards
          .filter((b) => b && typeof b.sessionId === "string")
          .map((b) => ({
            sessionId: String(b.sessionId),
            tasks: Array.isArray(b.tasks)
              ? b.tasks.slice(-100).map((t) => ({
                  ...t,
                  // Any in_progress team task loses its live owner process on restart.
                  status: t.status === "in_progress" ? "pending" : String(t.status ?? "pending"),
                }))
              : [],
            messages: Array.isArray(b.messages) ? b.messages.slice(-200) : [],
            updatedAt: Number(b.updatedAt ?? 0),
          }))
          .slice(-MAX_PERSISTED_BOARDS)
      : [];
    return { version: 1, subagents, teamBoards };
  } catch {
    return { version: 1, subagents: [], teamBoards: [] };
  }
}

export async function savePersistedAgentRuntimeState(
  dataDir: string,
  state: PersistedAgentRuntimeState
): Promise<void> {
  const clean: PersistedAgentRuntimeState = {
    version: 1,
    subagents: state.subagents.slice(-MAX_PERSISTED_SUBAGENTS).map((s) => ({
      ...s,
      label: redactRuntimeSecrets(s.label).slice(0, 200),
      summary: redactRuntimeSecrets(s.summary).slice(0, 4000),
    })),
    teamBoards: state.teamBoards.slice(-MAX_PERSISTED_BOARDS).map((b) => ({
      ...b,
      tasks: b.tasks.slice(-100).map((t) => ({
        ...t,
        title: redactRuntimeSecrets(t.title).slice(0, 240),
      })),
      messages: b.messages.slice(-200).map((m) => ({
        ...m,
        text: redactRuntimeSecrets(m.text).slice(0, 2000),
      })),
    })),
  };
  await writeStateJson(statePath(dataDir), clean);
}
