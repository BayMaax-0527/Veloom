import type {
  CoreDocument,
  DocumentReference,
  EvidenceView,
  LibraryDocument,
  TrackedMatter,
} from "../../../shared/src/LoomCoreTypes.js";
import { date, key, unique } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { projectLibraryReviews } from "./LibraryReview.js";
import { sensitiveDocuments } from "../../../shared/src/LibraryAccess.js";
import { uncertain } from "./FactStatus.js";
import { normal } from "./LibraryClaims.js";
import {
  asReference,
  projectDocument,
  readableHeads,
  type Manifest,
  type Paragraph,
} from "./LibraryStorage.js";

type TimelineItem = TrackedMatter["timeline"][number];
type Reading = { context: CoreDocument; refs: DocumentReference[] };
type Written = Pick<Manifest, "author" | "createdAt" | "revision">;

// A title change, a paragraph move and an unrelated edit all create manifests,
// but none of them changes when the owner wrote this particular paragraph.
function revisionTimes(journal: Journal) {
  const cache = new Map<string, Map<string, Written>>();
  return (doc: LibraryDocument, part: Paragraph) => {
    if (!part.human && part.revision === 1) return;
    let times = cache.get(doc.id);
    if (!times) {
      times = new Map();
      cache.set(doc.id, times);
      const versions = journal.db.items<Manifest>(
        "SELECT data FROM library_versions WHERE document=? AND revision<=? ORDER BY revision",
        doc.id,
        doc.revision
      );
      const current = new Map(doc.paragraphs.map((p) => [p.id, p]));
      let previous = 0;
      for (const { revision, createdAt, author, parts } of versions) {
        for (const pointer of parts) {
          const p = current.get(pointer.id);
          if (!p || pointer.digest !== p.digest || pointer.revision !== p.revision || times.has(p.id))
            continue;
          // Retention can leave a gap. An exact first appearance is known only
          // for a new anchor or with the immediately preceding manifest present.
          times.set(p.id, {
            revision,
            author,
            createdAt: revision === p.revision || previous === revision - 1 ? createdAt : "",
          });
        }
        previous = revision;
      }
    }
    return times.get(part.id);
  };
}

// Documents.list issues a recheck handle only for a local edit of a verified
// reading. Rebind its visible history, never its old conclusions or proposals.
function reading(
  d: CoreDocument,
  byId: Map<string, LibraryDocument>,
  paused: ReadonlySet<string>,
  scope: number
): Reading | undefined {
  if (d.status === "restricted" || !d.documentRefs?.length) return;
  const editing =
    d.status === "pending" &&
    d.recheck?.id === d.id &&
    d.recheck.revision === d.revision &&
    d.recheck.scope === scope;
  if (d.status === "pending" && !editing) return;
  const refs: DocumentReference[] = [];
  const removed: DocumentReference[] = [];
  for (const ref of d.documentRefs) {
    const doc = byId.get(ref.id);
    if (
      !doc ||
      doc.domain !== d.domain ||
      doc.localReadingOnly ||
      doc.evidence.some((e) => paused.has(e.source)) ||
      (doc.status !== "current" && d.status !== "history")
    )
      return;
    const part = doc.paragraphs.find((p) => p.id === ref.anchor);
    if (!part && editing) {
      removed.push(ref);
      continue;
    }
    if (!part || !ref.refs.every((r) => part.refs.includes(r))) return;
    const exact = part.digest === ref.digest && part.revision === ref.revision;
    if (!exact && !(editing && part.revision > ref.revision && part.refs.length === ref.refs.length)) return;
    refs.push(exact ? ref : asReference(doc.id, part));
  }
  if (!refs.length) return;
  if (editing) {
    for (const id of unique(d.documentRefs.map((r) => r.id))) {
      const pinned = refs.filter((r) => r.id === id);
      const facts = new Set(pinned.flatMap((r) => r.refs));
      // Removing an appended correction can reveal the underlying paragraph.
      // Losing the sole record of a fact cannot be repaired by its neighbours.
      if (removed.some((r) => r.id === id && r.refs.some((f) => !facts.has(f)))) return;
      for (const part of byId.get(id)!.paragraphs) {
        if (
          !part.human ||
          !part.refs.length ||
          !part.refs.every((f) => facts.has(f)) ||
          pinned.some((r) => r.anchor === part.id) ||
          (part.topic && part.topic !== d.topic) ||
          (part.period && part.period !== d.period)
        )
          continue;
        refs.push(asReference(id, part));
      }
    }
  }
  return { context: d, refs };
}

