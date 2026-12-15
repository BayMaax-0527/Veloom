import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import {
  hash,
  key,
  originalKey,
  type Binding,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { textDigest } from "./DeliveryAmendment.js";
import {
  applyPatch,
  deliverySelection,
  fileTarget,
  mailOutput,
  ticketId,
  type DeliveryMaterial,
} from "./DeliveryMaterial.js";
import { readableRevision } from "./RevisionAccess.js";

type VerifiedEntry = Pick<DeliveryReceipt, "ticket" | "proof"> &
  Pick<DeliveryMaterial, "item" | "kind" | "action" | "source" | "origin" | "destination" | "output"> & {
    route: string;
    nonce: string;
    submitted: boolean;
    pluginDispatch?: true;
    signedText?: string;
  };

// A later note can change the document revision without changing the signed action.
// Compare the actual result, including the full file or the exact mail envelope and body.
function matchesOutput(r: VerifiedEntry, p: CoreProposal, o: StoredOriginal) {
  if (p.kind === "patch") {
    if (
      o.category !== "workspace" ||
      p.edited ||
      p.target !== o.object ||
      o.locator !== o.object ||
      r.action !== hash("patch", o.source, o.object, o.version)
    )
      return false;
    try {
      return r.output === hash("file-result", applyPatch(o.text, fileTarget(p.body, true)));
    } catch {
      // A stale or malformed diff must remain visible to the normal invalidation path.
      return false;
    }
  }
  if (p.kind !== "draft") return false;
  if ((o.category === "cli" || o.category === "mcp") && o.dispatch) {
    const to = o.dispatch.targetLabel?.trim() || o.locator;
    if (!(p.target === to || p.target === to + " · " + o.title + " · " + o.locator || p.target === o.locator))
      return false;
    const action = hash(
      "plugin-dispatch",
      o.source,
      o.dispatch.pluginId,
      o.dispatch.actionName,
      o.dispatch.params ?? {},
      p.request
    );
    return r.pluginDispatch === true && r.action === action && r.signedText === textDigest(p.body);
  }
  if (o.category === "mail" && !o.mail?.direct && !o.mail?.sentBySelf) {
    const to = o.actor.trim().toLowerCase();
    if (!to || to === o.account.trim().toLowerCase()) return false;
    const subject = o.title.trim();
    if (!(p.target === to + " · " + o.title + " · " + o.locator || p.target === to + " · " + subject))
      return false;
    return (
      r.action === hash("standalone-mail", o.account, to, subject, p.request) &&
      r.output === hash("mail-standalone", o.account, [to], [], subject, p.body)
    );
  }
  if (
    o.category !== "mail" ||
    !o.mail?.direct ||
    o.mail.sentBySelf ||
    o.origin !== key(o.account, o.mail.message) ||
    p.target !== o.actor + " · " + o.title + " · " + o.locator ||
    r.action !== hash("reply", o.account, o.actor, o.mail.message, p.request)
  )
    return false;
  const subject = /^re:/i.test(o.title) ? o.title : "Re: " + o.title;
  return r.output === mailOutput(o.account, o.actor, subject, o.mail.message, p.body);
}

function matchesTarget(
  db: CoreDatabase,
  binding: Binding,
  r: VerifiedEntry,
  doc: CoreDocument,
  p: CoreProposal
) {
  if (p.kind !== r.kind || !p.targetRef || !p.refs.includes(p.targetRef)) return false;
  const target = doc.evidence.find((e) => e.id === p.targetRef);
  if (!target || target.origin !== r.origin || target.source !== r.source || !target.quote) return false;
  const row = db.sql
    .prepare(
      "SELECT data,object,identity FROM originals WHERE id=? AND source=? AND version=? AND active=1 AND json_valid(data)"
    )
    .get(target.origin, target.source, target.version);
  if (!row) return false;
  const o: StoredOriginal = JSON.parse(String(row.data));
  return (
    typeof o?.text === "string" &&
    o.object === row.object &&
    originalKey(o) === row.identity &&
    o.source === binding.source &&
    o.category === binding.category &&
    o.account === binding.account &&
    o.domain === binding.domain &&
    o.domain === doc.domain &&
    o.version === target.version &&
    o.id === target.origin &&
    o.id === key(o.source, binding.fingerprint, o.object, o.version) &&
    o.locator === target.locator &&
    o.title === target.title &&
    o.actor === target.actor &&
    o.when === target.when &&
    o.text.slice(target.start, target.end) === target.quote &&
    p.id === key(doc.id, p.kind, p.request, o.origin) &&
    r.destination === hash(o.source, o.object) &&
    matchesOutput(r, p, o)
  );
}

/** Read only. Retire an exact verified result before the desktop rechecks a file changed
 * by that very delivery. Never edit the journal, the stored preview or duplicate protection.
 * Execution windows and read freshness govern new submissions, not past results. */
export function projectActivePreviews(db: CoreDatabase, documents: CoreDocument[]): CoreDocument[] {
  const rows = db.items<VerifiedEntry>(`SELECT value AS data FROM meta WHERE id GLOB 'delivery:*'
    AND json_extract(value,'$.status')='verified' AND id='delivery:' || json_extract(value,'$.ticket')`);
  if (!rows.length) return documents;
  const active = new Map(documents.filter((d) => d.status === "current").map((d) => [d.id, d]));
  const bindings = new Map(db.auth.bindings.map((b) => [b.source, b]));
  const readable = readableRevision(db);
  for (const r of rows) {
    if (
      r.submitted !== true ||
      !ticketId.safeParse(r.ticket).success ||
      !ticketId.safeParse(r.nonce).success ||
      !deliverySelection.safeParse(r.item).success ||
      !/^[a-f0-9]{64}$/.test(r.route) ||
      r.proof !== hash("checked", r.ticket, r.output, r.route)
    )
      continue;
    const doc = active.get(r.item.id);
    const binding = bindings.get(r.source);
    if (!doc || !binding || doc.revision < r.item.revision) continue;
    const p = doc.proposals.find((p) => p.id === r.item.proposal);
    if (!p || p.state !== "preview") continue;
    const signed = db.get<StoredRevision>(
      "SELECT data FROM revisions WHERE matter=? AND revision=? AND json_valid(data)",
      doc.id,
      r.item.revision
    );
    if (
      !signed ||
      signed.id !== doc.id ||
      signed.revision !== r.item.revision ||
      !Array.isArray(signed.sources) ||
      !Array.isArray(signed.authorities) ||
      !signed.sources.includes(r.source) ||
      !readable(signed) ||
      !matchesTarget(db, binding, r, doc, p)
    )
      continue;
    active.set(doc.id, {
      ...doc,
      proposals: doc.proposals.filter((item) => item !== p),
      verifiedActions: [...(doc.verifiedActions ?? []), r.kind],
    });
  }
  return documents.map((doc) => active.get(doc.id) ?? doc);
}
