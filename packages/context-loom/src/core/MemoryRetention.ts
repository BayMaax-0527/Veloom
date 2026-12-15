import { methodSlot, publishedMethod } from "./MemoryMethods.js";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, date, iso, key, type Grant, type StoredOriginal } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { clearLookbacks } from "./Lookback.js";
import { memoryEngine } from "./ModelScope.js";
import { disclosure } from "./Disclosure.js";
import {
  compareLatest,
  day,
  entries,
  fadedPrefix,
  forgetEntry,
  headFor,
  human,
  MAX_AUTOMATIC,
  MAX_BYTES,
  normalize,
  ownerKey,
  protectedIds,
  scopeOf,
  storage,
  writeEntry,
  sameScope,
  precedes,
  type Entry,
  type Scene,
  type Scope,
} from "./MemoryStore.js";
import { uncertain } from "./FactStatus.js";
import type { Journal } from "./Journal.js";
import { confirmedRole, established, expires, withdraws } from "./MemoryRecall.js";

const protectedTag =
  /合同|协议|金额|费用|营收|支出|审计|关键|负责|保密|隐私|审批|任命|生效|签署|损益|承诺|目标|里程碑|变更|决定|结算|验收|风险|合规|复盘|预算|披露|付款|投入/;
const promising = /想法|或许|考虑|设想|讨论|提议|提案|建议|打算|如果|可能|构思|想尝试|猜测|我猜|初步|试想/;
const stopped = /取消|撤回|暂缓|搁置|终止|停止|撤销|放弃|否决/;
const conducting = /推进|继续|落实|启动|实施|进展|试点|完成|采纳|通过|批准|召开|开工|已安排|确认/;
const limits = {
  notices: 128,
  retiredPerRun: 120,
  autoPerMatter: 4,
  excerpt: 180,
};

function onlyLine(s: string) {
  return s.replace(/\s+/g, " ").trim();
}

function verified(db: CoreDatabase, evidence: EvidenceView, domain: string, grant: Grant) {
  const o = db.get<StoredOriginal>(
    "SELECT data FROM originals WHERE id=? AND source=? AND active=1 AND seen=?",
    evidence.origin,
    evidence.source,
    grant.generation
  );
  if (
    !o ||
    o.id !== evidence.origin ||
    o.domain !== domain ||
    o.version !== evidence.version ||
    o.when !== evidence.when ||
    date(o.when) > date(grant.asOf) ||
    date(o.collected) > date(grant.asOf) ||
    evidence.start < 0 ||
    evidence.end <= evidence.start ||
    o.text.slice(evidence.start, evidence.end) !== evidence.quote ||
    !evidence.quote.includes(evidence.subject) ||
    !evidence.quote.includes(evidence.value)
  )
    return;
  return o;
}

type Candidate = {
  slot: string;
  kind: "idea" | "collaborator" | "case";
  text: string;
  evidence: EvidenceView;
};

/** A report of sending, an adopted idea or a meeting summary is not a case. Require a real
 * outcome, a reason in the same quotation and a separately verified earlier decision. */
function outcome(
  db: CoreDatabase,
  doc: CoreDocument,
  grant: Grant,
  e: EvidenceView,
  original: StoredOriginal
) {
  const text = onlyLine(e.quote);
  if (
    !["workspace", "mail", "cli", "mcp"].includes(original.category) ||
    (original.category === "mail" && !original.mail?.direct) ||
    text.length > limits.excerpt ||
    uncertain.test(text) ||
    /是否|能否|预计|计划|目标是|如果|仍待|尚待|拟|争取|可能|将要/.test(text)
  )
    return;
  if (
    !/(因|由于|通过(?:采用|调整|落实|实施|补齐)|采用|改用|导致|使得|从而|得益于|归因|原因|避免|减少|获益|损失|后，|后已)/.test(
      text
    ) ||
    !/(验收|审核|审查|复核|抽检|评审|审计)(?:结果)?(?:已|未|不|没有)?(?:通过|合格|达标|驳回|退回|失败)|中标|落标|被退回|已获批|已回款|按期交付|延期交付|验收被拒/.test(
      text
    )
  )
    return;
  const basis = doc.evidence.some((other) => {
    if (
      other.type !== "decision" ||
      date(other.when) > date(e.when) ||
      uncertain.test(other.quote) ||
      !/正式批准|核准|通过审批|确认采用|决定|签发/.test(other.quote)
    )
      return false;
    const decisive = verified(db, other, doc.domain, grant);
    return (
      decisive &&
      decisive.origin !== original.origin &&
      other.origin !== e.origin &&
      ["workspace", "mail", "cli", "mcp"].includes(decisive.category) &&
      [other.subject, other.value, other.attribute].some(
        (term) =>
          term.length >= 3 &&
          ![doc.topic, doc.group, doc.period].includes(term) &&
          text.includes(term) &&
          other.quote.includes(term)
      )
    );
  });
  return basis ? text : undefined;
}