// A delivery receipt says nothing about whether the work itself is done.
// Recognize a dated, explicit transition of this specific subject only.
function transition(topic: string, e: EvidenceView): TrackedMatter["status"] | undefined {
  if (e.type === "open") return "waiting";
  if (e.type === "request") return "active";
  if (
    !["result", "decision", "change", "correction", "fact"].includes(e.type) ||
    !topic.trim() ||
    /^(?:chat|capture|sent|calendar):/.test(e.source) ||
    (e.effective && !/^(即日|立即|即时)(生效)?$/.test(e.effective)) ||
    uncertain.test(e.quote) ||
    /拟|将于|预计|计划|希望|明年|明天|下月|下周|并未|不再|没有|是否|未经|示例|演练|据说|[?？“”「」]/.test(
      e.quote
    )
  )
    return;
  const subject = normal(topic).replace(/\s+/g, "");
  const matched = normal(e.quote)
    .replace(/\s+/g, "")
    .split(/[。!;,:]/)
    .filter((c) => c.includes(subject));
  if (matched.length !== 1) return;
  const clause = matched[0];
  const rest = clause
    .slice(clause.indexOf(subject) + subject.length)
    .replace(/^(?:项目|工作|事项|计划|任务)?(?:现已|已经|已|正式|决定|全部|全面|现予|确认)*/, "");
  if (
    /^(?:恢复推进|重新启动|重启|恢复执行|重新开启|重新办理|重新提交|退回重办|退回重交|被退回须重交)$/.test(
      rest
    )
  )
    return "active";
  if (/^(?:暂停|暂停推进|暂停执行|暂缓|暂缓执行|搁置|中止)$/.test(rest)) return "paused";
  if (/^(?:终止|取消|撤销|作废|停止实施|停止执行)$/.test(rest)) return "ended";
  if (/^(?:归档|结案归档|办结归档|完成归档)$/.test(rest)) return "archived";
  if (/^(?:办结|完成|结项|结案|全部落实|落实完毕|完成验收|验收通过)$/.test(rest)) return "done";
  if (/^(?:已提交|提交|重交|已补交|补交|审核通过|审批通过|待审核|等待审批|待验收)$/.test(rest))
    return "waiting";
}

function progress(
  topic: string,
  events: EvidenceView[],
  current: CoreDocument[],
  now: number
): TrackedMatter["status"] {
  const live = new Set(current.flatMap((d) => d.evidence.map((e) => e.id)));
  const pending = current.some((d) => d.proposals.some((p) => p.state !== "changed"));
  const stale = new Set(
    current.flatMap((d) =>
      d.links.flatMap((l) => (l.relation === "revision" || l.relation === "correction" ? [l.left] : []))
    )
  );
  const rows = events
    .flatMap((e) => {
      if (stale.has(e.id) || date(e.when) > now) return [];
      const status = transition(topic, e);
      return status ? [{ id: e.id, when: date(e.when), status }] : [];
    })
    .sort((a, b) => b.when - a.when);
  const latest = rows[0];
  if (latest && !rows.some((r) => r.when === latest.when && r.status !== latest.status)) {
    const terminal = ["done", "ended", "archived", "paused"].includes(latest.status);
    const contested = current.some((d) =>
      d.links.some((l) => l.relation === "conflict" && (l.left === latest.id || l.right === latest.id))
    );
    if (terminal && !contested && (!current.length || live.has(latest.id))) return latest.status;
    if (current.length && live.has(latest.id) && !terminal && !pending) return latest.status;
  }
  if (!current.length) return "dormant";
  return pending
    ? "active"
    : current.some((d) => d.evidence.some((e) => e.type === "open" && !stale.has(e.id)))
      ? "waiting"
      : "exploring";
}

