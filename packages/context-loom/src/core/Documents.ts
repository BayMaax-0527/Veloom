import { randomUUID } from "node:crypto";
import type { CoreDecision, CoreDocument, CoreEdit, CorePreviewEdit, CoreProposal, CoreRevision } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, decideSchema, editSchema, hash, iso, key, requireItem,
  type Grant, type Section, type StoredOriginal, type StoredRevision, unique } from "./Contracts.js";
import { projectInsights } from "./Awareness.js";
import { unresolvedDeliveryRevisions } from "./DeliveryTrail.js";
import { markDisclosures } from "./Disclosure.js";
import { conflictEvidence } from "./ConflictEvidence.js";
import { activeRulings } from "./Obligations.js";
import type { Matter } from "./Evidence.js";
import type { Analysis, Context, Judgment } from "./Reasoning.js";
import type { Journal } from "./Journal.js";
import type { CoreDatabase } from "./Database.js";
import { checkStoredRevision, logicalHistory, recoverHistory, verifiedRecovery } from "./Snapshot.js";
import { readableRevision } from "./RevisionAccess.js";
import { windowState } from "./WindowAging.js";
import { activatePreview, checkedReplacement, holdForRetry, missingPreview, previewChangeSchema, projectPreviews,
  retainPreview, samePreview } from "./Reprepare.js";

const plain = (v: StoredRevision): CoreRevision => ({
  id: v.id, revision: v.revision, author: v.author, title: v.title, body: v.body, createdAt: v.createdAt, note: v.note,
  ...(v.editedPreview ? { editedPreview: v.editedPreview } : {}),
});
const joinSections = (items: Section[]) => items.map(s => s.text).join("\n\n");
const revisions = (db: CoreDatabase, id: string) =>
  db.items<StoredRevision>("SELECT data FROM revisions WHERE matter=? ORDER BY revision", id);
function addRevision(db: CoreDatabase, v: StoredRevision) {
  checkStoredRevision(v);
  check(unique(v.sections.map(s => s.id)).length === v.sections.length, "段落标识冲突，已保留上一版本");
  check(joinSections(v.sections) === v.body, "正文与段落版本不一致");
  db.run("INSERT INTO revisions VALUES(?,?,?)", v.id, v.revision, JSON.stringify(v));
}

function changes(base: Section[], body: string) {
  const values = body.split("\n\n");
  const reserved = new Set<string>();
  // Reserve direct matches before assigning moved or repeated paragraphs to remaining anchors.
  const result = values.map((text,i) => {
    if (base[i]?.text !== text) return;
    reserved.add(base[i].id);
    return base[i];
  });
  const moves = new Map<string, Section[]>();
  for (const part of base.toReversed()) if (!reserved.has(part.id)) {
    if (!moves.has(part.text)) moves.set(part.text, []);
    moves.get(part.text)!.push(part);
  }
  for (let i = 0; i < result.length; i++) if (!result[i]) {
    const moved = moves.get(values[i])?.pop();
    if (moved) {
      reserved.add(moved.id);
      result[i] = moved;
    }
  }
  const modified = base.filter(old => !reserved.has(old.id));
  const sections = result.map((part, i) => {
    if (part) return part;
    const old = base[i] && !reserved.has(base[i].id) ? base[i] : null;
    if (old) reserved.add(old.id);
    return { id: old?.id ?? randomUUID(), text: values[i], refs: old?.refs ?? [], human: true };
  });
  return { sections, modified };
}

const paragraphConflict = "同一段已有新版本，请对比差异后再保存。输入已保留";
const orderConflict = "段落顺序或插入位置冲突，请对比差异后再保存。输入已保留";
const sameOrder = (a: string[], b: string[]) => a.length === b.length && a.every((id,i) => id === b[i]);

