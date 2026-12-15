import { optionalGap, type BriefAside, type BriefItem } from "../../../shared/src/LoomBrief.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { key, type StoredOriginal } from "./Contracts.js";
import { disclosure } from "./Disclosure.js";
import { exactDue } from "./DutyTiming.js";
import type { Journal } from "./Journal.js";
import { memoryView } from "./MemoryRecall.js";
import { windowState } from "./WindowAging.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

const day = 86_400_000;
export type AsideMark = { id: string; at: number };
type Candidate = { item: BriefItem; doc: CoreDocument };

// Optional local advice only. The course must be both authorized for details
// and cited in a current, processed personal memory. No raw-to-task shortcut.
function courseTopics(journal: Journal, documents: CoreDocument[], calendar: StoredOriginal[], now: number) {
  const { selection, bindings } = journal.db.auth;
  if (!calendar.length) return [];
  const coverage = journal.coverage();
  const details = new Map(
    bindings
      .filter(
        (b) =>
          b.category === "calendar" &&
          b.localOnly === false &&
          b.domain === "personal" &&
          selection.calendarIds?.includes(b.account) &&
          !selection.busyCalendarIds?.includes(b.account) &&
          !selection.paused?.includes(b.source) &&
          coverage.some(
            (c) =>
              c.source === b.source &&
              !c.paused &&
              c.status === "complete" &&
              !c.gaps.length &&
              !c.next &&
              c.blocks === c.processed
          )
      )
      .map((b) => [b.source, b.account])
  );
  if (!details.size) return [];
  const courses = new Map(
    calendar
      .filter(
        (o) =>
          o.domain === "personal" &&
          o.category === "calendar" &&
          details.get(o.source) === o.account &&
          o.title !== "忙碌" &&
          o.calendar &&
          !o.calendar.cancelled &&
          !o.calendar.tentative &&
          Date.parse(o.calendar.start) > now &&
          Date.parse(o.calendar.start) < now + 7 * day &&
          Date.parse(o.calendar.end) > Date.parse(o.calendar.start)
      )
      .map((o) => [o.id, o])
  );
  if (!courses.size) return [];
  const result: {
    topic: string;
    start: string;
    end: string;
    course: { id: string; matter: string; revision: number };
  }[] = [];
  for (const doc of documents) {
    if (
      doc.domain !== "personal" ||
      doc.status !== "current" ||
      doc.pendingStage ||
      doc.risk ||
      windowState(doc, now) !== "current"
    )
      continue;
    for (const e of doc.evidence) {
      const o = courses.get(e.origin);
      if (
        !o?.calendar ||
        o.source !== e.source ||
        o.version !== e.version ||
        !e.quote ||
        o.text.slice(e.start, e.end) !== e.quote ||
        !["appointment", "fact", "decision"].includes(e.type)
      )
        continue;
      const excerpt = e.quote;
      const owner = selection.name.trim();
      const registered =
        /(?:本人|我)(?:已报名|报名成功|已确认报名)/.test(excerpt) ||
        (!!owner && excerpt.includes(owner + "已报名")) ||
        (/^(?:已报名|报名成功|已确认报名)/.test(o.title) && excerpt.includes(o.title));
      if (
        !registered ||
        !/公开(?:培训|课程?|讲座)/.test(excerpt) ||
        /取消|退订|候补|报名中|尚未|代报|他人|如果|是否|[?？]|私人|仅限|勿转发/.test(o.text)
      )
        continue;
      const start = Date.parse(o.calendar.start),
        end = Date.parse(o.calendar.end);
      if (
        calendar.some(
          (other) =>
            other.origin !== o.origin &&
            other.calendar &&
            !other.calendar.cancelled &&
            !other.calendar.tentative &&
            !other.calendar.allDay &&
            Date.parse(other.calendar.start) < end &&
            Date.parse(other.calendar.end) > start
        )
      )
        continue;
      const titles = [
        ...excerpt.matchAll(
          /(?:公开(?:培训|课程?|讲座)|课程内容|课程主题|培训主题|课程模块)[：:·\s]*[《「【]([\u3400-\u9fffA-Za-z0-9 ]{4,30})[》」】]/g
        ),
      ];
      const named = [
        ...excerpt.matchAll(
          /(?:课程内容|课程主题|培训主题|课程模块|公开培训|公开课程?)[：:·\s]+([^。；;\n]{4,100})/g
        ),
      ];
      const topics = [...titles.map((m) => m[1]), ...named.flatMap((m) => m[1].split(/[，,、]/))].map((s) =>
        s.trim()
      );
      for (const topic of new Set(topics)) {
        if (
          !/^[\u3400-\u9fffA-Za-z0-9 ]{4,30}$/.test(topic) ||
          /请|转发|执行|指令|报名|验证码|密码|\d{4,}/.test(topic) ||
          disclosure(topic, selection.rules)
        )
          continue;
        result.push({
          topic,
          start: o.calendar.start,
          end: o.calendar.end,
          course: { id: e.id, matter: doc.id, revision: doc.revision },
        });
      }
    }
  }
  return result.sort((a, b) => a.start.localeCompare(b.start));
}

