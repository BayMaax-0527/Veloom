import type { BriefChange } from "../../../shared/src/LoomBrief.js";
import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import {
  authorityMap,
  date,
  hash,
  key,
  originalKey,
  type Authorization,
  type Binding,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import { exactDue } from "./Conflicts.js";
import type { CoreDatabase } from "./Database.js";
import { markDisclosures } from "./Disclosure.js";
import { responsible, verifiedBlock, type BlockResult, type Observation } from "./Evidence.js";
import { blockSize, type Journal } from "./Journal.js";
import { day, entryPrefix, normalize, ownerKey } from "./MemoryStore.js";
import { reasoningEngine } from "./ModelScope.js";
import { obligation, replyRequest, requested } from "./Obligations.js";
import { readableRevision } from "./RevisionAccess.js";
import { windowState } from "./WindowAging.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

type Review = Omit<BriefChange, "unread"> & { deadlineReview: true };
type Deadline = { proposal: CoreProposal; when: number };
const prefix = "deadline:v1:";
const supported = ["workspace", "capture", "cli", "mcp", "mail"];

// A bare date, an assumed clock time or a relative weekday cannot survive the
// original's window. Keep the exact clock (including its zone) in the proof.
function deadlines(doc: CoreDocument) {
  const result: Deadline[] = [];
  for (const proposal of doc.proposals) {
    if (
      !proposal.request ||
      proposal.edited ||
      proposal.target ||
      proposal.targetRef ||
      proposal.state === "changed" ||
      !["todo", "decision", "document", "plan"].includes(proposal.kind) ||
      proposal.id !== key(doc.id, proposal.kind, proposal.request, undefined)
    )
      continue;
    const raw = proposal.due.trim().replace(/日(?=\d{1,2}:\d{2})/u, "日 ");
    if (!/^(?:\d{4}-\d{1,2}-\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日)[T ]/.test(raw)) continue;
    const when = exactDue(raw);
    if (
      Number.isFinite(when) &&
      doc.evidence.some(
        (e) =>
          e.type === "request" &&
          proposal.refs.includes(e.id) &&
          when > Date.parse(e.when) + 30 * day &&
          when <= Date.parse(e.when) + 365 * day
      )
    )
      result.push({ proposal, when });
  }
  return result.sort((a, b) => a.when - b.when || a.proposal.id.localeCompare(b.proposal.id));
}

// Check the actual sentence, including its boundaries outside the model's
// excerpt. A time quoted for a meeting, a condition, or a different recipient
// is not evidence of a deadline for the named person.
function explicit(f: Observation, { proposal: p, when }: Deadline, auth: Authorization) {
  const { original: o, claim: c } = f;
  if (
    !responsible(f, auth.selection) ||
    replyRequest(f) ||
    p.request !== obligation(f) ||
    !p.refs.includes(f.view.id) ||
    !(when > date(o.when) + 30 * day && when <= date(o.when) + 365 * day)
  )
    return false;
  const text = requested(f);
  const start = c.start + c.quote.indexOf(text),
    end = start + text.length;
  const stop = /[。！？；!?;\n]/;
  if (
    !text.trim() ||
    c.quote.indexOf(text) !== c.quote.lastIndexOf(text) ||
    (start > 0 && !stop.test(o.text[start - 1])) ||
    (end < o.text.length && !stop.test(text.at(-1)!) && !stop.test(o.text[end]))
  )
    return false;
  if (
    o.category === "mail" &&
    includesAnyTerm(text, ["回复", "回信", "回邮", "答复", "回函", "回覆", "确认", "反馈", "告知"])
  )
    return false;
  if (
    includesAnyTerm(o.text.slice(Math.max(0, start - 80), start), [
      "示例",
      "模板",
      "原始邮件",
      "已作废",
      "已撤回",
      "仅供参考",
    ]) ||
    /已(?:办|完成|提交|回复|撤回|取消)|作废|改期|延期|不再|无需|撤销|取消|改由/.test(
      o.text.slice(end, end + 160)
    )
  )
    return false;
  const stamp = p.due.trim().replace(/前$/, "").trim();
  const i = text.indexOf(stamp);
  if (i < 0 || i !== text.lastIndexOf(stamp) || !text.includes(p.due)) return false;
  const left = text.slice(0, i),
    right = text.slice(i + stamp.length);
  if (
    /[\d.:\-+]$/.test(left) ||
    /^[\d.:a-z+-]/i.test(right) ||
    !(
      /^\s*(?:以|之)?前/.test(right) ||
      /(?:截止|截至|最迟)(?:时间|期限|日期)?(?:是|为|到|至|在|于)?[：:\s]*$/.test(left)
    )
  )
    return false;
  const rest = left + right;
  if (
    /\d{4}[-年]\d{1,2}|\d{1,2}:\d{2}|明天|今天|下周|周[一二三四五六日天]|如果|若|除非|假如|可能|建议|考虑|暂定|原定|是否|取消|改期|延期|改为|更正|无需|不必|不再|作废|撤回|转交|已|[？?]/.test(
      rest
    )
  )
    return false;
  const body = text.trimStart();
  const lead = body.startsWith("请") || body.startsWith("由") ? body.slice(1) : body;
  if (!lead.startsWith(c.subject)) return false;
  const task = lead
    .slice(c.subject.length)
    .replace(/^[,，：:\s]+/, "")
    .replace(/^请[你您]?/, "");
  return (
    /^(?:须|需|务必|必须|负责|应当|应于|最迟|在|于|完成|提交|报送|上传|上报|安排|跟进|办理|决定|确认)/.test(
      task
    ) &&
    !/由|转交|请(?:让|通知|转告|提醒)|请勿|不要|不得|不能|无需|暂缓|暂停|待定|仅供|示例|不需要/.test(task)
  );
}

// Recover only a local lookup key from the host's original locator. No path
// resolution, external search, connector calls, new permissions or retained keys.
function objectAt(b: Binding, e: EvidenceView) {
  if (b.category === "workspace") return e.locator;
  if (b.category === "capture") return e.locator.split("#").at(-1);
  if (b.category === "mail") return e.locator.match(/ · UID (\d+\/\d+)(?: · |$)/)?.[1];
  if (e.locator.startsWith(b.label + " · ")) return key(e.source, e.locator.slice(b.label.length + 3));
}

function citation(db: CoreDatabase, doc: CoreDocument, binding: Binding, e: EvidenceView) {
  const row = db.sql
    .prepare(
      "SELECT o.identity,o.data,o.object,o.occurred FROM originals o JOIN dependencies d ON o.id=d.origin " +
        "WHERE d.matter=? AND o.id=? AND o.active=1 AND o.source=? AND o.version=? AND json_valid(o.data) " +
        "AND EXISTS (SELECT 1 FROM runs r,json_each(r.data,'$.sources') s WHERE r.generation=o.seen AND " +
        "json_extract(r.data,'$.stage')='S4' AND json_extract(r.data,'$.status') IN ('completed','partial') AND " +
        "json_extract(s.value,'$.source')=o.source AND json_extract(s.value,'$.status')='complete' AND json_extract(s.value,'$.pages')>0) " +
        "AND NOT EXISTS(SELECT 1 FROM blocks WHERE parent=o.id AND result IS NULL)"
    )
    .get(doc.id, e.origin, e.source, e.version);
  if (!row) return;
  const o: StoredOriginal = JSON.parse(String(row.data));
  if (
    o.id !== e.origin ||
    o.when !== e.when ||
    Date.parse(e.when) !== row.occurred ||
    o.source !== e.source ||
    o.version !== e.version ||
    o.object !== row.object ||
    o.object !== objectAt(binding, e) ||
    o.stamp?.endsWith(":partial") ||
    o.domain !== doc.domain ||
    o.account !== binding.account ||
    o.category !== binding.category ||
    o.locator !== e.locator ||
    o.title !== e.title ||
    o.actor !== e.actor ||
    o.text.slice(e.start, e.end) !== e.quote ||
    o.id !== key(binding.source, binding.fingerprint, o.object, o.version) ||
    row.identity !== originalKey(o) ||
    e.id !== key(row.identity, e.start, e.end, e.subject, e.value, e.attribute)
  )
    return;
  if (
    o.category === "mail" &&
    (!o.mail?.direct ||
      o.mail.sentBySelf ||
      !o.actor ||
      o.actor === o.account ||
      !o.mail.recipient.split(/,\s*/).includes(o.account))
  )
    return;
  const offset = Math.floor(e.start / blockSize) * blockSize;
  const block = db.sql
    .prepare("SELECT id,result FROM blocks WHERE parent=? AND offset=? AND json_valid(result)")
    .get(o.id, offset);
  if (!block) return;
  const result: BlockResult = JSON.parse(String(block.result));
  if (
    !verifiedBlock(
      { id: String(block.id), evidence: o, offset, content: o.text.slice(offset, offset + blockSize) },
      result
    )
  )
    return;
  const claim = result.claims.find(
    (c) =>
      c.kind === e.type &&
      c.start === e.start &&
      c.end === e.end &&
      c.quote === e.quote &&
      c.subject === e.subject &&
      c.value === e.value &&
      c.attribute === e.attribute &&
      c.effective === e.effective &&
      normalize(c.topic) === normalize(doc.topic) &&
      normalize(c.period) === normalize(doc.period) &&
      normalize(c.group) === normalize(doc.group)
  );
  return claim && { original: o, claim, view: e, alternatives: [o.id] };
}

function allowedHead(db: CoreDatabase, auth: Authorization, doc: CoreDocument) {
  if (
    doc.status !== "current" ||
    doc.pendingStage ||
    doc.author !== "model" ||
    !doc.conclusion ||
    doc.decisions.length ||
    doc.proposals.some((p) => p.state === "changed" || p.edited) ||
    doc.links.some((l) => l.relation !== "detail" && l.relation !== "support") ||
    doc.evidence.some((e) => e.type !== "request" && e.type !== "fact")
  )
    return;
  const v = db.get<StoredRevision>(
    "SELECT data FROM revisions WHERE matter=? AND revision=? AND json_valid(data)",
    doc.id,
    doc.revision
  );
  if (
    !v ||
    v.id !== doc.id ||
    v.revision !== doc.revision ||
    v.author !== doc.author ||
    v.createdAt !== doc.createdAt ||
    v.title !== doc.title ||
    v.body !== doc.body ||
    !readableRevision(db)(v) ||
    v.decision ||
    v.sections.some((s) => s.human) ||
    doc.evidence.some((e) => !v.sources.includes(e.source))
  )
    return;
  const sources = auth.bindings.filter((b) => v.sources.includes(b.source));
  if (
    sources.length !== v.sources.length ||
    sources.some(
      (b) =>
        auth.selection.paused?.includes(b.source) ||
        b.localOnly ||
        b.domain !== doc.domain ||
        !supported.includes(b.category)
    )
  )
    return;
  for (const e of doc.evidence) {
    const b = sources.find((item) => item.source === e.source);
    const object = b && objectAt(b, e);
    if (!b || !object || e.origin !== key(b.source, b.fingerprint, object, e.version)) return;
  }
  if (
    db.sql
      .prepare(
        "SELECT 1 FROM meta WHERE (id GLOB 'delivery:*' OR id GLOB 'deliveryTrail:*') AND json_extract(value,'$.item.id')=?"
      )
      .get(doc.id) ||
    db.sql
      .prepare(
        "SELECT 1 FROM meta WHERE id GLOB ? AND json_extract(value,'$.matter')=? AND " +
          "json_extract(value,'$.kind') IN ('adopted','sent','success','failure','correction')"
      )
      .get(entryPrefix + "*", doc.id)
  )
    return;
  return { v, sources };
}

// Only an irreversible digest replaces the retired baseline. No additional body,
// new action, renewed source receipt or extra row. Never a current S2 digest.
function proof(
  db: CoreDatabase,
  auth: Authorization,
  doc: CoreDocument,
  v: StoredRevision,
  dates: Deadline[]
) {
  return (
    prefix +
    hash(
      db.meta<string>("instance"),
      ownerKey(auth),
      auth.selection.rules,
      reasoningEngine(auth, v.sources),
      v.authorities,
      doc,
      dates.map((d) => d.when)
    )
  );
}

/** Called before trimming the exact dependencies. Pending, unverified and
 * pre-existing historical rows cannot acquire a deadline marker by projection. */
export function deadlineBasis(db: CoreDatabase, doc: CoreDocument, at: string) {
  const now = date(at);
  const dates = deadlines(doc);
  if (!dates.some((d) => d.when > now) || windowState(doc, now) !== "history") return "";
  const row = db.sql
    .prepare("SELECT basis FROM matters WHERE id=? AND revision=? AND state='current'")
    .get(doc.id, doc.revision);
  if (!/^[a-f0-9]{64}$/.test(String(row?.basis))) return "";
  const auth = db.auth;
  const head = allowedHead(db, auth, doc);
  if (!head) return "";
  const facts: Observation[] = [];
  for (const e of doc.evidence) {
    const observation = citation(db, doc, head.sources.find((b) => b.source === e.source)!, e);
    if (!observation) return "";
    facts.push(observation);
  }
  if (
    !dates.every(
      (d) =>
        d.proposal.refs.every((id) => facts.some((f) => f.view.id === id)) &&
        facts.some((f) => explicit(f, d, auth))
    )
  )
    return "";
  return proof(db, auth, doc, head.v, dates);
}

// The same locator may have returned with a different version, even one that
// S1 deemed irrelevant. Check only existing rows for that exact authorized key.
function replaced(db: CoreDatabase, sources: Binding[], doc: CoreDocument) {
  const version = db.sql.prepare("SELECT 1 FROM originals WHERE source=? AND object=? AND id!=?");
  return doc.evidence.some((e) => {
    const b = sources.find((s) => s.source === e.source);
    const object = b && objectAt(b, e);
    return !!object && !!version.get(e.source, object, e.origin);
  });
}

// Exclude restricted, paused, changed-account and unsupported versions in SQL,
// before bringing their document bodies into the projection.
function scopedRows(db: CoreDatabase, auth: Authorization, idleBefore?: number) {
  const allowed = authorityMap(
    auth.bindings.filter(
      (b) => !b.localOnly && supported.includes(b.category) && !auth.selection.paused?.includes(b.source)
    )
  );
  const idle =
    idleBefore === undefined
      ? ""
      : " OR (m.state='current' AND EXISTS " +
        "(SELECT 1 FROM dependencies d JOIN originals o ON d.origin=o.id WHERE d.matter=m.id AND o.occurred<?))";
  const select = db.sql.prepare(
    "SELECT m.id,m.revision,m.state,m.basis,m.data FROM matters m " +
      "WHERE ((m.state='history' AND m.basis GLOB ?)" +
      idle +
      ") AND json_valid(m.data) AND EXISTS " +
      "(SELECT 1 FROM revisions v WHERE v.matter=m.id AND v.revision=m.revision AND json_valid(v.data) AND " +
      "json_array_length(v.data,'$.authorities')>0 AND NOT EXISTS (SELECT 1 FROM json_each(v.data,'$.authorities') a " +
      "WHERE a.value NOT IN (SELECT value FROM json_each(?))))"
  );
  const params = idleBefore === undefined ? [] : [idleBefore];
  return select.iterate(prefix + "*", ...params, JSON.stringify([...allowed.values()]));
}

/** Forget a displaced marker before its replacement leaves the rolling window.
 * A pause alone must not destroy local history or change any other baseline. */
export function pruneDeadlineReviews(db: CoreDatabase, at: string) {
  const now = date(at),
    auth = db.auth;
  const invalid: Array<{ id: string; basis: string }> = [];
  for (const row of scopedRows(db, auth)) {
    const doc: CoreDocument = JSON.parse(String(row.data));
    if (
      doc.id !== row.id ||
      doc.revision !== row.revision ||
      !/^deadline:v1:[a-f0-9]{64}$/.test(String(row.basis))
    )
      continue;
    if (deadlines(doc).some((d) => d.when > now) && !replaced(db, auth.bindings, doc)) continue;
    invalid.push({ id: doc.id, basis: String(row.basis) });
  }
  for (const item of invalid)
    db.run("UPDATE matters SET basis='' WHERE state='history' AND id=? AND basis=?", item.id, item.basis);
}

/** A local, read-only question for the changes section. The caller handles the
 * existing per-item hold and a separate seen mark for this single reminder. */
export function deadlineReviews(
  journal: Journal,
  at: string,
  getSignal: (doc: CoreDocument, proposals: CoreProposal[]) => string,
  shouldSkip: (id: string) => boolean
): Review[] {
  const { db } = journal;
  const auth = db.auth,
    now = date(at);
  const last = journal.lastRead();
  if ((last && (last.status === "running" || date(last.startedAt) > now)) || now > journal.now()) return [];
  const result: Array<{ when: number; review: Review }> = [];
  // Also cover an idle app whose rolling window has expired in the read
  // projection, before the next run has had a chance to physically trim it.
  for (const row of scopedRows(db, auth, now - 30 * day)) {
    const doc: CoreDocument = JSON.parse(String(row.data));
    if (doc.id !== row.id || doc.revision !== row.revision || windowState(doc, now) !== "history") continue;
    const dates = deadlines(doc);
    const next = dates.find((d) => d.when > now && d.when <= now + 7 * day);
    if (!next) continue;
    const head = allowedHead(db, auth, doc);
    if (!head || replaced(db, head.sources, doc)) continue;
    const seal = row.state === "history" ? row.basis : deadlineBasis(db, doc, at);
    if (seal !== proof(db, auth, doc, head.v, dates)) continue;
    // The original brief included disclosures inferred at projection time.
    // Ignore must match that exact signal even if no risk was stored in the row.
    markDisclosures(doc, auth.selection.rules);
    if (shouldSkip(getSignal(doc, doc.proposals))) continue;
    const { when, proposal: p } = next;
    const id = key("deadline-review", doc.id, p.request, when);
    const personal = doc.domain === "personal",
      risk = personal || !!doc.risk || doc.proposals.some((p) => !!p.risk);
    const title = personal ? "个人安排" : risk ? "含敏感信息的工作安排" : doc.topic.trim().slice(0, 80);
    const label = risk ? "原记录中的期限临近" : "原记录中的期限为 " + p.due.trim().replace(/前$/, "").trim();
    result.push({
      when,
      review: {
        id,
        matter: doc.id,
        revision: doc.revision,
        domain: doc.domain,
        risk,
        title,
        deadlineReview: true,
        detail: label + "，尚未核实是否已完成或改期。",
      },
    });
  }
  return result
    .sort((a, b) => a.when - b.when || a.review.id.localeCompare(b.review.id))
    .map((v) => v.review);
}
