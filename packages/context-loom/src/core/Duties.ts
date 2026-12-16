import { localCitation } from "./HandCommitments.js";
import type { CoreDocument, CoreProposal, DocumentReference } from "../../../shared/src/LoomCoreTypes.js";
import { check, hash, key, originalKey, unique, type StoredOriginal } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { markDisclosures } from "./Disclosure.js";
import { dutyGroups, dutyTitle } from "./DutyIdentity.js";
import { windowState } from "./WindowAging.js";

export { dutySchema } from "./DutySchema.js";

interface Duty {
  id: string;
  context: string;
  domain: CoreDocument["domain"];
  lead: string;
  request: string;
  title: string;
  why: string;
  risk: string;
  due: string;
  priority: CoreProposal["priority"];
  refs: string[];
  documentRefs?: DocumentReference[];
  members: { id: string; identity: string }[];
}

function identity(p: CoreProposal) {
  return hash(
    "member",
    p.id,
    p.request,
    p.taskId,
    p.kind,
    p.artifact,
    p.target,
    p.targetRef,
    [...p.refs].sort(),
    p.documentRefs,
    p.title,
    p.why,
    p.priority,
    p.due,
    p.options
  );
}

function duty(
  context: string,
  domain: CoreDocument["domain"],
  group: CoreProposal[],
  evidence: CoreDocument["evidence"]
): Duty {
  const [p] = group;
  check(
    p.taskId && p.request && new Set(group.map((q) => q.id)).size === group.length,
    "待办标识缺失或成果重复"
  );
  const refs = unique(group.flatMap((q) => q.refs));
  const paragraphs = group.flatMap((q) => q.documentRefs ?? []);
  const documentRefs = [
    ...new Map(paragraphs.map((r) => [key(r.id, r.anchor, r.revision, r.digest), r])).values(),
  ];
  return {
    id: p.taskId,
    context,
    domain,
    lead: p.id,
    request: p.request,
    title: dutyTitle({ evidence }, group),
    why: p.why,
    risk: group.find((q) => q.risk)?.risk ?? "",
    priority: p.priority,
    due: p.due,
    refs,
    ...(documentRefs.length ? { documentRefs } : {}),
    members: group.map((q) => ({ id: q.id, identity: identity(q) })),
  };
}

function removeExcept(db: CoreDatabase, context: string, ids: string[]) {
  db.run(
    "DELETE FROM duties WHERE context=? AND id NOT IN (SELECT value FROM json_each(?))",
    context,
    JSON.stringify(ids)
  );
}

export function clearDuties(db: CoreDatabase, contextId: string) {
  check(db.sql.isTransaction, "待办清退须与依据变更同时提交");
  db.run("DELETE FROM duty_queue WHERE context=?", contextId);
  db.run("DELETE FROM duties WHERE context=?", contextId);
}

const output = (p: CoreProposal) =>
  p.kind !== "decision" &&
  p.kind !== "todo" &&
  !!p.body &&
  (p.state === "preview" || (p.edited && p.state === "changed"));
export const outputProof = (p: CoreProposal) => hash("output", identity(p), p.body, p.edited, p.state);
function storeOutput(db: CoreDatabase, p: CoreProposal, taskId: string) {
  const data = JSON.stringify({
    kind: p.kind,
    request: p.request,
    refs: p.refs,
    documentRefs: p.documentRefs,
    artifact: p.artifact,
    targetRef: p.targetRef,
    edited: p.edited,
    state: p.state,
  });
  // Reconciliation of A must not advance B's version. Content, the exact
  // audience and adopted proofs matter here, never the whole context digest.
  const proof = outputProof(p);
  const result = db.run(
    `INSERT INTO duty_outputs(id,duty,version,proof,data) VALUES(?,?,1,?,?)
    ON CONFLICT(id) DO UPDATE SET version=version+(proof!=excluded.proof),proof=excluded.proof,data=excluded.data
    WHERE duty_outputs.duty=excluded.duty`,
    p.id,
    taskId,
    proof,
    data
  );
  check(result.changes === 1, "成果不属于当前待办");
}

