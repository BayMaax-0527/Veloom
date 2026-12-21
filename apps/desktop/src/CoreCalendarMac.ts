import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CalendarInstance, CalendarRemoval } from "./CoreCalendarIcs.js";
import type { Range } from "./CoreCalendarRecurrence.js";

// Use EventKit's occurrence query, never Calendar.app automation or an access request.
// The filter is an argument, not interpolated source. No event request until an unambiguous match.
export const eventKitReader = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run(args) {
  if (Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeEvent)) !== 3) return "permission";
  const scope = JSON.parse(args[0]);
  const store = $.EKEventStore.alloc.init;
  function string(v) { return v && !v.isNil() ? String(ObjC.unwrap(v) || "") : ""; }
  function time(v) { return v && !v.isNil() ? Math.round(Number(v.timeIntervalSince1970) * 1000) : 0; }
  const calendars = store.calendarsForEntityType($.EKEntityTypeEvent);
  const chosen = [];
  for (let i = 0; i < Number(calendars.count); ++i) {
    const cal = calendars.objectAtIndex(i);
    if (string(cal.title) === scope.name) chosen.push(cal);
  }
  if (chosen.length !== 1) return "ambiguous";
  const predicate = store.predicateForEventsWithStartDateEndDateCalendars(
    $.NSDate.dateWithTimeIntervalSince1970(scope.from / 1000),
    $.NSDate.dateWithTimeIntervalSince1970(scope.until / 1000),
    $.NSArray.arrayWithObject(chosen[0])
  );
  const current = store.eventsMatchingPredicate(predicate);
  if (current.isNil() || Number(current.count) > 2000) return "incomplete";
  const rows = [];
  const calendar = string(chosen[0].calendarIdentifier);
  for (let i = 0; i < Number(current.count); ++i) {
    const ev = current.objectAtIndex(i);
    const occurrence = ev.hasRecurrenceRules || ev.isDetached ? time(ev.occurrenceDate) : null;
    rows.push({
      uid: string(ev.calendarItemIdentifier), occurrence, start: time(ev.startDate), end: time(ev.endDate),
      changed: time(ev.lastModifiedDate), cancelled: Number(ev.status) === 3, allDay: Boolean(ev.allDay),
      tentative: Number(ev.status) === 2 || Number(ev.availability) === 2,
      free: Number(ev.availability) === 1, title: string(ev.title), description: string(ev.notes), location: string(ev.location)
    });
  }
  return JSON.stringify({ calendar, rows });
}`;

const stamp = z.number().int().positive();
const rowSchema = z.strictObject({
  uid: z.string().min(1).max(1024),
  occurrence: stamp.nullable(),
  start: stamp,
  end: stamp,
  changed: z.number().int().nonnegative(),
  cancelled: z.boolean(),
  allDay: z.boolean(),
  tentative: z.boolean(),
  free: z.boolean(),
  title: z.string(),
  description: z.string(),
  location: z.string(),
});
const snapshot = z.strictObject({
  calendar: z.string().min(1).max(1024),
  rows: z.array(z.unknown()).max(2000),
});

export function macSnapshot(raw: string, range: Range) {
  check(raw.trim() !== "permission", "系统日历尚未授权读取，未请求新权限");
  check(raw.trim() !== "ambiguous", "找不到唯一同名日历，请核对完整名称");
  const parsed = snapshot.parse(JSON.parse(raw));
  const items: CalendarInstance[] = [];
  const gaps: string[] = [];
  let skippedInvalid = 0;
  for (const rawRow of parsed.rows) {
    const res = rowSchema.safeParse(rawRow);
    if (!res.success) {
      skippedInvalid += 1;
      continue;
    }
    check(res.data.end >= res.data.start, "系统日历返回的日程时段无效");
    const { uid, occurrence, ...row } = res.data;
    if (
      row.changed > range.asOf ||
      row.start >= range.until ||
      (row.end <= range.from && row.start < range.from)
    )
      continue;
    items.push({
      ...row,
      title: row.title.slice(0, 1000),
      description: row.description.slice(0, 24000),
      location: row.location.slice(0, 2000),
      uid: JSON.stringify([parsed.calendar, uid]),
      instance: String(occurrence ?? "single"),
      attendees: [],
      organizer: "",
      sequence: 0,
      private: false,
    });
  }
  if (skippedInvalid > 0) {
    gaps.push(`本机日历跳过 ${skippedInvalid} 条格式或时段异常的日程`);
  }
  return { items, gaps, removed: [] as CalendarRemoval[] };
}

export async function macCalendar(name: string, range: Range, signal: AbortSignal) {
  check(process.platform === "darwin" && name.trim(), "系统日历需使用 macOS 并填写单个日历的完整名称");
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        eventKitReader,
        JSON.stringify({ name, from: range.from, until: range.until }),
      ],
      {
        signal,
        env: {},
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      }
    );
    if (stdout.trim() === "permission" || stdout.trim() === "ambiguous") return macSnapshot(stdout, range);
    try {
      return macSnapshot(stdout, range);
    } catch {
      throw new Error("本机日历未能返回完整时段");
    }
  } catch (e) {
    signal.throwIfAborted();
    if (e instanceof Error && /^(系统日历尚未授权|找不到唯一同名日历|本机日历未能返回)/.test(e.message))
      throw e;
    throw new Error("无法只读访问本机日历，未请求系统权限");
  }
}
