import { exactDue, proposalTiming } from "./DutyTiming.js";
export { exactDue } from "./DutyTiming.js";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { date, iso, key, type StoredOriginal } from "./Contracts.js";

type Priority = CoreProposal["priority"];
type EventTime = { start: string; end: string; cancelled: boolean; allDay?: boolean; tentative?: boolean };
type Schedule = StoredOriginal & { calendar?: EventTime };
type Slot = { start: number; end: number; id: string; label: string };
type Deadline = {
  when: number;
  id?: string;
  priority: Priority;
  private: boolean;
  cost: number;
  continuous?: number;
  preparation?: boolean;
  delegable?: boolean;
};
export interface CalendarConflict {
  id: string;
  kind: "time" | "capacity";
  start: string;
  end: string;
  priority: Priority;
  title: string;
  detail: string;
  proposalIds: string[];
  quiet?: true;
}
const minute = 60000,
  day = 1440 * minute;
const rank = { critical: 0, high: 1, normal: 2 };

function slots(originals: readonly Schedule[], now: number) {
  // The caller supplies the currently visible generation only. Repeated feed mirrors with one
  // UID/occurrence do not occupy time twice. Conflicting versions across calendars are not proof.
  const unique = new Map<string, Slot | null>();
  for (const o of originals) {
    const event = o.calendar;
    if (String(o.category) !== "calendar" || !event || !(Date.parse(o.when) <= now)) continue;
    const id = o.origin || key(o.source, o.object);
    const start = Date.parse(event.start),
      end = Date.parse(event.end);
    if (event.allDay || event.tentative || event.cancelled || !(start < end)) {
      unique.set(id, null);
      continue;
    }
    const previous = unique.get(id);
    if (previous === null || (previous && (previous.start !== start || previous.end !== end))) {
      unique.set(id, null);
      continue;
    }
    let label =
      o.domain === "personal" || previous?.label === "忙碌"
        ? "忙碌"
        : o.title
            .replace(/[\r\n\t]/g, " ")
            .trim()
            .slice(0, 60) || "日程";
    if (previous && previous.label !== label) label = "忙碌";
    unique.set(id, { start, end, id, label });
  }
  return [...unique.values()]
    .filter((s): s is Slot => !!s && s.end > now && s.start < now + 7 * day)
    .sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
}

// Overlap segments, not whole meeting lengths. At a shared endpoint the outgoing event ends first.
// Group simultaneous collisions into a single review cue instead of one reminder per event pair.
function overlaps(events: Slot[], now: number): CalendarConflict[] {
  const groups: Array<{ start: number; end: number; members: Set<Slot> }> = [];
  let longest: Slot | undefined;
  for (const current of events) {
    if (longest && longest.end > current.start) {
      const end = Math.min(current.end, longest.end);
      const previous = groups.at(-1);
      const group =
        previous && previous.end >= current.start
          ? previous
          : { start: current.start, end, members: new Set<Slot>() };
      group.end = Math.max(group.end, end);
      group.members.add(longest).add(current);
      if (group !== previous) groups.push(group);
    }
    if (!longest || longest.end < current.end) longest = current;
  }
  return groups.map((g) => {
    const members = [...g.members];
    const labels = [...new Set(members.map((e) => e.label))];
    return {
      id: key("time", g.start, g.end, members.map((e) => e.id).sort()),
      kind: "time",
      start: iso(g.start),
      end: iso(g.end),
      priority: g.start - now <= day ? "high" : "normal",
      title: "日程时间重叠",
      detail:
        labels.length === 1
          ? "同一时段有多项安排，请核对是否都要参加"
          : labels.slice(0, 3).join("、") + (labels.length > 3 ? "等" : "") + "时间重叠，请核对参加顺序",
      proposalIds: [],
    };
  });
}

function deadlines(docs: readonly CoreDocument[], now: number, manualDue: readonly string[]) {
  const result = new Map<string, Deadline>();
  // Conservative planning estimates for initial review, never a decision about the user's actual capacity.
  const budget = { decision: 10, plan: 15, todo: 5, patch: 5, draft: 5, document: 10 } as const;
  for (const doc of docs) {
    if (doc.status !== "current") continue;
    for (const p of doc.proposals) {
      if (p.state === "changed" || p.priority === "normal") continue;
      const { due, continuous, lead, start, delegable } = proposalTiming(doc, p);
      if (!(due > now)) continue;
      // A separate preparation milestone needs a review by its start time. Never
      // reserve the entire lead period as uninterrupted work.
      const preparation = due > now + day && lead > 0 && start > now;
      const when = preparation ? start : due;
      if (!(when <= now + day)) continue;
      const input = {
        when,
        id: p.id,
        priority: p.priority,
        private: doc.domain === "personal",
        cost: (!preparation && continuous) || budget[p.kind],
        continuous: preparation ? 0 : continuous,
        preparation,
        delegable,
      };
      const id = key(doc.domain, p.taskId || p.request || p.id);
      const old = result.get(id);
      if (
        !old ||
        when < old.when ||
        (when === old.when &&
          (rank[p.priority] < rank[old.priority] ||
            (rank[p.priority] === rank[old.priority] && input.cost > old.cost)))
      )
        result.set(id, input);
    }
  }
  const pending = [...result.values()];
  for (const due of manualDue) {
    const when = exactDue(due, true);
    if (when > now && when <= now + day)
      pending.push({ when, priority: "normal", private: true, cost: budget.todo });
  }
  return pending.sort(
    (a, b) => a.when - b.when || rank[a.priority] - rank[b.priority] || (a.id ?? "").localeCompare(b.id ?? "")
  );
}