/** Publication, recovery of an edit, and a later manual revision share this
 * transaction. None may mint another assignment or expand its audience. */
export function publishDuties(db: CoreDatabase, doc: CoreDocument, basis: string) {
  check(db.sql.isTransaction, "待办与成果必须同时提交");
  if (doc.status !== "current" || doc.pendingStage === "S3") return clearDuties(db, doc.id);
  const tasks = db.items<Duty>("SELECT data FROM duties WHERE context=?", doc.id);
  const queue = db.sql.prepare("SELECT basis,scope,generation FROM duty_queue WHERE context=?").get(doc.id);
  if (queue)
    check(
      queue.basis === basis &&
        queue.scope === db.auth.revision &&
        queue.generation === db.meta<number>("generation"),
      "待办依据或授权已变化"
    );
  // A manually edited, changed output is held for a verified replacement.
  // It cannot be actionable, but its original registration must survive.
  const proposals = doc.proposals.filter(
    (p) =>
      p.taskId &&
      (p.state !== "changed" || tasks.some((t) => t.id === p.taskId && t.members.some((m) => m.id === p.id)))
  );
  const ids: string[] = [];
  for (const group of dutyGroups(proposals)) {
    const task = duty(doc.id, doc.domain, group, doc.evidence);
    const saved = tasks.find((t) => t.id === task.id);
    check(
      saved &&
        task.members.every((m) => saved.members.some((s) => s.id === m.id && s.identity === m.identity)),
      "成果缺少制稿前登记的待办或依据已变化"
    );
    db.run(
      "UPDATE duties SET phase='current',data=? WHERE id=? AND context=?",
      JSON.stringify(task),
      task.id,
      doc.id
    );
    ids.push(task.id);
    const outputs = group.filter(output);
    db.run(
      "DELETE FROM duty_outputs WHERE duty=? AND id NOT IN (SELECT value FROM json_each(?))",
      task.id,
      JSON.stringify(outputs.map((p) => p.id))
    );
    for (const p of outputs) storeOutput(db, p, task.id);
  }
  removeExcept(db, doc.id, ids);
  db.run("DELETE FROM duty_queue WHERE context=?", doc.id);
}

/**
 * LLM-Native duty registration: enforces real authorization, domain isolation, and
 * evidence-reference integrity inside a single transaction without brittle name regexes.
 */
export function syncNativeDuties(db: CoreDatabase, doc: CoreDocument, basis: string) {
  check(db.sql.isTransaction && basis, "待办与成果必须在有效事务中登记");
  if (doc.status !== "current") return clearDuties(db, doc.id);
  const auth = db.auth;
  const paused = new Set(auth.selection.paused);
  const allowedSources = new Set(
    auth.bindings
      .filter((b) => b.domain === doc.domain && !b.localOnly && !paused.has(b.source))
      .map((b) => b.source)
  );
  const evById = new Map(doc.evidence.map((e) => [e.id, e]));
  const eligible = doc.proposals.filter(
    (p) =>
      p.taskId &&
      p.request &&
      p.state !== "changed" &&
      p.refs.length > 0 &&
      p.refs.every((r) => {
        const ev = evById.get(r);
        return Boolean(ev && allowedSources.has(ev.source));
      })
  );
  if (!eligible.length) return clearDuties(db, doc.id);
  const ids: string[] = [];
  for (const group of dutyGroups(eligible)) {
    const task = duty(doc.id, doc.domain, group, doc.evidence);
    db.run(
      `INSERT INTO duties(id,context,basis,phase,data) VALUES(?,?,?,'current',?)
      ON CONFLICT(id) DO UPDATE SET basis=excluded.basis,phase='current',data=excluded.data
      WHERE duties.context=excluded.context`,
      task.id,
      doc.id,
      basis,
      JSON.stringify(task)
    );
    ids.push(task.id);
    const outputs = group.filter(output);
    db.run(
      "DELETE FROM duty_outputs WHERE duty=? AND id NOT IN (SELECT value FROM json_each(?))",
      task.id,
      JSON.stringify(outputs.map((p) => p.id))
    );
    for (const p of outputs) storeOutput(db, p, task.id);
  }
  removeExcept(db, doc.id, ids);
  db.run("DELETE FROM duty_queue WHERE context=?", doc.id);
}

