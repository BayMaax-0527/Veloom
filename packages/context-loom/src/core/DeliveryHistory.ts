import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliverySelection } from "../../../shared/src/LoomDelivery.js";
import {
  check,
  hash,
  key,
  originalKey,
  requireItem,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { readableRevision } from "./RevisionAccess.js";

const stale = "签发以来的变更无法独立核实，请重新审阅。";
function incoming(journal: Journal, doc: CoreDocument, p: CoreProposal) {
  check(p.kind === "draft" && p.state === "preview" && p.targetRef && p.refs.includes(p.targetRef), stale);
  const ref = requireItem(
    doc.evidence.find((e) => e.id === p.targetRef),
    stale
  );
  const row = requireItem(
    journal.db.sql
      .prepare("SELECT identity,data FROM originals WHERE id=? AND source=? AND " + "active=1 AND version=?")
      .get(ref.origin, ref.source, ref.version),
    stale
  );
  const o: StoredOriginal = JSON.parse(String(row.data));
  const b = requireItem(
    journal.db.auth.bindings.find((b) => b.source === o.source),
    stale
  );
  check(
    o.category === "mail" &&
      b.category === "mail" &&
      b.account === o.account &&
      b.domain === doc.domain &&
      o.domain === doc.domain &&
      o.id === ref.origin &&
      o.id === key(b.source, b.fingerprint, o.object, o.version) &&
      originalKey(o) === row.identity &&
      o.mail?.standalone === true &&
      o.mail.message &&
      !o.mail.replyTo &&
      o.mail.direct &&
      !o.mail.sentBySelf &&
      o.origin === key(b.account, o.mail.message) &&
      o.actor === ref.actor &&
      p.id === key(doc.id, p.kind, p.request, o.origin) &&
      p.target === o.actor + " · " + o.title + " · " + o.locator,
    stale
  );
  return { actor: o.actor.toLowerCase(), message: o.mail.message.toLowerCase(), id: o.id };
}

const common = (v: StoredRevision) => hash(v.title, v.body, v.sections, v.sources, v.authorities);

/** Recreate the approved projection solely to compare a seal. The only permitted
 * transitions are durable human edits of another, independent reply. Do not copy
 * any fields from the reconstructed projection into the outbound request. */
export function approvalFingerprint(
  journal: Journal,
  doc: CoreDocument,
  signed: StoredRevision,
  item: DeliverySelection
) {
  const { db } = journal;
  const delta = doc.revision - item.revision;
  const target = requireItem(
    doc.proposals.find((p) => p.id === item.proposal),
    stale
  );
  check(delta >= 0 && delta <= 32 && doc.title === signed.title && doc.body === signed.body, stale);
  const prior = new Map<string, string>();
  if (delta) {
    const original = incoming(journal, doc, target);
    const versions = db.items<StoredRevision>(
      "SELECT data FROM revisions WHERE matter=? AND revision>? AND revision<=? " + "ORDER BY revision DESC",
      doc.id,
      item.revision,
      doc.revision
    );
    const readable = readableRevision(db);
    check(versions.length === delta, stale);
    const base = common(signed);
    for (const [index, v] of versions.entries()) {
      const edit = requireItem(v.editedPreview, stale);
      check(
        v.revision === doc.revision - index &&
          v.id === doc.id &&
          v.author === "human" &&
          !v.decision &&
          !("fromSnapshot" in v) &&
          readable(v) &&
          common(v) === base &&
          edit.id !== target.id &&
          edit.before &&
          edit.body !== edit.before &&
          edit.title &&
          edit.target,
        stale
      );
      const sibling = requireItem(
        doc.proposals.find((p) => p.id === edit.id),
        stale
      );
      check(
        sibling.edited &&
          sibling.request !== target.request &&
          sibling.targetRef !== target.targetRef &&
          sibling.title === edit.title &&
          sibling.target === edit.target &&
          (prior.get(sibling.id) ?? sibling.body) === edit.body,
        stale
      );
      const other = incoming(journal, doc, sibling);
      check(
        other.id !== original.id && other.message !== original.message && other.actor !== original.actor,
        stale
      );
      // A no-op save can share the revision, but cannot prove a transition from its predecessor.
      const author = db.sql
        .prepare("SELECT id,hash FROM requests WHERE matter=? AND revision=?")
        .iterate(doc.id, v.revision);
      let matched = false;
      for (const row of author) {
        if (
          row.hash ===
          hash("preview", {
            id: doc.id,
            revision: v.revision - 1,
            requestId: row.id,
            proposal: edit.id,
            body: edit.body,
          })
        ) {
          matched = true;
          break;
        }
      }
      check(matched, stale);
      prior.set(sibling.id, edit.before);
    }
  }
  // Include the signed version and original sibling bodies. The edit badge on a
  // sibling is display-only. The target's own badge, text, refs and risk stay bound.
  const proposals = doc.proposals.map((p) =>
    p.kind === "draft" && p.id !== target.id
      ? { ...p, body: prior.get(p.id) ?? p.body, edited: undefined }
      : p
  );
  return hash("approval-history-1", signed, {
    ...doc,
    proposals,
    revision: signed.revision,
    createdAt: signed.createdAt,
    author: signed.author,
    note: signed.note,
  });
}
