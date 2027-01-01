import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { key } from "@veloom/context-loom/core/Contracts";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { PromptAttachment } from "@veloom/shared/CoreTypes.js";
import type {
  LiteDomain,
  LiteView,
  LoomiReplicationAction,
  LoomiReplicationScope,
  LoomiReplicationState,
} from "@veloom/shared/LoomLite.js";
import { verifiedReplicationFile } from "./ReplicationFiles.js";
import { matchReplaySkill, parseReplicationCommand } from "@veloom/shared/Replication.js";
import { retryAccess } from "@veloom/shared/TaskAccess.js";
import type { ChatInput } from "./LoomiRuns.js";
import type { MainRuntime } from "./MainRuntime.js";
import { continuingReplication, currentReplicationInputs, materialKey } from "./ReplicationPrompt.js";

import { sendTypedRendererEvent } from "./SecureIpcPush.js";

export function notifyLoomiReplication(rt: MainRuntime, sessionId: string) {
  sendTypedRendererEvent(rt.mainWindow, "veloom:loomi:replicationChanged", sessionId);
  sendTypedRendererEvent(rt.loomiPopup, "veloom:loomi:replicationChanged", sessionId);
}

const prefix = "loomi:replication:";
export const isLoomiReplication = (sessionId: string) => sessionId.startsWith(prefix);

export function loomiReplicationId(scope: LoomiReplicationScope) {
  return (
    prefix +
    key(
      scope.projectId ?? null,
      scope.domain ?? "work",
      scope.focusedCardId ?? null,
      scope.focusedCardIds?.slice().sort() ?? [],
      scope.workId ?? null,
      scope.focusedTurnId ?? null,
      scope.productId ?? null
    )
  );
}

export function loomiRunSessionId(rt: MainRuntime, input: ChatInput, id: string) {
  const sessionId = loomiReplicationId(input);
  if (parseReplicationCommand(input.text) || continuingReplication(rt.goalDriver?.getGoal(sessionId)))
    return sessionId;
  return "loomi:" + id;
}

// Loomi has no chat session row. Keep its foreground goal and route on the
// command's existing user turn, alongside its normal recovery checkpoint.
type Db = LoomLiteDb["db"];
export function readLoomiGoal(db: Db | undefined, sessionId: string): Record<string, unknown> | null {
  if (!db?.isOpen) return null;
  const row = db
    .prepare(
      "SELECT json_extract(execution_json,'$.activeGoal') goal FROM agent_turns WHERE role='user' AND json_extract(execution_json,'$.activeGoal.sessionId')=? LIMIT 1"
    )
    .get(sessionId);
  return row?.goal ? JSON.parse(String(row.goal)) : null;
}

export function writeLoomiGoal(db: Db | undefined, sessionId: string, goal: Record<string, unknown> | null) {
  if (!db?.isOpen) return;
  const anchor = (goal?.replication as { inputMessageId?: string } | undefined)?.inputMessageId;
  db.prepare(
    "UPDATE agent_turns SET execution_json=json_remove(execution_json,'$.activeGoal') WHERE role='user' AND json_extract(execution_json,'$.activeGoal.sessionId')=? AND turn_id<>?"
  ).run(sessionId, anchor ?? "");
  if (anchor)
    db.prepare(
      "UPDATE agent_turns SET execution_json=json_set(execution_json,'$.activeGoal',json(?)) WHERE turn_id=?"
    ).run(JSON.stringify(goal), anchor);
}

type Route = Omit<ChatInput, "text" | "requestId" | "attachments" | "selectedSkillId">;
export function replicationRoute(input: ChatInput): Route {
  const {
    text: _text,
    requestId: _id,
    attachments: _attachments,
    selectedSkillId: _selection,
    ...route
  } = input;
  return { ...route, access: retryAccess(route.access) };
}

interface Anchor {
  scope?: string;
  workspace?: string;
  route: Route;
  inputs?: PromptAttachment[];
}

function anchorRecord(db: Db, anchor?: string): Anchor | undefined {
  if (!anchor) return;
  const row = db
    .prepare("SELECT execution_json FROM agent_turns WHERE turn_id=? AND role='user'")
    .get(anchor);
  return row?.execution_json ? JSON.parse(String(row.execution_json)) : undefined;
}