/** Filter the current compatibility views by the live ledger, never by a title.
 * Formerly edited, disabled previews are history, not another active task. */
export function currentDuties(db: CoreDatabase, docs: readonly CoreDocument[]): CoreDocument[] {
  const tasks = db.items<Duty>("SELECT data FROM duties WHERE phase='current'");
  const members = new Map(
    tasks.flatMap((t) => t.members.map((m) => [key(t.context, t.id, m.id), m.identity] as const))
  );
  const proofs = new Map(
    db.sql
      .prepare("SELECT id,duty,proof FROM duty_outputs")
      .all()
      .map((row) => [key(row.duty, row.id), row.proof])
  );
  return docs.map((doc) => {
    if (doc.status !== "current") return doc;
    const proposals = doc.proposals.filter(
      (p) =>
        !p.taskId ||
        p.state === "changed" ||
        (members.get(key(doc.id, p.taskId, p.id)) === identity(p) &&
          (!output(p) || proofs.get(key(p.taskId, p.id)) === outputProof(p)))
    );
    return proposals.length === doc.proposals.length ? doc : { ...doc, proposals };
  });
}

function pendingProposal(t: Duty): CoreProposal {
  return {
    id: t.lead,
    taskId: t.id,
    request: t.request,
    kind: "todo",
    title: t.title,
    why: t.why,
    risk: t.risk,
    due: t.due,
    refs: t.refs,
    documentRefs: t.documentRefs,
    priority: t.priority,
    options: [],
    target: "",
    body: "",
    edited: false,
    state: "pending",
  };
}

/** Read-only interruption recovery. The document owner separately guards the
 * exact paragraph references before returning a queued view to the renderer. */
export function pendingDuties(db: CoreDatabase, now: number): CoreDocument[] {
  const auth = db.auth;
  const rows = db.sql
    .prepare(`SELECT q.context,q.basis,q.data FROM duty_queue q LEFT JOIN matters m ON q.context=m.id
    WHERE q.scope=? AND q.generation=? AND q.revision=coalesce(m.revision,0)
    AND (m.id IS NULL OR m.state='pending')`)
    .all(auth.revision, db.meta<number>("generation"));
  return rows.flatMap((row) => {
    const doc = JSON.parse(String(row.data)) as CoreDocument;
    if (
      doc.id !== row.context ||
      windowState(doc, now) !== "current" ||
      !doc.evidence.every((e) => {
        const b = auth.bindings.find((b) => b.source === e.source);
        if (!b || b.domain !== doc.domain || b.localOnly || auth.selection.paused?.includes(e.source))
          return false;
        if (e.origin.startsWith("hand:")) return !!localCitation(db, doc, e);
        const o = db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE id=? AND source=? AND version=? AND active=1",
          e.origin,
          e.source,
          e.version
        );
        return (
          o &&
          o.domain === b.domain &&
          o.account === b.account &&
          o.category === b.category &&
          o.id === key(b.source, b.fingerprint, o.object, o.version) &&
          o.id === e.origin &&
          o.version === e.version &&
          o.when === e.when &&
          o.source === e.source &&
          o.title === e.title &&
          o.actor === e.actor &&
          o.locator === e.locator &&
          o.text.slice(e.start, e.end) === e.quote &&
          e.id === key(originalKey(o), e.start, e.end, e.subject, e.value, e.attribute)
        );
      })
    )
      return [];
    const duties = db.items<Duty>(
      "SELECT data FROM duties WHERE context=? AND basis=? AND phase='staged'",
      row.context,
      row.basis
    );
    if (!duties.length) return [];
    doc.proposals = duties.map(pendingProposal);
    markDisclosures(doc, auth.selection.rules);
    return [doc];
  });
}