function candidates(db: CoreDatabase, doc: CoreDocument, grant: Grant) {
  const hits: Candidate[] = [];
  for (const evidence of doc.evidence) {
    if (!["idea", "appointment", "result", "fact"].includes(evidence.type)) continue;
    const learned = ["fact", "result"].includes(evidence.type) && publishedMethod(db, evidence.id);
    if (evidence.type === "fact" && !learned) continue;
    const old = verified(db, evidence, doc.domain, grant);
    if (!old) continue;
    const object = key(old.source, old.object);
    if (learned) {
      hits.push({ kind: "case", text: learned, evidence, slot: methodSlot(doc.id) });
    } else if (evidence.type === "idea") {
      const text = onlyLine(evidence.quote);
      if (
        !text ||
        text.length > limits.excerpt ||
        !promising.test(text) ||
        stopped.test(text) ||
        /、[^。]{1,20}、|通讯录|参会人员|签到|群成员|花名册/.test(text)
      )
        continue;
      // No phrase, model description, last modified timestamp or revision number is part of this slot.
      // Updating an existing file cannot keep a tentative idea alive by rewording the paragraph.
      hits.push({ kind: "idea", text, evidence, slot: key("idea", object) });
    } else if (evidence.type === "result") {
      const text = outcome(db, doc, grant, evidence, old);
      if (text) hits.push({ kind: "case", text, evidence, slot: key("case", doc.id) });
    } else {
      const collaborator = confirmedRole(evidence, old, grant.asOf);
      if (collaborator) hits.push({ kind: "collaborator", ...collaborator, evidence });
    }
  }
  return hits.sort(
    (a, b) => date(b.evidence.when) - date(a.evidence.when) || a.evidence.id.localeCompare(b.evidence.id)
  );
}

// A rewrite can move the same document to another period and thus change its matter ID.
// Keep only bounded, non-readable fingerprints within the same authorized scene.
function replayKeys(scene: Scope, id: string, slot?: string, content?: string) {
  const keys = [id];
  if (scene.shared) {
    const scope = [scene.scene, scene.audience, scene.authorities];
    if (slot) keys.push(key("idea-source", scope, slot));
    if (content) keys.push(key("idea-quote", scope, content));
  }
  return keys.map((v) => fadedPrefix + v);
}

function firstIdea(
  db: CoreDatabase,
  all: Map<string, Entry>,
  scene: Scene,
  slot: string,
  content: string,
  when: number
) {
  const copies = [...all.values()]
    .filter(
      (v) =>
        v.kind === "idea" &&
        (v.matter === scene.matter || (v.shared && scene.shared)) &&
        (v.slot === slot || v.content === content) &&
        sameScope(v, scene) &&
        v.authorities.length === scene.authorities.length
    )
    .sort((a, b) => date(a.createdAt) - date(b.createdAt));
  const prior = copies[0] && date(copies[0].createdAt) <= when ? copies[0] : undefined;
  // A first scan may encounter the copy first. Backdate only its age, preserving any
  // later, independently verified support and keeping each matter's proof separate.
  const first = prior?.createdAt ?? iso(when);
  for (const copy of copies) {
    if (date(copy.createdAt) <= date(first)) continue;
    if (copy.supportedAt === copy.createdAt) copy.supportedAt = first;
    copy.createdAt = first;
    writeEntry(db, copy);
  }
  return prior;
}