type Gap = { start: number; end: number };
function freeWindows(events: Slot[], now: number, until: number) {
  const gaps: Gap[] = [];
  let cursor = now;
  for (const slot of events) {
    if (slot.start >= until) break;
    if (slot.start > cursor) gaps.push({ start: cursor, end: slot.start });
    cursor = Math.max(cursor, slot.end);
  }
  if (cursor < until) gaps.push({ start: cursor, end: until });
  return gaps;
}

// With equal lengths the earlier deadline can always go first. Try each
// length as the last review, reusing the earliest finish of the previous
// counts. An earlier finish always leaves at least the same future options.
function placement(gaps: Gap[], now: number, pending: Deadline[]) {
  const costs = [...new Set(pending.map((p) => p.cost))];
  const groups = new Map(
    costs.map((minutes) => [
      minutes,
      {
        duration: minutes * minute,
        due: [] as number[],
        count: 0,
        usable: gaps.filter((g) => g.end - g.start >= minutes * minute),
      },
    ])
  );
  const all = [...groups.values()];
  // Use exact minutes for quoted durations, including e.g. 37 minutes. Free minutes
  // are only a lower bound. We must still place each task into one continuous gap.
  const blockEnds = [now];
  for (const gap of gaps)
    for (let end = gap.start + minute; end <= gap.end; end += minute) blockEnds.push(end);
  const memo = new Map<string, number>();
  function earliest(required: number): number {
    if (!required) return now;
    const lower = blockEnds[required];
    if (lower === undefined) return Infinity;
    const state = all.map((g) => g.count).join(",");
    const cached = memo.get(state);
    if (cached !== undefined) return cached;
    // An exceptional number of different lengths can make exact packing exponential.
    // Indeterminate placement is never grounds for an alert.
    if (memo.size >= 30000) return NaN;
    let best = Infinity;
    for (const group of all) {
      if (!group.count) continue;
      const due = group.due[--group.count];
      const start = earliest(required - group.duration / minute);
      group.count++;
      if (Number.isNaN(start)) return NaN;
      const earliestEnd = start + group.duration;
      if (earliestEnd > due || earliestEnd >= best) continue;
      const gap = group.usable.find((g) => g.end >= earliestEnd);
      if (!gap) continue;
      const end = Math.max(start, gap.start) + group.duration;
      if (end <= due) best = Math.min(best, end);
      if (best === lower) break;
    }
    memo.set(state, best);
    return best;
  }
  return {
    add(p: Deadline, when: number) {
      const group = groups.get(p.cost)!;
      group.due.push(when);
      group.count++;
    },
    impossible: (required: number, count: number) =>
      count <= 400 && all.length <= 32 && earliest(required) === Infinity,
  };
}

// Suggest a lighter review only if every available long window is immediately
// after consecutive, explicitly intensive reviews. Never infer fatigue, read a
// private title, or turn this suggestion into a desktop notification.
function reviewLoad(events: Slot[], gaps: Gap[], pending: Deadline[], now: number): CalendarConflict[] {
  const intensive = events.filter(
    (s) =>
      s.label !== "忙碌" &&
      ((/高强度|高压|intensive|critical|executive|final/i.test(s.label) &&
        /评审|审核|答辩|审议|决策|谈判|review|hearing|interview|board|audit|negotiation/i.test(s.label)) ||
        (s.end - s.start >= 60 * minute &&
          /评审|审核|答辩|审议|决策|谈判|review|hearing|interview|board|audit/i.test(s.label)))
  );
  if (intensive.length < 2) return [];
  for (const p of pending) {
    if (!p.id || p.private || !p.continuous || p.continuous < 60) continue;
    const windows = gaps.filter((g) => Math.min(g.end, p.when) - g.start >= p.cost * minute);
    if (
      !windows.length ||
      !windows.every((g) => {
        const latest = Math.min(g.end, p.when) - p.cost * minute;
        const i = intensive.findIndex((s) => s.end === g.start);
        return (
          i >= 1 &&
          latest - g.start < 15 * minute &&
          intensive[i - 1].end === intensive[i].start &&
          intensive[i].end - intensive[i - 1].start >= 60 * minute
        );
      })
    )
      continue;
    return [
      {
        id: key("review-load", p.id, p.when),
        kind: "capacity",
        start: iso(now),
        end: iso(p.when),
        priority: "normal",
        quiet: true,
        title: "可提前整理分歧",
        detail: "连续评审后仍有完整空档。可先备好差异清单，给最终核对留些余量。",
        proposalIds: [p.id],
      },
    ];
  }
  return [];
}