// Recheck the original window's verified files. A renderer-supplied
// fileIdentity never acts as a grant. Keep fresh selections authoritative.
const recovered = new WeakSet<PromptAttachment>();
export function recoveredLoomiFile(item: PromptAttachment) {
  return recovered.has(item) && item.path && item.fileIdentity
    ? { identity: item.fileIdentity, real: item.path, selectedAt: Date.now() }
    : undefined;
}

export async function loomiReplicationContext(rt: MainRuntime, db: Db, sessionId: string, input: ChatInput) {
  if (!isLoomiReplication(sessionId)) return;
  const command = parseReplicationCommand(input.text);
  const skillId =
    input.selectedSkillId ??
    (command?.mode === "replay" && rt.goalDriver.getGoal(sessionId)
      ? matchReplaySkill(command.args, await rt.configStore.listSkills(undefined, input.providerId))
          ?.managedPersonalId
      : undefined);
  const goal = command
    ? rt.goalDriver.findWaitingReplication(sessionId, command.mode, skillId)
    : rt.goalDriver.getGoal(sessionId);
  const anchor = goal?.replication?.inputMessageId;
  const saved = anchorRecord(db, anchor);
  if (!saved) return;
  // Keep the existing workspace in this scope, but do not authorize files from
  // a waiting order until the model has identified this command as its reply.
  if (command) return { anchor, restored: [], missing: [], workspace: saved.workspace, scope: saved.scope };
  const supplied = new Set(input.attachments?.map(materialKey));
  const missing: PromptAttachment[] = [];
  const restored: PromptAttachment[] = [];
  const records = goal && rt.goalDriver.replicationFiles?.(sessionId, goal.id);
  const materials =
    records?.map(
      (file): PromptAttachment => ({
        id: file.id ?? file.path,
        kind: "file",
        name: basename(file.path),
        path: file.path,
        fileIdentity: file.identity,
        replicationRole: file.role,
        docScope: file.docScope,
        nodeIds: file.nodeIds,
      })
    ) ??
    saved.inputs ??
    [];
  for (const item of materials) {
    if (!item.path || !item.fileIdentity) continue;
    if (supplied.has(materialKey(item))) continue;
    if (!(await verifiedReplicationFile(item.path, item.fileIdentity))) {
      missing.push(item);
      continue;
    }
    recovered.add(item);
    restored.push(item);
  }
  return { anchor, restored, missing, workspace: saved.workspace, scope: saved.scope };
}

export function rememberLoomiInputs(
  db: Db,
  text: string,
  userId: string,
  files: readonly PromptAttachment[],
  authorized: ReadonlySet<string>,
  verifiedFiles: ReadonlyMap<string, string>,
  anchor?: string
) {
  const selected = currentReplicationInputs(text, files, [], authorized);
  const earlier = anchorRecord(db, anchor)?.inputs ?? [];
  const unavailable: PromptAttachment[] = [];
  for (const item of earlier) {
    if (!item.path) continue;
    const current = selected.get(materialKey(item));
    if (!current) unavailable.push(item);
    else if (!current.replicationRole && item.replicationRole)
      selected.set(materialKey(item), { ...current, replicationRole: item.replicationRole });
  }
  const inputs = Array.from(
    selected.values(),
    ({ id, path, kind, name, replicationRole, replicationSingle, docScope, nodeIds }) => ({
      id,
      path,
      kind,
      name,
      fileIdentity: path ? verifiedFiles.get(path) : undefined,
      replicationRole,
      replicationSingle,
      docScope,
      nodeIds,
    })
  );
  db.prepare(
    "UPDATE agent_turns SET execution_json=json_set(execution_json,'$.inputs',json(?)) WHERE turn_id=?"
  ).run(JSON.stringify([...inputs, ...unavailable]), anchor ?? userId);
  return selected;
}

export function getLoomiReplication(rt: MainRuntime, scope: LoomiReplicationScope): LoomiReplicationState {
  const sessionId = loomiReplicationId(scope);
  const goal = rt.loomCore.loomDb?.isOpen ? rt.goalDriver.getGoal(sessionId) : null;
  return {
    sessionId,
    goal,
    pendingQuestion: goal?.status === "waiting_user" ? (goal.question ?? null) : null,
  };
}