function combine(base: Section[], current: Section[], incoming: Section[]) {
  const anchors = new Set(base.map(s => s.id));
  const saved = new Map(current.map(s => [s.id, s]));
  const submitted = new Map(incoming.map(s => [s.id, s]));
  const kept = new Map<string, Section>();
  for (const original of base) {
    const head = saved.get(original.id);
    const next = submitted.get(original.id);
    if (!head || !next) {
      // A deletion wins only when the other writer did not edit the deleted paragraph.
      check((!head || head.text === original.text) && (!next || next.text === original.text), paragraphConflict);
      continue;
    }
    if (next.text === original.text || next.text === head.text) kept.set(head.id, head);
    else {
      check(head.text === original.text, paragraphConflict);
      kept.set(next.id, next);
    }
  }
  // Resolve moves separately from edits. Both sides may move the same anchors in the same order.
  const sequence = (parts: Section[]) => parts.filter(s => kept.has(s.id)).map(s => s.id);
  const before = [...kept.keys()];
  const latest = sequence(current);
  const desired = sequence(incoming);
  const order = sameOrder(before, desired) ? latest : desired;
  check(sameOrder(latest, before) || sameOrder(latest, order), orderConflict);
  const positions = new Map(order.map((id,i) => [id,i]));
  const slots = new Map<number, Section[]>();
  for (const parts of [current, incoming]) {
    let left = -1;
    let additions: Section[] = [];
    const closeGap = (right: number) => {
      if (additions.length) {
        // Keep each insertion between its original neighbors. Never move it to the tail on a stale save.
        check(right === left + 1, orderConflict);
        const prior = slots.get(right);
        if (prior) check(prior.length === additions.length && prior.every((s,i) => s.text === additions[i].text), orderConflict);
        else slots.set(right, additions);
        additions = [];
      }
      left = right;
    };
    for (const part of parts) {
      if (!anchors.has(part.id)) additions.push(part);
      else if (kept.has(part.id)) closeGap(positions.get(part.id)!);
    }
    closeGap(order.length);
  }
  return order.flatMap((id,i) => [...(slots.get(i) ?? []), kept.get(id)!]).concat(slots.get(order.length) ?? []);
}

function merge(base: StoredRevision, head: StoredRevision, input: CoreEdit) {
  const titleChanged = input.title !== base.title;
  const title = titleChanged ? input.title : head.title;
  check(!titleChanged || head.title === base.title || head.title === title, paragraphConflict);
  if (input.body === base.body || input.body === head.body) return { title, sections: head.sections, modified: [] };
  const { sections, modified } = changes(base.sections, input.body);
  if (base.revision === head.revision) return { title, sections, modified };
  return { title, sections: combine(base.sections, head.sections, sections), modified };
}

import { offerAfterEdit, readingForEdit, recheckOffer } from "./MatterRecheck.js";
import { recallMemory, guardMemory } from "./Memory.js";

export class Documents {
  readonly db: CoreDatabase;
  constructor(readonly journal: Journal, private readonly memoryTime?:string) { this.db = journal.db; }

  get(id: string) {
    return this.db.get<CoreDocument>("SELECT data FROM matters WHERE id=? AND state!='restricted'", id);
  }

  // Older heads have no top-level S2 refs. Use only this revision's untouched
  // summary, never a neighboring version or an unverified user paragraph.
  private projectConflicts(doc:CoreDocument) {
    if (!doc.links.some(l=>l.relation==="conflict")) return;
    const v = this.db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=? AND json_valid(data)",doc.id,doc.revision);
    const paused = this.db.auth.selection.paused;
    const verified = v && v.id===doc.id && v.revision===doc.revision && v.author===doc.author &&
      v.body===doc.body && v.title===doc.title && v.createdAt===doc.createdAt && readableRevision(this.db)(v) &&
      doc.evidence.every(e=>v.sources.includes(e.source)) && !v.sources.some(source=>paused?.includes(source));
    const support = verified ? v.sections.find(s=>s.id===key(doc.id,"summary") && !s.human)?.refs : undefined;
    const links = conflictEvidence(doc.evidence,support ?? [],doc.links);
    if (links.length<doc.links.length) doc.unknowns = unique([...doc.unknowns,"有一处原文关系尚未核实，暂不判断是否冲突。"]);
    doc.links = links;
  }

  list(): CoreDocument[] {
    const rows = this.db.sql.prepare("SELECT state,basis,data FROM matters WHERE state!='restricted' ORDER BY rowid DESC").all();
    const rules = this.db.auth.selection.rules;
    const now = this.journal.now();
    return rows.map(r => {
      const doc: CoreDocument = JSON.parse(String(r.data));
      // A reader can open the app long after the last run, or while its clock is behind.
      const status = r.state === "current" ? windowState(doc, now) : r.state as CoreDocument["status"];
      if (status==="current" && r.basis && doc.status==="current") this.projectConflicts(doc);
      projectPreviews(this.journal, doc, status === "current" ? String(r.basis) : "");
      projectInsights(doc,now);
      markDisclosures(doc, rules);
      if (status === "current") return doc;
      if (status==="pending") {
        const ticket=recheckOffer(this.journal,doc);
        if (ticket) doc.recheck=ticket;
      }
      delete doc.insights;
      return { ...doc, status, conclusion: "", links: [], evidence: [], decisions: [],
        unknowns: [], reasons: [], proposals: doc.proposals.filter(p => p.edited).map(p => ({ ...p, state: "changed" as const })) };
    });
  }

