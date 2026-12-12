import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { date, iso, key, type StoredOriginal } from "./Contracts.js";

type Priority = CoreProposal["priority"];
type EventTime = { start: string; end: string; cancelled: boolean; allDay?: boolean; tentative?: boolean };
type Schedule = StoredOriginal & { calendar?: EventTime };
type Slot = { start: number; end: number; id: string; label: string };
type Deadline = { when: number; id?: string; priority: Priority; private: boolean; cost: 5 | 10 | 15 };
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
const minute = 60000, day = 1440 * minute;
const rank = { critical: 0, high: 1, normal: 2 };

function slots(originals: readonly Schedule[], now: number) {
  // The caller supplies the currently visible generation only. Repeated feed mirrors with one
  // UID/occurrence do not occupy time twice. Conflicting versions across calendars are not proof.
  const unique = new Map<string,Slot | null>();
  for (const o of originals) {
    const event = o.calendar;
    if (String(o.category) !== "calendar" || !event || !(Date.parse(o.when) <= now)) continue;
    const id = o.origin || key(o.source, o.object);
    const start = Date.parse(event.start), end = Date.parse(event.end);
    if (event.allDay || event.tentative || event.cancelled || !(start < end)) {
      unique.set(id,null);
      continue;
    }
    const previous = unique.get(id);
    if (previous === null || (previous && (previous.start !== start || previous.end !== end))) {
      unique.set(id,null);
      continue;
    }
    let label = o.domain === "personal" || previous?.label === "忙碌" ? "忙碌" :
      o.title.replace(/[\r\n\t]/g, " ").trim().slice(0,60) || "日程";
    if (previous && previous.label !== label) label = "忙碌";
    unique.set(id, { start, end, id, label });
  }
  return [...unique.values()].filter((s): s is Slot => !!s && s.end > now && s.start < now + 7 * day)
    .sort((a,b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
}

// Overlap segments, not whole meeting lengths. At a shared endpoint the outgoing event ends first.
// Group simultaneous collisions into a single review cue instead of one reminder per event pair.
function overlaps(events: Slot[], now: number): CalendarConflict[] {
  const groups: Array<{ start: number; end: number; members: Set<Slot> }> = [];
  let longest: Slot | undefined;
  for (const current of events) {
    if (longest && longest.end > current.start) {
      const end = Math.min(current.end,longest.end);
      const previous = groups.at(-1);
      const group = previous && previous.end >= current.start ? previous :
        { start: current.start, end, members: new Set<Slot>() };
      group.end = Math.max(group.end,end);
      group.members.add(longest).add(current);
      if (group !== previous) groups.push(group);
    }
    if (!longest || longest.end < current.end) longest = current;
  }
  return groups.map(g => {
    const members = [...g.members];
    const labels = [...new Set(members.map(e => e.label))];
    return {
      id: key("time", g.start, g.end, members.map(e => e.id).sort()),
      kind: "time", start: iso(g.start), end: iso(g.end), priority: g.start - now <= day ? "high" : "normal",
      title: "日程时间重叠",
      detail: labels.length === 1 ? "同一时段有多项安排，请核对是否都要参加" :
        labels.slice(0,3).join("、") + (labels.length > 3 ? "等" : "") + "时间重叠，请核对参加顺序",
      proposalIds: [],
    };
  });
}

// A due label is quoted from a request, not a scheduled appointment. Never invent a clock time
// for “Friday”, "tomorrow" or a date without time. Local forms require a full date and clock.
export function exactDue(raw: string, manual = false) {
  const stamp = raw.trim().replace(/前$/, "").trim();
  const parts = /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d\d:\d\d)?$/.exec(stamp);
  if (!parts) return NaN;
  const [y,m,d,h,min,s,ms] = parts.slice(1,8).map(n => Number(n || 0));
  if (y < 1900 || !m || m > 12 || !d || d > new Date(Date.UTC(y,m,0)).getUTCDate() || h > 23 || min > 59 || s > 59) return NaN;
  const utc = Date.UTC(y,m-1,d,h,min,s,ms * 10 ** (3 - (parts[7]?.length ?? 3)));
  if (parts[8]) return Date.parse(iso(utc).slice(0,-1) + parts[8]);
  // Date-only task controls used these local placeholders. A zoned clock above,
  // including explicit midnight, remains unambiguous.
  if (manual && !ms && (((h === 0 || h === 18) && !min && !s) || (h === 23 && min === 59 && s === 59))) return NaN;
  const wall = new Date(y,m-1,d,h,min,s,new Date(utc).getUTCMilliseconds());
  if (wall.getHours() !== h || wall.getMinutes() !== min) return NaN;
  return wall.getTime();
}

function deadlines(docs: readonly CoreDocument[], now: number, manualDue: readonly string[]) {
  const result = new Map<string,Deadline>();
  // Conservative planning estimates for initial review, never a decision about the user's actual capacity.
  const budget = { decision: 10, plan: 15, todo: 5, patch: 5, draft: 5, document: 10 } as const;
  for (const doc of docs) {
    if (doc.status !== "current") continue;
    for (const p of doc.proposals) {
      if (p.state === "changed" || p.priority === "normal") continue;
      const when = exactDue(p.due);
      if (!(when > now && when <= now + day)) continue;
      const input = { when, id: p.id, priority: p.priority, private: doc.domain === "personal", cost: budget[p.kind] };
      const id = key(doc.domain,p.taskId || p.request || p.id);
      const old = result.get(id);
      if (!old || when < old.when || (when===old.when && (rank[p.priority]<rank[old.priority] ||
          (rank[p.priority]===rank[old.priority] && input.cost>old.cost)))) result.set(id,input);
    }
  }
  const pending = [...result.values()];
  for (const due of manualDue) {
    const when = exactDue(due,true);
    if (when > now && when <= now + day)
      pending.push({ when, priority:"normal", private:true, cost:budget.todo });
  }
  return pending.sort((a,b) => a.when - b.when || rank[a.priority] - rank[b.priority] || (a.id ?? "").localeCompare(b.id ?? ""));
}

type Gap = { start: number; end: number };
function freeWindows(events: Slot[], now: number, until: number) {
  const gaps: Gap[] = [];
  let cursor = now;
  for (const slot of events) {
    if (slot.start >= until) break;
    if (slot.start > cursor) gaps.push({ start:cursor, end:slot.start });
    cursor = Math.max(cursor,slot.end);
  }
  if (cursor < until) gaps.push({ start:cursor, end:until });
  return gaps;
}

// With equal lengths the earlier deadline can always go first. Try each
// length as the last review, reusing the earliest finish of the previous
// counts. An earlier finish always leaves at least the same future options.
function placement(gaps: Gap[], now: number) {
  const groups = [5,10,15].map(minutes => ({
    duration:minutes * minute, due:[] as number[], count:0,
    usable:gaps.filter(g => g.end - g.start >= minutes * minute),
  }));
  // Check total free time before searching. The 24-hour horizon fits at most
  // 288 five-minute blocks, so the three counts have a bounded state space.
  const radix = day / (5 * minute) + 1;
  const blockEnds = [now];
  for (const gap of gaps)
    for (let end = gap.start + 5 * minute; end <= gap.end; end += 5 * minute) blockEnds.push(end);
  const memo = new Map<number,number>([[0,now]]);
  function earliest(): number {
    const state = (groups[0].count * radix + groups[1].count) * radix + groups[2].count;
    const cached = memo.get(state);
    if (cached !== undefined) return cached;
    // Even a placement that could split all work into five-minute blocks
    // cannot finish before this time. Stop as soon as we achieve that bound.
    const lower = blockEnds[groups[0].count + 2 * groups[1].count + 3 * groups[2].count];
    if (lower === undefined) return Infinity;
    let best = Infinity;
    for (const group of groups) {
      if (!group.count) continue;
      const due = group.due[--group.count];
      const start = earliest();
      group.count++;
      const earliestEnd = start + group.duration;
      if (earliestEnd > due || earliestEnd >= best) continue;
      const gap = group.usable.find(g => g.end >= earliestEnd);
      if (!gap) continue;
      const end = Math.max(start,gap.start) + group.duration;
      if (end <= due) best = Math.min(best,end);
      if (best === lower) break;
    }
    memo.set(state,best);
    return best;
  }
  return {
    add(p: Deadline, when: number) {
      const group = groups[p.cost / 5 - 1];
      group.due.push(when);
      group.count++;
    },
    fits: () => Number.isFinite(earliest()),
  };
}

function capacity(events: Slot[], pending: Deadline[], now: number): CalendarConflict[] {
  if (!pending.length) return [];
  const gaps = freeWindows(events,now,pending[pending.length - 1].when);
  const check = placement(gaps,now);
  let required = 0, finished = 0, longest = 0, index = 0;
  let worst: { end: number; slack: number; count: number; needed: number; free: number; longest: number } | undefined;
  for (const [i, p] of pending.entries()) {
    required += p.cost;
    while (index < gaps.length && gaps[index].end <= p.when) {
      const gap = gaps[index++];
      const length = gap.end - gap.start;
      finished += length;
      longest = Math.max(longest,length);
    }
    // A deadline tests the open gap without splitting it permanently.
    const tail = index < gaps.length ? Math.max(0,p.when - gaps[index].start) : 0;
    const free = Math.floor((finished + tail) / minute);
    const busy = finished + tail < p.when - now;
    // A rush without competing work isn't a conflict. Count its effort at
    // the next deadline without blaming later work for a pre-existing rush.
    const rush = !i && !busy && free < required;
    check.add(p,rush ? pending[1]?.when ?? p.when : p.when);
    if (pending[i + 1]?.when === p.when || rush) continue;
    const slack = free - required;
    // After the first failed prefix only a greater independent deficit
    // should pull more tasks into this single notice.
    if (slack >= 0 && (worst || !busy || check.fits())) continue;
    if (!worst || slack < worst.slack) worst = {
      end:p.when, slack, count:i + 1, needed:required, free, longest:Math.floor(Math.max(longest,tail) / minute),
    };
  }
  if (!worst) return [];
  const active = pending.slice(0,worst.count).sort((a,b) =>
    rank[a.priority] - rank[b.priority] || a.when - b.when || (a.id ?? "").localeCompare(b.id ?? ""));
  const privateTask = active.some(a => a.private);
  const proposalIds = active.flatMap(p => !p.private && p.id ? [p.id] : []);
  return [{
    id: key("capacity",active.map(d => [d.id,d.when])),
    kind: "capacity", start: iso(now), end: iso(worst.end), priority: active[0].priority,
    title: "请核对时间和精力安排",
    detail: privateTask ? "临近截止时段忙碌，连续处理时间可能不足。建议先核对最紧急的事项" :
      `截止前约有 ${worst.free} 分钟空闲，最长连续 ${worst.longest} 分钟。初步审阅预计需要 ${worst.needed} 分钟，建议先核对临期且影响大的事项`,
    ...(active.some(a => !a.id) ? { quiet:true } : {}),
    proposalIds,
  }];
}

/** A read-only briefing projection. No private subjects, locations, proposal IDs or raw source IDs escape. */
export function calendarConflicts(originals: readonly StoredOriginal[], docs: readonly CoreDocument[], asOf: string,
  manualDue: readonly string[] = []): CalendarConflict[] {
  const now = date(asOf);
  const events = slots(originals,now);
  return [...overlaps(events,now),...capacity(events,deadlines(docs,now,manualDue),now)]
    .sort((a,b) => rank[a.priority] - rank[b.priority] || a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}