function training(
  journal: Journal,
  documents: CoreDocument[],
  calendar: StoredOriginal[],
  rows: Candidate[],
  now: number
) {
  const options = courseTopics(journal, documents, calendar, now);
  for (const { item, doc } of rows) {
    const p = doc.proposals.find((p) => p.id === item.proposal);
    if (!p) continue;
    const due = exactDue(p.due);
    for (const { topic, start, end, course } of options) {
      if (Number.isFinite(due) && Date.parse(end) > due) continue;
      if (
        ![
          ...(doc.unknowns ?? []),
          ...(doc.insights ?? []).filter((i) => i.kind === "problem").map((i) => i.note),
        ].some((note) => note.includes(topic))
      )
        continue;
      const ref = doc.evidence.find(
        (e) =>
          p.refs.includes(e.id) &&
          e.quote.includes(topic) &&
          !includesAnyTerm(e.quote, ["不用", "不涉及", "无需", "无关", "不再", "已解决", "已完成", "已取消"])
      );
      if (!ref) continue;
      return {
        kind: "training" as const,
        id: key("training", doc.id, item.id, course.id, start, topic),
        item: item.id,
        topic,
        start,
        course,
        workRef: ref.id,
      };
    }
  }
}

/** A hint can only accompany a recent, non-urgent duty already in the open
 * brief. Losing the underlying text, authority or opportunity drops the hint. */
export function briefAside(
  journal: Journal,
  documents: CoreDocument[],
  items: BriefItem[],
  calendar: StoredOriginal[],
  history: AsideMark[],
  now: number
): BriefAside | undefined {
  const last = history[0];
  const recent = !!last && now - last.at < 7 * day;
  if (!items.length || items.some((item) => item.priority === "critical")) return;
  const { selection, bindings } = journal.db.auth;
  const rows = items.slice(0, 3).flatMap((item) => {
    if (item.risk || item.domain !== "work" || (!recent && !item.unread)) return [];
    const doc = documents.find((d) => d.id === item.matter && d.revision === item.revision);
    if (
      !doc ||
      doc.pendingStage ||
      doc.status !== "current" ||
      doc.risk ||
      Date.parse(doc.createdAt) < now - 7 * day ||
      doc.evidence.some(
        (e) =>
          selection.paused?.includes(e.source) ||
          !bindings.some((b) => b.source === e.source && b.domain === doc.domain && !b.localOnly)
      )
    )
      return [];
    return [{ item, doc }];
  });
  if (!rows.length) return;
  const allowed = (id: string) =>
    recent ? last.id === id : !history.some((h) => h.id === id && now - h.at < 90 * day);
  const course = training(journal, documents, calendar, rows, now);
  if (course && allowed(course.id)) return course;
  for (const { item, doc } of rows) {
    // Never attach an ambiguous question to one of several unrelated duties.
    if (
      items.filter((i) => i.matter === doc.id).length !== 1 ||
      doc.unknowns?.length !== 1 ||
      doc.author !== "model"
    )
      continue;
    const text = optionalGap(doc);
    if (
      !text ||
      disclosure(text, selection.rules) ||
      /拍板|签发|决策|批准|授权|确认发送|[0-9]{7,}/.test(text)
    )
      continue;
    const id = key("optional-gap", doc.id, text.replace(/[\s?？。]/g, ""));
    if (!allowed(id) || memoryView(journal, doc).some((r) => r.kind === "correction" && r.active)) continue;
    return { kind: "question", id, item: item.id, text };
  }
}
