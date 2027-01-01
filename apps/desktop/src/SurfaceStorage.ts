import type { DatabaseSync } from "node:sqlite";
import { permitted } from "@veloom/context-loom/lite/LoomWork";
import type {
  SurfaceRequest,
  SurfaceRecord,
  SurfaceReceipts,
  SurfaceActionResult,
} from "@veloom/shared/surface/SurfaceStorage.js";

export const chatSurfaceSchema = `CREATE TABLE IF NOT EXISTS surface_states (
  owner_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  block_id TEXT NOT NULL, slot INTEGER NOT NULL, digest TEXT NOT NULL,
  revision INTEGER NOT NULL, changes TEXT NOT NULL,
  PRIMARY KEY(owner_id,block_id,slot)
)`;

// Only the host can provide a receipt. "$actions" is outside the names permitted by the public
// state schema, and is never passed to the model or mixed into a panel's editable parameters.
export type ActionReceipt = { key: string; result: SurfaceActionResult | null };

// The two databases each own their snapshots. No surface payload is appended to history,
// indexed for retrieval or interpreted as a business action.
export function surfaceRecord(
  db: DatabaseSync,
  request: SurfaceRequest,
  kind: "chat" | "loomi",
  receipt?: ActionReceipt,
  options?: { outboundBlocked?: boolean; canShare?: boolean }
): SurfaceRecord {
  const { owner, slot, digest, save } = request;
  if (owner.kind !== kind) throw Error("面板所属范围不符");
  let canShare = options?.canShare ?? true;
  if (owner.kind === "chat") {
    const message = db
      .prepare("SELECT 1 FROM messages WHERE session_id=? AND id=? AND role='assistant'")
      .get(owner.sessionId, owner.messageId);
    if (!message) throw Error("消息已失效");
  } else {
    const turn = db
      .prepare(
        "SELECT domain,citations_json FROM agent_turns WHERE turn_id=? AND domain=? AND role IN ('assistant_reply','assistant_proactive')"
      )
      .get(owner.turnId, owner.domain);
    if (!turn) throw Error("回复已失效");
    const source = { domain: owner.domain, citations_json: String(turn.citations_json) };
    if (!permitted(db, source, false)) throw Error("该回复已不可用");
    canShare = permitted(db, source, true) && (options?.canShare ?? true);
  }
  const key = owner.kind === "chat" ? [owner.messageId, owner.blockId, slot] : [owner.turnId, "", slot];
  const current = db
    .prepare("SELECT digest,revision,changes FROM surface_states WHERE owner_id=? AND block_id=? AND slot=?")
    .get(...key);
  const matches = current?.digest === digest;
  const revision = matches ? Number(current.revision) : 0;
  const { $actions, ...prior } = matches ? JSON.parse(String(current.changes)) : {};
  const receipts: SurfaceReceipts = $actions ?? {};
  const changes = save?.changes ?? prior;
  if (receipt) {
    if (receipt.result) receipts[receipt.key] = receipt.result;
    else delete receipts[receipt.key];
  }
  const extra: Partial<SurfaceRecord> = {
    ...(Object.keys(receipts).length ? { receipts } : {}),
    ...(options?.outboundBlocked !== undefined ? { outboundBlocked: options.outboundBlocked } : {}),
  };
  if (!save && !receipt) return { revision, changes, canShare, ...extra };
  if (save && save.revision !== revision) throw Error("面板已在另一个窗口更新，请重新加载");
  const result = db
    .prepare(`INSERT INTO surface_states(owner_id,block_id,slot,digest,revision,changes)
  VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,block_id,slot) DO UPDATE SET
  digest=excluded.digest, revision=excluded.revision, changes=excluded.changes
  WHERE surface_states.revision=? AND surface_states.digest=?`)
    .run(
      ...key,
      digest,
      revision + (save ? 1 : 0),
      JSON.stringify(extra.receipts ? { ...changes, $actions: receipts } : changes),
      Number(current?.revision ?? 0),
      String(current?.digest ?? "")
    );
  if (!result.changes) throw Error("保存时面板发生变化");
  return { revision: revision + (save ? 1 : 0), changes, canShare, ...extra };
}