function capacity(events: Slot[], pending: Deadline[], now: number): CalendarConflict[] {
  if (!pending.length) return [];
  const gaps = freeWindows(events, now, pending[pending.length - 1].when);
  const check = placement(gaps, now, pending);
  let required = 0,
    finished = 0,
    longest = 0,
    index = 0,
    largest = 0;
  let worst:
    | { end: number; slack: number; count: number; needed: number; free: number; longest: number }
    | undefined;
  for (const [i, p] of pending.entries()) {
    required += p.cost;
    largest = Math.max(largest, p.cost);
    while (index < gaps.length && gaps[index].end <= p.when) {
      const gap = gaps[index++];
      const length = gap.end - gap.start;
      finished += length;
      longest = Math.max(longest, length);
    }
    // A deadline tests the open gap without splitting it permanently.
    const tail = index < gaps.length ? Math.max(0, p.when - gaps[index].start) : 0;
    const free = Math.floor((finished + tail) / minute);
    const busy = finished + tail < p.when - now;
    // A rush without competing work isn't a conflict. Count its effort at
    // the next deadline without blaming later work for a pre-existing rush.
    const rush = !i && !busy && !p.continuous && free < required;
    check.add(p, rush ? (pending[1]?.when ?? p.when) : p.when);
    if (pending[i + 1]?.when === p.when || rush) continue;
    const slack = free - required;
    // After the first failed prefix only a greater independent deficit
    // should pull more tasks into this single notice.
    if (
      slack >= 0 &&
      (worst || !busy || (largest * minute <= Math.max(longest, tail) && !check.impossible(required, i + 1)))
    )
      continue;
    if (!worst || slack < worst.slack)
      worst = {
        end: p.when,
        slack,
        count: i + 1,
        needed: required,
        free,
        longest: Math.floor(Math.max(longest, tail) / minute),
      };
  }
  if (!worst) return reviewLoad(events, gaps, pending, now);
  const active = pending
    .slice(0, worst.count)
    .sort(
      (a, b) =>
        rank[a.priority] - rank[b.priority] || a.when - b.when || (a.id ?? "").localeCompare(b.id ?? "")
    );
  const privateTask = active.some((a) => a.private);
  const continuous = active.reduce((max, p) => Math.max(p.continuous || 0, max), 0);
  const window = active.some((a) => a.preparation) ? "开始准备前" : "截止前";
  const need = continuous
    ? "其中一项需连续 " + continuous + " 分钟"
    : "初步审阅预计需要 " + worst.needed + " 分钟";
  const suggestion = active.some((a) => a.delegable)
    ? "可先核对能否委派部分工作"
    : continuous
      ? "建议合并可调整的安排，或提前整理核对清单"
      : "建议先核对临期且影响大的事项";
  const proposalIds = active.flatMap((p) => (!p.private && p.id ? [p.id] : []));
  return [
    {
      id: key(
        "capacity",
        active.map((d) => [d.id, d.when])
      ),
      kind: "capacity",
      start: iso(now),
      end: iso(worst.end),
      priority: active[0].priority,
      title: "请核对时间和精力安排",
      detail: privateTask
        ? "临近截止时段忙碌，连续处理时间可能不足。建议先核对最紧急的事项"
        : `${window}约有 ${worst.free} 分钟空闲，最长连续 ${worst.longest} 分钟。${need}，${suggestion}`,
      ...(active.some((a) => !a.id) ? { quiet: true } : {}),
      proposalIds,
    },
  ];
}

/** A read-only briefing projection. No private subjects, locations, proposal IDs or raw source IDs escape. */
export function calendarConflicts(
  originals: readonly StoredOriginal[],
  docs: readonly CoreDocument[],
  asOf: string,
  manualDue: readonly string[] = []
): CalendarConflict[] {
  const now = date(asOf);
  const events = slots(originals, now);
  return [...overlaps(events, now), ...capacity(events, deadlines(docs, now, manualDue), now)].sort(
    (a, b) =>
      rank[a.priority] - rank[b.priority] || a.start.localeCompare(b.start) || a.id.localeCompare(b.id)
  );
}
