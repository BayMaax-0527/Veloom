import { z } from "zod";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { date, hash, key, previewSchema, type StoredOriginal, type StoredRevision } from "./Contracts.js";
import { disclosure } from "./Disclosure.js";
import { dayMs, type Journal } from "./Journal.js";
import { checkedSource } from "./SourceVerification.js";
import { readableRevision } from "./RevisionAccess.js";

// A reprepare command selects a server-held S4 result. A client cannot include its own text or targets.
export const previewChangeSchema = z.union([
  previewSchema,
  previewSchema.omit({ body: true }).extend({ reprepare: z.literal(true) }),
]);

type Held = CoreProposal & { prepared?: { body: string; seal: string } };
const editable = (p: CoreProposal) => p.kind === "draft" || p.kind === "document" || p.kind === "plan";
export const samePreview = (a: CoreProposal, b: CoreProposal) =>
  a.id === b.id && a.kind === b.kind && a.request === b.request && a.target === b.target && a.targetRef === b.targetRef;

function seal(doc: CoreDocument, p: Held, basis: string, body: string) {
  const { prepared, previousRevision, replacement, ...proposal } = p;
  return hash("prepared-preview", basis, doc.id, doc.domain, doc.group, doc.topic, doc.period, proposal, body);
}

/** Keep a single alternative only in the active matter, never in its durable history, backup,
 * tasks or a send ticket. Only an output accepted by this publication can supply that text. */
export function retainPreview(doc: CoreDocument, basis: string, previews: CoreProposal[], rules: string) {
  if (doc.pendingStage) return;
  for (const p of doc.proposals as Held[]) {
    if (!editable(p) || !p.edited || p.state !== "changed") continue;
    const fresh = previews.find(candidate => samePreview(candidate, p));
    if (!fresh || fresh.edited || fresh.state !== "preview" || !fresh.body.trim()) continue;
    p.risk ||= disclosure(fresh.body, rules);
    p.prepared = { body: fresh.body, seal: seal(doc, p, basis, fresh.body) };
  }
}

export function missingPreview(doc: CoreDocument, basis: string) {
  return doc.proposals.some((p: Held) => editable(p) && p.edited && p.state === "changed" &&
    (!p.prepared || p.prepared.seal !== seal(doc, p, basis, p.prepared.body)));
}

export function holdForRetry({ prepared, replacement, previousRevision, ...p }: Held): CoreProposal {
  return { ...p, state: "changed" };
}

function lastEdit(journal: Journal, doc: CoreDocument, p: CoreProposal) {
  const { db } = journal;
  const readable = readableRevision(db);
  // A late snapshot unlock appends imported rows after newer local edits. Prefer the local history.
  const query = db.sql.prepare("SELECT data FROM revisions WHERE matter=? AND revision<=? " +
    "AND json_extract(data,'$.editedPreview.id')=? AND json_extract(data,'$.editedPreview.target')=? " +
    "ORDER BY coalesce(json_extract(data,'$.fromSnapshot'),0),revision DESC");
  for (const row of query.iterate(doc.id, doc.revision, p.id, p.target)) {
    const v: StoredRevision = JSON.parse(String(row.data));
    if (v.id === doc.id && v.author === "human" && v.editedPreview && readable(v)) return v;
  }
}

/** Check the same boundary on display and selection. Never use a prepared result as a fallback
 * for a withdrawn, expired, paused, incomplete, or differently addressed source. */
export function checkedReplacement(journal: Journal, doc: CoreDocument, p: Held, basis: string,
  edit = lastEdit(journal, doc, p)) {
  if (!basis || !p.prepared || doc.status !== "current" || doc.pendingStage || !editable(p) ||
      p.state !== "changed" || !p.edited || !edit || edit.editedPreview?.body !== p.body ||
      !p.prepared.body.trim() || p.prepared.seal !== seal(doc, p, basis, p.prepared.body)) return;
  const { db } = journal;
  const auth = db.auth;
  const head = db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", doc.id, doc.revision);
  if (!head || !readableRevision(db)(head)) return;
  const proof = new Map<string, NonNullable<ReturnType<typeof checkedSource>>>();
  const verify = (source: string) => {
    const binding = auth.bindings.find(b => b.source === source);
    if (!binding) return;
    const read = proof.get(source) ?? checkedSource(journal, auth.revision, binding);
    if (!read) return;
    proof.set(source, read);
    return { read, binding };
  };
  if (!p.refs.length || p.kind === "draft" && (!p.targetRef || !p.refs.includes(p.targetRef))) return;
  const now = journal.now();
  for (const ref of p.refs) {
    const e = doc.evidence.find(v => v.id === ref);
    if (!e || !head.sources.includes(e.source)) return;
    const scope = verify(e.source);
    if (!scope) return;
    const { binding, read } = scope;
    const o = db.get<StoredOriginal>("SELECT data FROM originals WHERE active=1 AND id=? AND source=? AND version=? AND seen=?",
      e.origin, e.source, e.version, read.generation);
    if (!o || o.source !== binding.source || o.category !== binding.category ||
        o.when !== e.when || o.title !== e.title || o.actor !== e.actor || o.account !== binding.account || o.domain !== doc.domain || binding.domain !== doc.domain ||
        o.id !== key(binding.source, binding.fingerprint, o.object, o.version) || o.id !== e.origin ||
        o.version !== e.version || date(o.when) <= now - 30 * dayMs || date(o.when) < read.from || date(o.when) > read.until ||
        o.locator !== e.locator || o.text.slice(e.start, e.end) !== e.quote) return;
    if (ref === p.targetRef && p.kind === "draft") {
      if (binding.category !== "mail" || !o.mail?.direct || o.mail.sentBySelf ||
          p.target !== o.actor + " · " + o.title + " · " + o.locator) return;
      const sent = auth.bindings.filter(b => b.category === "sent" && b.domain === o.domain &&
        b.account === o.account && b.fingerprint === binding.fingerprint);
      if (sent.length !== 1) return;
      const sentRead = verify(sent[0].source)?.read;
      if (!sentRead || date(o.when) < sentRead.from || date(o.when) > sentRead.until) return;
    }
  }
  return p.prepared.body;
}

export function projectPreviews(journal: Journal, doc: CoreDocument, basis: string) {
  for (const p of doc.proposals as Held[]) {
    delete p.replacement;
    delete p.previousRevision;
    if (editable(p)) {
      const previous = lastEdit(journal, doc, p);
      if (previous) {
        p.previousRevision = previous.revision;
        if (basis && p.prepared) {
          const body = checkedReplacement(journal, doc, p, basis, previous);
          if (body) p.replacement = body;
        }
      }
    }
    delete p.prepared;
  }
}

export function activatePreview(p: Held, body: string) {
  p.body = body;
  p.edited = false;
  p.state = "preview";
  delete p.prepared;
}