function projection(journal: Journal, contexts: CoreDocument[], documents: LibraryDocument[]) {
  const byId = new Map(documents.map((d) => [d.id, d]));
  const auth = journal.db.auth;
  const paused = new Set(auth.selection.paused);
  const written = revisionTimes(journal);
  const series = new Map<string, Reading[]>();
  for (const d of contexts) {
    const row = reading(d, byId, paused, auth.revision);
    if (!row) continue;
    const id = key(d.domain, normal(d.group), normal(d.topic), d.group ? "" : d.id);
    const list = series.get(id) ?? [];
    list.push(row);
    series.set(id, list);
  }
  const timelines: TrackedMatter[] = [];
  for (const [id, items] of series) {
    const docs = items
      .map((i) => i.context)
      .sort((a, b) => date(a.createdAt) - date(b.createdAt) || a.id.localeCompare(b.id));
    const current = docs.filter((d) => d.status === "current");
    const latest = current.at(-1) ?? docs.at(-1)!;
    const periods = unique(docs.map((d) => d.period).filter(Boolean));
    const pins = new Map<string, DocumentReference>();
    for (const { refs } of items)
      for (const ref of refs) {
        const k = key(ref.id, ref.anchor);
        const previous = pins.get(k);
        pins.set(k, previous ? { ...ref, refs: unique([...previous.refs, ...ref.refs]).sort() } : ref);
      }
    // Several observations can contribute to the same paragraph, and several
    // readings may cite distinct subsets of it. Count each observation once.
    const basis = [...pins.values()].map((ref) => {
      const doc = byId.get(ref.id)!;
      const part = doc.paragraphs.find((p) => p.id === ref.anchor)!;
      const evidence = doc.evidence
        .filter((e) => ref.refs.includes(e.id))
        .sort((a, b) => date(b.when) - date(a.when));
      return { doc, part, ref, evidence };
    });
    const events = [...new Map(basis.flatMap((row) => row.evidence).map((e) => [e.id, e])).values()];
    const sources = unique(events.map((e) => e.origin));
    const open = events.some((e) => e.type === "open");
    const moves = events.filter((e) =>
      ["change", "correction", "appointment", "result"].includes(e.type)
    ).length;
    const reason = current.some((d) => d.insights?.length || d.links.some((l) => l.relation === "conflict"));
    if (
      !(
        (periods.length > 1 &&
          sources.length >= 2 &&
          (moves || open || events.some((e) => e.type === "request"))) ||
        (sources.length >= 2 && (reason || (open && events.some((e) => e.type === "request")) || moves >= 2))
      )
    )
      continue;
    const history = basis.map(({ doc, part, ref, evidence }) => {
      const saved = written(doc, part);
      const owner = part.human || (!!saved?.createdAt && saved.author === "human");
      const when = owner ? (saved?.createdAt ?? "") : (evidence[0]?.when ?? doc.createdAt);
      const kind = part.human ? "本人记录" : owner ? "本人恢复" : (evidence[0]?.type ?? "fact");
      const item: TimelineItem = { ref, text: part.text, when, kind };
      return {
        item,
        at: when ? date(when) : 0,
        owner,
        edition: saved?.revision ?? 0,
        position: doc.paragraphs.indexOf(part),
      };
    });
    history.sort(
      (a, b) =>
        a.at - b.at || Number(a.owner) - Number(b.owner) || a.edition - b.edition || a.position - b.position
    );
    const timeline = history.map((row) => row.item);
    const last = history.at(-1)!;
    const participants = unique(
      events.map((e) => e.subject).filter((s) => s && s.length <= 48 && !["你", "您", "我"].includes(s))
    );
    const documentRefs = timeline.map((t) => t.ref);
    const risk =
      docs.find((d) => d.risk)?.risk || documentRefs.map((r) => byId.get(r.id)?.risk).find(Boolean);
    const checked =
      !last.owner &&
      latest.status === "current" &&
      date(latest.createdAt) >= last.at &&
      latest.documentRefs?.some((r) => r.id === last.item.ref.id && r.anchor === last.item.ref.anchor);
    const rechecking = !current.length && docs.some((d) => d.status === "pending");
    const summary =
      rechecking && !last.owner
        ? "进展待重新核对。"
        : (checked && latest.conclusion.trim()) || last.item.text;
    const track: TrackedMatter = {
      id: "track:" + id,
      group: latest.group,
      topic: latest.topic,
      domain: latest.domain,
      title: [latest.group, latest.topic].filter(Boolean).join(" · "),
      revision: Math.max(...docs.map((d) => d.revision)),
      updatedAt: last.item.when,
      summary,
      status: rechecking ? "exploring" : progress(latest.topic, events, current, journal.now()),
      participants,
      contextIds: docs.map((d) => d.id),
      documentRefs,
      timeline,
      ...(risk ? { risk } : {}),
    };
    timelines.push(track);
    for (const docId of unique(documentRefs.map((r) => r.id))) byId.get(docId)!.matterIds.push(track.id);
  }
  return timelines.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}

export function libraryCatalog(journal: Journal, contexts: CoreDocument[]) {
  const { db } = journal;
  const permitted = new Set(readableHeads(db, undefined, true).map((h) => h.id));
  const library = readableHeads(db).map((h) => projectDocument(db, h));
  const masked = sensitiveDocuments(library);
  for (const doc of library) {
    if (!permitted.has(doc.id)) doc.localReadingOnly = true;
    if (!doc.risk && masked.has(doc.id)) doc.risk = "可能含敏感信息，请核对外发范围。";
  }
  projectLibraryReviews(journal, library);
  const matters = projection(journal, contexts, library);
  return { library, matters };
}