function remember(
  db: CoreDatabase,
  all: Map<string, Entry>,
  doc: CoreDocument,
  scene: Scene,
  record: Candidate
) {
  const e = record.evidence;
  // The originating source and its object are already in an idea's slot. Adding a corroborating
  // source must extend the permission fence, without creating another idea or resetting its clock.
  const id =
    record.kind === "idea"
      ? key(record.kind, scene.scene, scene.matter, record.slot)
      : key(
          record.kind,
          scene.scene,
          scene.authorities,
          scene.audience,
          scene.shared ? "" : scene.matter,
          record.slot
        );
  const old = all.get(id);
  const content = key(normalize(record.text));
  const event = date(e.when);
  if (
    !old &&
    record.kind === "idea" &&
    replayKeys(scene, id, record.slot, content).some((k) =>
      db.sql.prepare("SELECT 1 FROM meta WHERE id=?").get(k)
    )
  )
    return;
  if (old) {
    if (!old.authorities.every((a) => scene.authorities.includes(a))) return;
    if (old.retiredAt && (record.kind === "idea" || event <= date(old.retiredAt))) return;
    if (old.proof === e.id || (!old.retiredAt && old.content === content) || date(old.createdAt) > event)
      return;
    if (record.kind === "collaborator" && date(old.supportedAt) === event && old.text !== record.text) {
      // A tie is not a basis for picking the incumbent.
      forgetEntry(db, old);
      all.delete(id);
      return;
    }
  }
  const previous =
    record.kind === "idea" ? (old ?? firstIdea(db, all, scene, record.slot, content, event)) : undefined;
  if (
    record.kind === "idea" &&
    [...all.values()].some(
      (other) =>
        other.kind === "idea" &&
        other.content === content &&
        other.scene === scene.scene &&
        other.matter === scene.matter
    )
  )
    return;
  if (previous?.retiredAt) return;
  const sensitive = !!disclosure(record.text + "\n" + e.title, db.auth.selection.rules);
  const item: Entry = {
    ...scopeOf(scene),
    id,
    kind: record.kind,
    text: record.text,
    slot: record.slot,
    engine: memoryEngine(db.auth, scene.authorities),
    createdAt: previous?.createdAt ?? iso(event),
    supportedAt: previous?.supportedAt ?? iso(event),
    proof: e.id,
    content,
    sequence: doc.revision,
    sensitive,
    supporters: previous?.supporters,
  };
  writeEntry(db, item);
  all.set(id, item);
}

function considerSupport(
  db: CoreDatabase,
  entries: Map<string, Entry>,
  current: Entry[],
  scene: Scene,
  doc: CoreDocument,
  grant: Grant
) {
  if (!current.length) return;
  const all = [...entries.values()];
  for (const e of doc.evidence) {
    if (
      !["result", "decision", "change", "fact"].includes(e.type) ||
      uncertain.test(e.quote) ||
      !conducting.test(e.quote) ||
      stopped.test(e.quote)
    )
      continue;
    const newer = verified(db, e, doc.domain, grant);
    if (!newer) continue;
    const location = key(newer.source, newer.object);
    const slot = key("idea", location);
    for (const idea of current) {
      if (date(e.when) <= date(idea.supportedAt) || date(e.when) >= expires(idea, all, date(e.when)))
        continue;
      if (idea.slot === slot || idea.supporters?.includes(location) || (idea.supporters?.length ?? 0) >= 8)
        continue;
      // Copying an idea to a second file cannot turn the original into a corroborating source.
      if (
        all.some(
          (v) =>
            v.kind === "idea" &&
            v.slot === slot &&
            v.content === idea.content &&
            v.createdAt === idea.createdAt &&
            sameScope(v, scene)
        )
      )
        continue;
      // Require a second object with a nontrivial shared phrase other than the group, period or topic.
      const shared = [e.subject, e.value, e.attribute].find(
        (v) =>
          v.trim().length >= 3 &&
          ![doc.topic, doc.period, doc.group].includes(v) &&
          e.quote.includes(v) &&
          idea.text.includes(v)
      );
      if (!shared) continue;
      // If a second source contributes to retention, its own revocation must invalidate the memory too.
      idea.authorities = scene.authorities;
      idea.audience = scene.audience;
      idea.supportedAt = iso(date(e.when));
      idea.supporters = [...(idea.supporters ?? []), location];
      writeEntry(db, idea);
    }
  }
}