export async function controlLoomiReplication(
  rt: MainRuntime,
  sessionId: string,
  action: LoomiReplicationAction,
  popup: boolean
): Promise<{ ok: boolean; error?: string; view?: LiteView; domain?: LiteDomain }> {
  const db = rt.loomCore.loomDb;
  const goal = isLoomiReplication(sessionId) && db?.isOpen ? rt.goalDriver.getGoal(sessionId) : null;
  const saved = goal && db ? anchorRecord(db, goal.replication?.inputMessageId) : undefined;
  if (!goal || !saved?.route || loomiReplicationId(saved.route) !== sessionId)
    return { ok: false, error: "当前任务已失效" };
  if (action === "pause" || action === "clear") {
    rt.activeTurns.get(sessionId)?.abort();
    return action === "pause" ? rt.goalDriver.pauseGoal(sessionId) : rt.goalDriver.clearGoal(sessionId);
  }
  const modelOverride =
    typeof action === "object" && action !== null
      ? {
          ...(typeof action.providerId === "string" ? { providerId: action.providerId } : {}),
          ...(typeof action.modelId === "string" ? { modelId: action.modelId } : {}),
          ...(typeof action.modeId === "string" ? { modeId: action.modeId } : {}),
        }
      : {};
  const isResumeAction =
    action === "resume" || (typeof action === "object" && "action" in action && action.action === "resume");
  let message: { text: string; attachments?: PromptAttachment[]; privacyProtected?: boolean } | undefined;
  if (isResumeAction) {
    if (goal.activation === "armed") return { ok: true };
    const result = rt.goalDriver.resumeGoal(sessionId, { advanceRound: true });
    if (!result.ok || result.goal?.status === "waiting_user") return result;
    message = { text: "继续当前复刻任务" };
  } else if ("text" in action) {
    message = {
      text: action.text,
      ...(action.attachments ? { attachments: action.attachments } : {}),
      ...(action.privacyProtected !== undefined ? { privacyProtected: action.privacyProtected } : {}),
    };
  } else if ("requestId" in action) {
    const { providerId: _p, modelId: _m, modeId: _mode, ...questionInput } = action;
    const answer = rt.sessionWorkflows.answerQuestion(sessionId, questionInput, () => {
      // The goal already carries the original question and its ID for the model.
      // Only the user's answer belongs in the visible Loomi conversation.
      const text = [...(questionInput.selectedOptions ?? []), questionInput.customText]
        .map((value) => value?.trim())
        .filter(Boolean)
        .join("\n");
      message = {
        text: questionInput.skipped ? "已跳过这个问题。" : parseReplicationCommand(text) ? `“${text}”` : text,
      };
    });
    if (!answer.ok) return { ok: false, error: answer.error };
  }
  if (message) {
    const routeChanged = Boolean(
      (modelOverride.providerId && modelOverride.providerId !== saved.route.providerId) ||
        (modelOverride.modelId !== undefined && modelOverride.modelId !== saved.route.modelId)
    );
    const nextRoute: Route = modelOverride.providerId
      ? {
          ...saved.route,
          providerId: modelOverride.providerId,
          modelId: modelOverride.modelId,
          ...(modelOverride.modeId !== undefined ? { modeId: modelOverride.modeId } : {}),
          access: routeChanged
            ? saved.route.access
              ? {
                  ...retryAccess(saved.route.access),
                  providerId: modelOverride.providerId,
                  modelId: modelOverride.modelId ?? null,
                  preset:
                    saved.route.access.preset === "full" || saved.route.access.preset === "assist"
                      ? "ask"
                      : saved.route.access.preset,
                }
              : undefined
            : saved.route.access,
        }
      : saved.route;
    if (routeChanged && db?.isOpen && goal.replication?.inputMessageId) {
      db.prepare(
        "UPDATE agent_turns SET execution_json=json_set(execution_json,'$.route',json(?)) WHERE turn_id=?"
      ).run(JSON.stringify(nextRoute), goal.replication.inputMessageId);
    }
    try {
      const view = await rt.loomCore.lite({ ...nextRoute, ...message, requestId: randomUUID() }, popup);
      if (popup) return { ok: true, view, domain: nextRoute.domain ?? "work" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true };
}
