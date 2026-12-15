import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import { hash, type StoredRevision } from "./Contracts.js";
import { deliveryMaterial, ticketId, type DeliveryMaterial } from "./DeliveryMaterial.js";
import type { Journal } from "./Journal.js";

export type AmendmentAttempt = Pick<DeliveryReceipt, "item" | "status" | "kind" | "ticket"> &
  Pick<DeliveryMaterial, "action" | "source" | "origin" | "output" | "destination"> & {
    nonce?: string;
    submitted?: boolean;
    signedText?: string;
    stopped?: { revision: number; text: string };
  };

export const textDigest = (body: string) =>
  hash("reply-text", body.normalize("NFKC").replace(/[\s\u200b-\u200f\ufeff]/gu, ""));
const stoppedStates = new Set(["expired", "rejected", "changed", "revoked"]);
const digest = (value?: string) => !!value && /^[0-9a-f]{64}$/.test(value);

function stoppedBeforePermit(e: AmendmentAttempt) {
  return (
    e.kind === "draft" &&
    e.submitted === false &&
    ticketId.safeParse(e.nonce).success &&
    ticketId.safeParse(e.ticket).success &&
    stoppedStates.has(e.status) &&
    digest(e.signedText)
  );
}

function latest(journal: Journal, e: AmendmentAttempt) {
  return journal.db.get<CoreDocument>("SELECT data FROM matters WHERE id=? AND json_valid(data)", e.item.id);
}

/** Capture the last revision at the instant a claimed draft is definitively stopped.
 * A racing edit may have CAUSED the stop. It cannot count as a new post-stop draft. */
export function markStopped(journal: Journal, e: AmendmentAttempt) {
  if (!stoppedBeforePermit(e) || e.stopped) return;
  const doc = latest(journal, e);
  const p = doc?.proposals.find((p) => p.id === e.item.proposal);
  if (doc && doc.id === e.item.id && doc.revision >= e.item.revision && p?.kind === "draft" && p.body) {
    e.stopped = { revision: doc.revision, text: textDigest(p.body) };
  }
}

/** A new human edit of this exact preview can go through ordinary review and signing
 * from scratch. Never modify the original nonce, change its outcome or authorize a retry. */
export function amendedRevision(journal: Journal, e: AmendmentAttempt, material?: DeliveryMaterial) {
  const stop = e.stopped;
  if (
    !stop ||
    !stoppedBeforePermit(e) ||
    !Number.isSafeInteger(stop.revision) ||
    stop.revision < e.item.revision ||
    !digest(stop.text)
  )
    return;
  const revision = material?.item.revision ?? latest(journal, e)?.revision;
  if (!revision || revision <= stop.revision) return;
  const v = journal.db.get<StoredRevision>(
    "SELECT data FROM revisions WHERE matter=? AND revision=? AND json_valid(data)",
    e.item.id,
    revision
  );
  const edit = v?.editedPreview;
  if (!edit?.before || v?.author !== "human" || edit.id !== e.item.proposal || !edit.body) return;
  const text = textDigest(edit.body);
  if (text === e.signedText || text === stop.text || text === textDigest(edit.before)) return;
  try {
    const m = material ?? deliveryMaterial(journal, { ...e.item, revision });
    if (
      m.item.id === e.item.id &&
      m.item.proposal === e.item.proposal &&
      m.kind === "draft" &&
      m.action === e.action &&
      m.origin === e.origin &&
      m.destination === e.destination &&
      m.source === e.source &&
      m.output !== e.output &&
      m.body === edit.body
    )
      return revision;
  } catch {
    // An unavailable, expired or restricted version never releases a duplicate guard.
  }
}

type Followup = Pick<DeliveryReceipt, "ticket" | "item" | "kind" | "status"> &
  Pick<DeliveryMaterial, "action" | "output" | "origin" | "destination" | "source"> & {
    basis?: import("./DeliveryImpact.js").DeliveryBasis;
    submitted?: boolean;
  };

// Tracking a new, independently authorized delivery must never release the
// original duplicate guard. A later edit, a fresh draft or a matching number
// at a different destination cannot close an earlier correction.
export function followupReceipt<T extends Followup>(
  original: T,
  later: readonly T[],
  after: string,
  rate: string | undefined,
  direct: boolean,
  verifiedBasis: (item: T) => boolean
) {
  const stamp = original.basis?.index.at;
  if (!stamp) return;
  let pending: { ticket: string; status: "pending" } | undefined;
  for (const next of later) {
    const index = next.basis?.index;
    if (
      !index?.at ||
      index.at <= stamp ||
      next.ticket === original.ticket ||
      next.kind !== original.kind ||
      next.source !== original.source ||
      next.destination !== original.destination ||
      (next.kind === "draft" && next.origin !== original.origin) ||
      next.action === original.action ||
      next.output === original.output ||
      !next.submitted ||
      !verifiedBasis(next)
    )
      continue;
    const use = index.uses.find((u) => u.ref === after && u.explicit);
    if (
      !use ||
      (direct && use.derivedOnly) ||
      (rate && use.rate !== rate) ||
      index.uses.some((u) => u.field === use.field && u.value !== use.value)
    )
      continue;
    if (next.status === "verified") return { ticket: next.ticket, status: "verified" as const };
    if (next.status === "unknown" || next.status === "accepted")
      pending = { ticket: next.ticket, status: "pending" as const };
  }
  return pending;
}