function applyWithdrawals(
  db: CoreDatabase,
  all: Map<string, Entry>,
  doc: CoreDocument,
  scene: Scene,
  grant: Grant
) {
  for (const item of all.values()) {
    if (
      human(item) ||
      item.retiredAt ||
      !sameScope(item, scene) ||
      (item.matter !== scene.matter && !precedes(item, scene))
    )
      continue;
    const contrary = doc.evidence.find((e) => {
      const corrected =
        item.kind === "case" &&
        doc.links.some(
          (link) => link.left === item.proof && link.right === e.id && link.relation === "correction"
        );
      if (!corrected && !withdraws(item, e)) return false;
      const original = verified(db, e, doc.domain, grant);
      return original && (item.kind !== "collaborator" || established(e, original));
    });
    if (!contrary) continue;
    // Inactive immediately, with a short trace for audit. A goal cannot resurrect a cancelled idea.
    item.retiredAt = iso(date(contrary.when));
    writeEntry(db, item);
  }
}

function collect(db: CoreDatabase, all: Map<string, Entry>, grant: Grant) {
  const rows = db.sql
    .prepare(
      "SELECT id FROM matters WHERE state='current' AND " +
        "json_extract(data,'$.pendingStage') IS NULL ORDER BY rowid"
    )
    .all();
  for (const { id } of rows) {
    const head = headFor(db, String(id));
    if (!head || head.scene.newest > date(grant.asOf)) continue;
    const { doc, scene } = head;
    const seen = new Set<string>();
    const hits = candidates(db, doc, grant);
    for (const candidate of hits) {
      if (seen.size >= limits.autoPerMatter) break;
      if (seen.has(candidate.slot)) continue;
      seen.add(candidate.slot);
      const conflict =
        candidate.kind === "collaborator" &&
        hits.some(
          (other) =>
            other.slot === candidate.slot &&
            date(other.evidence.when) === date(candidate.evidence.when) &&
            other.text !== candidate.text
        );
      if (conflict) continue;
      remember(db, all, doc, scene, candidate);
    }
    applyWithdrawals(db, all, doc, scene, grant);
    const ideas = [...all.values()].filter(
      (v) =>
        v.kind === "idea" &&
        !v.retiredAt &&
        v.scene === scene.scene &&
        v.matter === scene.matter &&
        v.authorities.every((a) => scene.authorities.includes(a))
    );
    considerSupport(db, all, ideas, scene, doc, grant);
  }
}

/** A withdrawn identity destroys the indexing path. Re-selecting an account cannot re-enable a stale preference. */
export function pruneMemory(db: CoreDatabase) {
  const auth = db.auth;
  const allowed = new Set(authorityMap(auth.bindings).values());
  const owner = ownerKey(auth);
  for (const item of entries(db)) {
    if (
      item.owner !== owner ||
      !item.authorities.every((a) => allowed.has(a)) ||
      (!human(item) && item.engine !== memoryEngine(auth, item.authorities))
    )
      forgetEntry(db, item);
  }
  db.run("DELETE FROM meta WHERE id='memory:v1:barrier'");
}

function compact(db: CoreDatabase, kept: Map<string, Entry>, now: number) {
  db.run("DELETE FROM meta WHERE id GLOB ? AND CAST(value AS INTEGER)<=?", fadedPrefix + "*", now);
  const all = [...kept.values()];
  for (const item of all) {
    if (expires(item, all, now) > now) continue;
    if (item.kind === "idea") {
      for (const k of replayKeys(item, item.id, item.slot, item.content)) db.set(k, now + 180 * day);
      db.set(fadedPrefix + key(item.matter), now + 180 * day);
    }
    forgetEntry(db, item);
    kept.delete(item.id);
  }
  db.run(
    "DELETE FROM meta WHERE id IN (SELECT id FROM meta WHERE id GLOB ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
    fadedPrefix + "*",
    limits.notices
  );
  const generated = [...kept.values()].filter((v) => !human(v)).sort(compareLatest);
  for (let count = generated.length; count > 0; count--) {
    if (count <= MAX_AUTOMATIC && storage(db).bytes <= MAX_BYTES) break;
    const item = generated[count - 1];
    forgetEntry(db, item);
    kept.delete(item.id);
  }
}