  history(id: string) {
    check(this.get(id), "无权读取该事项");
    const pending = unresolvedDeliveryRevisions(this.db,id,this.journal.now());
    return revisions(this.db,id).filter(readableRevision(this.db)).map(v => {
      const entry = plain(v);
      if (pending.has(v.revision)) entry.unresolvedDelivery = true;
      return entry;
    });
  }

  inspect(id: string, ref: string) {
    const doc = this.list().find(d => d.id === id);
    const citation = requireItem(doc?.evidence.find(e => e.id === ref), "该依据已经失效");
    const o = this.db.get<StoredOriginal>("SELECT data FROM originals WHERE active=1 AND id=?", citation.origin);
    check(o && this.db.auth.bindings.some(b => b.source === o.source) && o.domain === doc?.domain &&
      citation.version === o.version && o.text.slice(citation.start, citation.end) === citation.quote, "原件过期或无权读取");
    return { content: o.text, start: citation.start, end: citation.end, label: o.locator };
  }

  // After losing a mirror, allow the still-authorized primary's notes only once its exact citations were read again.
  // A changed identity or a missing primary must never promote the old version back into the new scope.
  private verifiedPrior(matter: Matter) {
    const prior = this.get(matter.id);
    if (prior) return prior;
    const held = this.db.get<CoreDocument>("SELECT data FROM matters WHERE id=? AND state='restricted'", matter.id);
    if (!held) return;
    const head = this.db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", matter.id, held.revision);
    if (!head || !readableRevision(this.db,this.journal.verifiedSources())(head)) return;
    if (held.evidence.every(e => matter.facts.some(f => f.view.id === e.id && f.view.source === e.source &&
        f.view.origin === e.origin && f.view.version === e.version && f.view.start === e.start && f.view.end === e.end))) return held;
  }

  private readyToRestore(matter: Matter) {
    const pending = verifiedRecovery(this.journal,matter.id,matter.facts.map(f => f.view));
    return pending && pending.domain === matter.facts[0].original.domain && pending.group === matter.group &&
      pending.topic === matter.topic && pending.period === matter.period ? pending : undefined;
  }

  context(matter: Matter, at: string): Context {
    const readable = readableRevision(this.db,this.journal.verifiedSources());
    const prior = this.verifiedPrior(matter) ? revisions(this.db, matter.id) : [];
    const recovered = this.readyToRestore(matter);
    const versions = [...(recovered?.history ?? []), ...logicalHistory(prior).filter(readable)];
    const live = new Set(matter.facts.map(f => f.view.id));
    const notes = unique([prior.at(-1), recovered?.history.at(-1)].flatMap(v =>
      v && readable(v) ? v.sections.filter(s => s.human && s.refs.every(ref => live.has(ref))).map(s => s.text) : []));
    const me = this.db.auth.selection;
    const rulings = activeRulings(matter, versions, me.name);
    return { matter, me, memory: recallMemory(this.journal,matter,this.memoryTime ?? at), coverage: this.journal.coverage(), at,
      notes, rulings, decisions: unique(rulings.map(r => r.text)) };
  }

  current(id: string) {
    return this.db.sql.prepare("SELECT revision,basis,state FROM matters WHERE id=?").get(id);
  }

