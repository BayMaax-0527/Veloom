import type { DatabaseSync } from "node:sqlite";
import { briefProjection, claimNotice } from "../../packages/context-loom/src/core/Brief.js";
import { hash, iso, key } from "../../packages/context-loom/src/core/Contracts.js";
import type { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { backgroundAllowed } from "../../packages/context-loom/src/core/Pulse.js";
import type { CoreDocument } from "../../packages/shared/src/LoomCoreTypes.js";

export type NotificationMode = "enabled" | "disabled";
export function noticeStateHash(db: DatabaseSync) {
  return hash(db.prepare("SELECT value FROM meta WHERE id='brief:v1'").get()?.value ?? null);
}

/** Exercise the worker's synchronous reservation on the isolated replay database. No renderer,
 * OS notification or business service is installed. The second attempt represents a competing view. */
export function observeNotice(journal: Journal, documents: CoreDocument[]) {
  const at = iso(journal.now());
  const auth = journal.db.auth;
  const beforeHash = noticeStateHash(journal.db.sql);
  const { brief, alerts } = briefProjection(journal, documents, at);
  const claimed = claimNotice(journal, documents, brief.readId);
  const reserved = noticeStateHash(journal.db.sql);
  const repeatClaims = claimNotice(journal, documents, brief.readId);
  const after = briefProjection(journal, documents, at);
  const stateHash = noticeStateHash(journal.db.sql);
  return {
    enabled: !!auth.selection.automation?.notifications,
    allowed: backgroundAllowed(auth),
    candidates: alerts.map((id) => key("reminder", id)).sort(),
    notify: brief.notify,
    claimed,
    repeatClaims,
    notifyAfter: after.brief.notify,
    remaining: after.alerts.length,
    repeatChangedState: reserved !== stateHash,
    beforeHash,
    stateHash,
  };
}
export type NoticeObservation = ReturnType<typeof observeNotice>;
