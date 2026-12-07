import type { LoomChatWindowMessage, LoomIngestCursor } from "../../shared/src/LoomTypes.js";
import { sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";
import type { KernelDbContext } from "./KernelContext.js";

type MessageRevision = [messageId: string, revision: string];
const CHECKPOINT_PREFIX = "chat-revisions:";

function revisionOf(message: LoomChatWindowMessage): MessageRevision {
  return [message.originMessageId ?? message.id, sha256Hex(JSON.stringify([message.role, message.content]))];
}

function legacyMessageLimit(ctx: KernelDbContext, sessionId: string, cursor: LoomIngestCursor | null) {
  if (!cursor || !/^\d+$/.test(cursor.cursorValue)) return null;
  const count = Number(cursor.cursorValue);
  const lastReceipt = ctx.db.prepare(
    `SELECT event_at FROM loom_evidence
     WHERE project_id = ? AND source_kind = 'chat_window'
       AND json_extract(metadata_json, '$.sessionId') = ?
       AND json_extract(metadata_json, '$.endMessageIndex') = ?
     ORDER BY rowid DESC LIMIT 1`
  ).get(ctx.projectId, sessionId, count) as { event_at: string } | undefined;
  return { count, time: Date.parse(lastReceipt?.event_at ?? cursor.updatedAt) };
}

export function findChatRevisions(
  ctx: KernelDbContext,
  sessionId: string,
  messages: LoomChatWindowMessage[],
  cursor: LoomIngestCursor | null,
  batchSeen: Set<string> = new Set()
) {
  const meaningful = messages.flatMap((message, index) =>
    message.role !== "system" && message.content.trim()
      ? [{ message, index, revision: revisionOf(message) }]
      : []
  );
  const persisted = ctx.db.prepare(
    `SELECT r.message_id, r.revision FROM json_each(?) AS wanted
     JOIN loom_chat_revisions AS r ON r.project_id = ?
       AND r.message_id = json_extract(wanted.value, '$[0]')
       AND r.revision = json_extract(wanted.value, '$[1]')`
  ).all(JSON.stringify(meaningful.map((item) => item.revision)), ctx.projectId) as
    Array<{ message_id: string; revision: string }>;
  const known = new Set(persisted.map((item) => JSON.stringify([item.message_id, item.revision])));
  const legacy = legacyMessageLimit(ctx, sessionId, cursor);
  const accepted: MessageRevision[] = [];
  const unseen = meaningful.filter(({ revision, message, index }) => {
    const key = JSON.stringify(revision);
    if (known.has(key) || batchSeen.has(key)) return false;
    batchSeen.add(key);
    accepted.push(revision);
    return !legacy || index >= legacy.count || Date.parse(message.createdAt) > legacy.time;
  });
  const marker = `v2:${messages.length}`;
  const nextCursorValue = accepted.length || cursor?.cursorValue !== marker
    ? CHECKPOINT_PREFIX + JSON.stringify({ marker, accepted })
    : null;
  return { unseen, nextCursorValue };
}

/** Store per-message receipts in the same transaction as the aggregate session window. */
export function commitChatRevisions(ctx: KernelDbContext, sourceKey: string, cursorValue: string): string {
  if (!sourceKey.startsWith("chat_session:") || !cursorValue.startsWith(CHECKPOINT_PREFIX)) return cursorValue;
  const { marker, accepted } = JSON.parse(cursorValue.slice(CHECKPOINT_PREFIX.length)) as {
    marker: string; accepted: MessageRevision[];
  };
  const insert = ctx.db.prepare(
    "INSERT OR IGNORE INTO loom_chat_revisions (project_id, message_id, revision) VALUES (?, ?, ?)"
  );
  for (const [id, revision] of accepted) insert.run(ctx.projectId, id, revision);
  return marker;
}

/** Upgrade numeric cursors before startup can schedule an independently copied session. */
export function migrateLegacyChatReceipts(kernel: LoomKernel, readMessages: (sessionId: string) => LoomChatWindowMessage[]) {
  const rows = kernel.db.prepare(
    `SELECT source_key FROM loom_ingest_cursors WHERE project_id = ? AND substr(source_key, 1, 13) = 'chat_session:'
       AND cursor_value GLOB '[0-9]*' AND cursor_value NOT GLOB '*[^0-9]*'`
  ).all(kernel.projectId) as Array<{ source_key: string }>;
  for (const { source_key: sourceKey } of rows) {
    const sessionId = sourceKey.slice("chat_session:".length);
    const messages = readMessages(sessionId);
    const limit = legacyMessageLimit(kernel, sessionId, kernel.getIngestCursor(sourceKey));
    if (!limit || !messages.length) continue;
    const accepted = messages.slice(0, limit.count)
      .filter((message) => message.role !== "system" && message.content.trim() && Date.parse(message.createdAt) <= limit.time)
      .map(revisionOf);
    kernel.setIngestCursor(sourceKey, CHECKPOINT_PREFIX + JSON.stringify({ marker: `v2:${messages.length}`, accepted }));
  }
}