  begin(grant: Grant, matter: Matter, digest: string) {
    return this.db.tx(() => {
      this.journal.assert(grant, "S2");
      const row = this.current(matter.id);
      // A historical grant can unlock a title or draft without changing the active evidence digest.
      if (row?.basis === digest && row.state === "current" && !this.readyToRestore(matter)) {
        const current = requireItem(this.get(matter.id));
        const evidence = matter.facts.map(f => f.view);
        if (hash(current.evidence) !== hash(evidence)) {
          // A new location for the exact same original changes navigation, never its weight or wording.
          this.db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify({ ...current, evidence }), matter.id);
          this.dependencies(matter);
        }
        // Upgrade a previously stranded edit from the same verified S4 cache, without replaying unrelated work.
        if (!missingPreview(current, digest)) return null;
      }
      if (row && row.state !== "restricted") this.db.run(
        "UPDATE matters SET state='pending',basis=CASE WHEN state='current' THEN basis ELSE '' END WHERE id=?", matter.id);
      return Number(row?.revision ?? 0);
    });
  }

  private dependencies(matter: Matter) {
    this.db.run("DELETE FROM dependencies WHERE matter=?", matter.id);
    for (const origin of unique(matter.facts.flatMap(f => f.alternatives))) {
      this.db.run("INSERT INTO dependencies VALUES(?,?)", matter.id, origin);
    }
  }

  guard(ctx: Context, revision: number) {
    guardMemory(this.journal,ctx.matter,this.memoryTime ?? ctx.at,ctx.memory);
    const id = ctx.matter.id;
    check(Number(this.current(id)?.revision ?? 0) === revision, "用户已编辑，旧的计算结果已失效");
    for (const f of ctx.matter.facts) {
      const o = this.db.get<StoredOriginal>("SELECT data FROM originals WHERE active=1 AND id=?", f.original.id);
      check(o && o.version === f.view.version && o.source === f.view.source &&
        o.text.slice(f.view.start, f.view.end) === f.view.quote && o.domain === f.original.domain &&
        this.db.auth.bindings.some(b => b.source === o.source && b.account === o.account), "提交时引用失效");
    }
  }

  publish(grant: Grant, ctx: Context, revision: number, digest: string, summary: Analysis,
    judgment: Judgment, previews: CoreProposal[], incomplete: boolean) {
    const { matter: m } = ctx;
    this.journal.publish(grant,m.id,!!this.readyToRestore(m),() => {
      this.journal.assert(grant, "S4");
      this.guard(ctx, revision);
      if (!incomplete) this.db.run("DELETE FROM work WHERE stage='retry' AND subject=?", m.id);
      const prior = this.verifiedPrior(m);
      const previous = revisions(this.db, m.id);
      const allowed = authorityMap(this.db.auth.bindings);
      const readable = readableRevision(this.db);
      const old = previous.at(-1);
      const editable = prior && old && readable(old) ? old : undefined;
      const evidence = m.facts.map(f => f.view);
      // Recovery can mark a proposal stale in place. Keep this publication's verified output separate.
      const proposals = previews.map(p => ({ ...p }));
      const baseline = this.current(m.id);
      for (const p of prior?.proposals.filter(p => editable && p.edited) ?? []) {
        const found = proposals.findIndex(next => samePreview(next, p));
        if (found === -1) {
          // A failed judgment is not a verified reply. Preserve the hand edit until the retry decides.
          if (incomplete && !judgment.conclusion) proposals.push(holdForRetry(p));
          continue;
        }
        const fresh = proposals[found];
        const same = baseline?.basis === digest && baseline.state !== "restricted" && !incomplete &&
          hash([...fresh.refs].sort()) === hash([...p.refs].sort()) && p.state === "preview" && fresh.state === "preview";
        proposals[found] = { ...fresh, body: p.body, edited: true, state: same ? "preview" : "changed" };
      }
      if (ctx.memory?.risk) for (const p of proposals) p.risk ||= ctx.memory.risk;
      const doc: CoreDocument = {
        ...(ctx.memory?.risk ? { risk: ctx.memory.risk } : {}),
        id: m.id, title: [m.group, m.period, m.topic].filter(Boolean).join(" · "), body: "",
        topic: m.topic, group: m.group, period: m.period, domain: m.facts[0].original.domain,
        revision: revision + 1, status: "current", author: "model", createdAt: iso(this.journal.now()),
        note: revision ? "依据或判断已更新" : "首次归纳", evidence, links: summary.links,
        ...(!incomplete && judgment.insights?.length ? { insights: judgment.insights } : {}),
        conclusion: judgment.conclusion, unknowns: summary.unknowns, reasons: judgment.reasons,
        decisions: ctx.decisions, proposals,
        pendingStage: incomplete ? (judgment.conclusion ? "S4" : "S3") : undefined,
      };
      const recovered = recoverHistory(this.journal,doc,previous.filter(readable));
      retainPreview(doc, digest, previews, this.db.auth.selection.rules);
      const restored = recovered.at(-1);
      const head = editable && editable.title !== doc.title ? editable : restored ?? editable;
      const versions = [...previous, ...recovered];
      // A cleared source may remove the last revision while unrelated history keeps this matter alive.
      // Its previous version number must never be reused by a fresh publication or ticket.
      doc.revision = Math.max(revision, versions.at(-1)?.revision ?? 0) + 1;
      if (head) doc.title = head.title;
      const carried = new Map<string, Section>();
      for (const previous of [editable, restored]) {
        for (const s of previous?.sections.filter(s => s.human) ?? []) {
          // Both histories may have rewritten the same generated paragraph before they met.
          if (carried.get(s.id)?.text === s.text) continue;
          let id = s.id;
          while (carried.has(id)) id = key(m.id, "restored", id);
          carried.set(id, { ...s, id });
        }
      }
      const reserved = new Set(carried.keys());
      const sections: Section[] = [];
      const systemSection = (slot: string, text: string, refs: string[]) => {
        if (!text) return;
        let id = key(m.id, slot);
        while (reserved.has(id)) id = key(m.id, "current", id);
        reserved.add(id);
        sections.push({ id, text, refs, human: false });
      };
      systemSection("summary", "## 当前情况\n" + summary.summary, summary.support);
      if (summary.calculations.length) systemSection("math", "## 核算\n" + summary.calculations.join("\n"), evidence.map(e => e.id));
      if (ctx.decisions.length) systemSection("decisions", "## 本人决定\n" + ctx.decisions.join("\n"), []);
      if (summary.unknowns.length) systemSection("open", "## 仍需留意\n" + summary.unknowns.join("\n"), summary.support);
      if (carried.size) systemSection("notes", "## 本人原文", []);
      sections.push(...carried.values());
      doc.body = joinSections(sections);
      const sources = unique([...m.facts.map(f => f.original.source),
        ...[restored, editable].flatMap(v => v && (v.sections.some(s => s.human) || doc.proposals.some(p => p.edited) ||
          v.title !== [m.group,m.period,m.topic].filter(Boolean).join(" · ")) ? v.sources : [])]);
      // Revalidating an unchanged projection must not grow history, even after a partial read or retry.
      if (prior && !recovered.length && doc.pendingStage === prior.pendingStage &&
          hash({ ...doc, revision: 0, createdAt: "", note: "" }) === hash({ ...prior, revision: 0, createdAt: "", note: "" })) {
        this.db.run("UPDATE matters SET state='current',basis=? WHERE id=?", incomplete ? "" : digest, m.id);
        this.dependencies(m);
        return prior;
      }
      const authorities = sources.map(s => requireItem(allowed.get(s), "来源未获授权"));
      const data: StoredRevision = { ...plain({ ...doc, sources, authorities, sections }), sections, sources, authorities };
      this.db.run(`INSERT INTO matters VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,
        state=excluded.state,basis=excluded.basis,data=excluded.data`, m.id, doc.revision, "current", incomplete ? "" : digest, JSON.stringify(doc));
      this.dependencies(m);
      for (const v of recovered) addRevision(this.db, v);
      addRevision(this.db, data);
      return doc;
    });
  }

  retireAbsent(grant: Grant, active: Set<string>, affected?: Set<string>) {
    this.db.tx(() => {
      this.journal.assert(grant, "S2");
      for (const r of this.db.sql.prepare("SELECT subject FROM work WHERE stage='retry'").all()) {
        if ((!affected || affected.has(String(r.subject))) && !active.has(String(r.subject))) this.db.run("DELETE FROM work WHERE stage='retry' AND subject=?", r.subject);
      }
      for (const r of this.db.sql.prepare("SELECT id FROM matters WHERE state='pending'").all()) {
        if ((!affected || affected.has(String(r.id))) && !active.has(String(r.id))) this.db.run("UPDATE matters SET state='history' WHERE id=?", r.id);
      }
    });
  }

  change(kind: "edit" | "decide" | "preview", raw: CoreEdit | CoreDecision | CorePreviewEdit) {
    const input = kind === "edit" ? editSchema.parse(raw) : kind === "decide" ? decideSchema.parse(raw) : previewChangeSchema.parse(raw);
    const digest = hash(kind, input);
    return this.db.tx(() => {
      const doc = requireItem(this.get(input.id), "事项已撤回或授权变更");
      const existing = this.db.sql.prepare("SELECT * FROM requests WHERE id=?").get(input.requestId);
      if (existing) {
        check(existing.hash === digest, "请求编号已被其他内容使用");
        return requireItem(this.history(input.id).find(v => v.revision === existing.revision));
      }
      const all = revisions(this.db, doc.id);
      const head = requireItem(all.at(-1));
      const readable = readableRevision(this.db);
      const base = requireItem(all.find(v => v.revision === input.revision && readable(v)),
        "编辑基线不存在或已撤回");
      check(readable(head), "授权已撤回");
      if ("title" in input && input.resolutionBase !== undefined) {
        // A choice applies only to the exact head reviewed. Never carry earlier restricted
        // text into a later revision whose readers need fewer source permissions.
        check(head.revision === input.revision && doc.revision === head.revision,
          "库中版本再次更新，请重新核对。输入已保留");
        const original = all.find(v => v.revision === input.resolutionBase && readable(v));
        check(original && original.revision < head.revision, "编辑基线不存在或已撤回");
        check(original.authorities.every(id => head.authorities.includes(id)),
          "事项来源范围已变化，无法合并旧版本。输入已保留");
      }
      const v: StoredRevision = { ...head, decision: undefined, editedPreview: undefined, author: "human", note: "本人编辑", createdAt: iso(this.journal.now()) };
      let changed = true;
      let state = String(this.current(doc.id)!.state);
      const readAt="choice" in input || "title" in input ? readingForEdit(this.journal,doc,state) : undefined;
      if ("title" in input) {
        const merged = merge(base, head, input);
        v.title = merged.title;
        v.sections = merged.sections;
        v.body = joinSections(merged.sections);
        changed = v.title !== head.title || v.body !== head.body;
        if (changed) {
          const touched = new Set(merged.modified.flatMap(s => s.refs));
          if (touched.size || v.body !== head.body && doc.proposals.some(p => p.edited)) {
            if (state === "current") state = "pending";
            doc.proposals = doc.proposals.filter(p => p.edited).map(holdForRetry);
          }
          if (v.body !== head.body) this.db.run("UPDATE matters SET basis='' WHERE id=?", doc.id);
        }
      } else {
        check(head.revision === input.revision && state === "current" && windowState(doc,this.journal.now()) === "current",
          "依据或版本已更新，请重新核对");
        const proposal = requireItem(doc.proposals.find(p => p.id === input.proposal));
        if ("reprepare" in input) {
          const body = checkedReplacement(this.journal, doc, proposal, String(this.current(doc.id)!.basis));
          check(body, "新预览或依据已变化，请更新脉络后核对");
          activatePreview(proposal, body);
          v.note = "本人选择了按当前依据重新准备的预览";
        } else if ("choice" in input) {
          check(proposal.state !== "changed", "预览已失效，不能沿用");
          check(proposal.kind === "decision", "只能采纳当前决策选项");
          const chosen = requireItem(proposal.options[input.choice], "该选项不存在");
          v.author = "decision";
          v.note = "本人拍板";
          v.decision = { proposal: proposal.id, basis: proposal.refs, text: chosen.text,
            request: proposal.request, owner: this.db.auth.selection.name };
          doc.decisions.push(chosen.text);
          v.sections.push({ id: key(doc.id, "decision", input.requestId), human: false, text: "本人决定 · " + chosen.text, refs: proposal.refs });
          v.body = joinSections(v.sections);
          state = "pending";
          doc.proposals = doc.proposals.filter(p => p.id !== proposal.id);
        } else {
          check(proposal.state !== "changed", "预览已失效，不能沿用");
          check(proposal.state === "preview" && proposal.kind !== "patch", "此内容仅供对比");
          v.note = "本人修改了待审内容";
          changed = proposal.body !== input.body;
          const before = proposal.body;
          proposal.body = input.body;
          proposal.edited = true;
          v.editedPreview = { id: proposal.id, title: proposal.title, target: proposal.target, body: input.body, before };
        }
      }
      if (changed) {
        v.revision++;
        Object.assign(doc, plain(v), { status: state });
        delete doc.editedPreview;
        addRevision(this.db, v);
        if (state==="pending") offerAfterEdit(this.journal,doc,readAt);
        this.db.run("UPDATE matters SET revision=?,state=?,data=? WHERE id=?", v.revision, state, JSON.stringify(doc), doc.id);
      }
      this.db.run("INSERT INTO requests VALUES(?,?,?,?)", input.requestId, digest, doc.id, v.revision);
      return plain(changed ? v : head);
    });
  }
}