function lowValue(doc: CoreDocument, age: number) {
  if (doc.proposals.length || doc.decisions.length || !doc.evidence.length || doc.pendingStage) return false;
  if (doc.evidence.every((e) => e.type === "idea")) return age >= 90 * day;
  if (
    age < 180 * day ||
    doc.unknowns.length ||
    doc.links.some((e) => e.relation !== "detail" && e.relation !== "support")
  )
    return false;
  return doc.evidence.every(
    (e) =>
      e.type === "fact" &&
      e.quote.length <= 300 &&
      !protectedTag.test(e.quote) &&
      !/\d+(?:\.\d+)?\s*(?:%|％|万|元|亿|人|份|台|吨|件)/.test(e.quote)
  );
}

/** Only expired, entirely machine-generated records without any human action may be retired.
 * Keep version rowids stable. Never compact a restricted, restored, in-flight or delivered matter. */
function retire(db: CoreDatabase, memory: Entry[], now: number) {
  const retained = protectedIds(db);
  for (const m of memory) retained.add(m.matter);
  const rows = db.sql.prepare(
    "SELECT id,data FROM matters m WHERE state='history' " +
      "AND NOT EXISTS(SELECT 1 FROM requests WHERE matter=m.id) " +
      "AND NOT EXISTS(SELECT 1 FROM revisions v WHERE v.matter=m.id AND (" +
      "json_extract(v.data,'$.author')!='model' OR json_extract(v.data,'$.fromSnapshot')=1 OR " +
      "EXISTS(SELECT 1 FROM json_each(v.data,'$.sections') s WHERE json_extract(s.value,'$.human')=1))) " +
      "AND NOT EXISTS(SELECT 1 FROM meta, json_each(meta.value,'$.entries') s WHERE meta.id='sealed' AND json_extract(s.value,'$.id')=m.id) " +
      "ORDER BY rowid"
  );
  const retired: string[] = [];
  for (const row of rows.iterate()) {
    if (retired.length >= limits.retiredPerRun) break;
    if (retained.has(String(row.id))) continue;
    const doc: CoreDocument = JSON.parse(String(row.data));
    const faded = db.sql.prepare("SELECT 1 FROM meta WHERE id=?").get(fadedPrefix + key(doc.id));
    const age = Math.max(faded ? 90 * day : 0, now - Math.max(...doc.evidence.map((e) => date(e.when))));
    if (!doc.evidence.length || !lowValue(doc, age)) continue;
    if (!headFor(db, String(row.id))) continue;
    retired.push(String(row.id));
  }
  for (const id of retired) {
    db.run("DELETE FROM dependencies WHERE matter=?", id);
    db.run("DELETE FROM work WHERE subject=? AND stage IN ('S2','S3','retry')", id);
    db.run("DELETE FROM revisions WHERE matter=?", id);
    db.run("DELETE FROM matters WHERE id=? AND state='history'", id);
  }
}

/** Invoked from Journal.finish in the SAME transaction, only after reviewed publications.
 * Reads, prompts, views, failed attempts and replay cannot increase the strength of a memory. */
export function maintainMemory(journal: Journal, grant: Grant) {
  journal.assert(grant, "S4");
  const { db } = journal;
  check(db.sql.isTransaction, "记忆维护须与本轮结果在同一事务中提交");
  const now = date(grant.asOf);
  pruneMemory(db);
  const all = new Map(entries(db).map((v) => [v.id, v]));
  collect(db, all, grant);
  compact(db, all, now);
  retire(db, [...all.values()], now);
  journal.assert(grant, "S4");
}

export function clearMemory(db: CoreDatabase) {
  clearLookbacks(db);
  const indexed = entries(db).filter((item) => item.kind !== "adopted" && item.kind !== "sent");
  for (const { id } of db.sql.prepare("SELECT id FROM matters WHERE state='current'").all()) {
    const target = headFor(db, String(id));
    if (
      !target ||
      !indexed.some(
        (item) => sameScope(item, target.scene) && (item.matter === id || precedes(item, target.scene))
      )
    )
      continue;
    db.run("UPDATE matters SET state='pending',basis='' WHERE id=?", id);
  }
  db.run("DELETE FROM meta WHERE id GLOB 'memory:v1:*'");
  db.run("DELETE FROM work WHERE stage IN ('S2','S3','S4')");
}
