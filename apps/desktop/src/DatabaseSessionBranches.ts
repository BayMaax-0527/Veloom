import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  MessageRecord,
  ModelRetryTarget,
  ProviderId,
  SessionBranchLink,
  SessionRecord,
} from "@veloom/shared/Types.js";
import { type FtsState, indexMessageFts, runTransaction } from "./DatabaseSchema.js";

export function listChildBranchesRows(db: DatabaseSync, parentSessionId: string): SessionBranchLink[] {
  const rows = db
    .prepare(
      `SELECT id, title, parent_session_id, parent_message_id, branch_origin_message_id,
              provider_id, model_id, branch_model_label, created_at
       FROM sessions
       WHERE parent_session_id = ? AND archived = 0
       ORDER BY created_at DESC`
    )
    .all(parentSessionId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    sessionId: String(r.id),
    title: String(r.title),
    parentSessionId: String(r.parent_session_id),
    parentMessageId: String(r.parent_message_id ?? ""),
    branchOriginMessageId: r.branch_origin_message_id ? String(r.branch_origin_message_id) : null,
    providerId: String(r.provider_id) as ProviderId,
    modelId: r.model_id ? String(r.model_id) : null,
    branchModelLabel: r.branch_model_label ? String(r.branch_model_label) : null,
    createdAt: String(r.created_at),
  }));
}

export function forkSessionForModelRetryRow(
  db: DatabaseSync,
  fts: FtsState,
  helpers: {
    getSession: (sessionId: string) => SessionRecord | null;
    listMessages: (sessionId: string) => MessageRecord[];
    inheritScope: (sourceId: string, childId: string, prefix: MessageRecord[], source: SessionRecord) => void;
  },
  params: {
    sessionId: string;
    messageId: string;
    target: ModelRetryTarget;
    targetLabel: string;
  }
): {
  session: SessionRecord;
  anchorUserMessageId: string;
  originalUserMessageId: string;
  copiedCount: number;
} {
  const source = helpers.getSession(params.sessionId);
  if (!source) throw new Error("原会话不存在");
  const messages = helpers.listMessages(params.sessionId);
  const idx = messages.findIndex((m) => m.id === params.messageId);
  if (idx < 0) throw new Error("找不到目标历史消息");
  let userIdx = idx;
  if (messages[userIdx]?.role !== "user") {
    userIdx = -1;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "user") {
        userIdx = i;
        break;
      }
    }
  }
  if (userIdx < 0) throw new Error("找不到对应的用户提问消息");

  const prefix = messages.slice(0, userIdx + 1);
  const originalUserMsg = messages[userIdx]!;
  const cleanLabel = params.targetLabel.trim() || params.target.modelId || params.target.providerId;
  const rawTitle = source.title.trim();
  const branchSuffixIdx = rawTitle.lastIndexOf("（分支");
  const baseTitle =
    (branchSuffixIdx > 0 && rawTitle.endsWith("）") ? rawTitle.slice(0, branchSuffixIdx) : rawTitle).trim() ||
    "对话";
  const forkTitle = `${baseTitle.slice(0, 20)}（${cleanLabel.slice(0, 18)}）`;

  return runTransaction(db, () => {
    const forkedId = randomUUID();
    const now = new Date().toISOString();
    const minRow = db
      .prepare("SELECT COALESCE(MIN(sort_order), 0) AS min_order FROM sessions WHERE project_id = ?")
      .get(source.projectId) as { min_order: number };
    const nextOrder = Number(minRow?.min_order ?? 0) - 1;
    const anchorUserMessageId = randomUUID();

    db.prepare(
      `INSERT INTO sessions (
         id, project_id, provider_id, model_id, thought_level, mode_id, acp_session_id, title,
         group_id, pinned, archived, loom_reference_enabled, linked_action_id,
         parent_session_id, parent_message_id, branch_origin_message_id, branch_model_label,
         sort_order, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      forkedId,
      source.projectId,
      params.target.providerId,
      params.target.modelId ?? null,
      params.target.thoughtLevel ?? null,
      params.target.modeId ?? null,
      forkTitle,
      source.groupId ?? null,
      source.id,
      originalUserMsg.id,
      anchorUserMessageId,
      cleanLabel,
      nextOrder,
      now,
      now
    );

    const insertStmt = db.prepare(
      `INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at, origin_message_id)
       SELECT ?, ?, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, ?, created_at, COALESCE(origin_message_id, id)
       FROM messages WHERE id = ?`
    );
    for (let i = 0; i < prefix.length; i += 1) {
      const msg = prefix[i]!;
      const isAnchor = i === prefix.length - 1;
      const newMsgId = isAnchor ? anchorUserMessageId : randomUUID();
      insertStmt.run(newMsgId, forkedId, msg.providerId, msg.id);
      indexMessageFts(db, fts, newMsgId, forkedId, msg.content);
    }

    helpers.inheritScope(source.id, forkedId, prefix, source);
    return {
      session: helpers.getSession(forkedId)!,
      anchorUserMessageId,
      originalUserMessageId: originalUserMsg.id,
      copiedCount: prefix.length,
    };
  });
}
