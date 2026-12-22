import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MacCalendarListResult, MacCalendarOption } from "@veloom/shared/OfficeConnectorTypes.js";
import { z } from "zod";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CalendarInstance, CalendarRemoval } from "./CoreCalendarIcs.js";
import type { Range } from "./CoreCalendarRecurrence.js";

// Read-only EventKit calendar enumeration grouped by account source, without prompting for OS permission.
export const eventKitCalendarLister = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run() {
  if (Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeEvent)) !== 3) return "permission";
  const store = $.EKEventStore.alloc.init;
  function string(v) { return v && !v.isNil() ? String(ObjC.unwrap(v) || "") : ""; }
  const calendars = store.calendarsForEntityType($.EKEntityTypeEvent);
  const rows = [];
  for (let i = 0; i < Number(calendars.count); ++i) {
    const cal = calendars.objectAtIndex(i);
    const src = cal.source;
    rows.push({
      calendarIdentifier: string(cal.calendarIdentifier),
      title: string(cal.title),
      sourceTitle: src && !src.isNil() ? string(src.title) : "本机",
      sourceIdentifier: src && !src.isNil() ? string(src.sourceIdentifier) : "local",
      allowsContentModifications: Boolean(cal.allowsContentModifications),
      isSubscribed: Number(cal.type) === 3
    });
  }
  return JSON.stringify({ calendars: rows });
}`;

// Use EventKit's occurrence query, never Calendar.app automation or an access request.
// Matches immutable calendarIdentifier first; falls back to unique title only when unambiguous.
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
  let target = null;
  if (scope.calendarIdentifier) {
    for (let i = 0; i < Number(calendars.count); ++i) {
      const cal = calendars.objectAtIndex(i);
      if (string(cal.calendarIdentifier) === scope.calendarIdentifier) {
        target = cal;
        break;
      }
    }
    if (!target) return "missing";
  } else {
    const chosen = [];
    for (let i = 0; i < Number(calendars.count); ++i) {
      const cal = calendars.objectAtIndex(i);
      if (string(cal.title) === scope.name) chosen.push(cal);
    }
    if (chosen.length !== 1) return "ambiguous";
    target = chosen[0];
  }
  const predicate = store.predicateForEventsWithStartDateEndDateCalendars(
    $.NSDate.dateWithTimeIntervalSince1970(scope.from / 1000),
    $.NSDate.dateWithTimeIntervalSince1970(scope.until / 1000),
    $.NSArray.arrayWithObject(target)
  );
  const current = store.eventsMatchingPredicate(predicate);
  if (current.isNil() || Number(current.count) > 2000) return "incomplete";
  const rows = [];
  const calendar = string(target.calendarIdentifier);
  const src = target.source;
  const sourceTitle = src && !src.isNil() ? string(src.title) : "";
  const title = string(target.title);
  const allowsWrite = Boolean(target.allowsContentModifications);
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
  return JSON.stringify({ calendar, title, sourceTitle, allowsWrite, rows });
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
  title: z.string().optional(),
  sourceTitle: z.string().optional(),
  allowsWrite: z.boolean().optional(),
  rows: z.array(z.unknown()).max(2000),
});
const calendarListRowSchema = z.strictObject({
  calendarIdentifier: z.string().min(1).max(1024),
  title: z.string().max(512),
  sourceTitle: z.string().max(512),
  sourceIdentifier: z.string().max(1024),
  allowsContentModifications: z.boolean(),
  isSubscribed: z.boolean().optional(),
});
const calendarListSchema = z.strictObject({
  calendars: z.array(calendarListRowSchema).max(500),
});

export function parseMacCalendarList(raw: string): MacCalendarListResult {
  const trimmed = raw.trim();
  if (trimmed === "permission") {
    return {
      ok: false,
      permissionDenied: true,
      calendars: [],
      error:
        "系统日历尚未授权读取，请在「系统设置 → 隐私与安全性 → 日历」中开启权限（后台不会主动弹窗索权）。",
    };
  }
  const parsed = calendarListSchema.parse(JSON.parse(trimmed));
  const calendars: MacCalendarOption[] = parsed.calendars
    .filter((c) => c.calendarIdentifier.trim().length > 0)
    .sort((a, b) => a.sourceTitle.localeCompare(b.sourceTitle) || a.title.localeCompare(b.title));
  return { ok: true, calendars };
}

export async function listMacCalendars(signal?: AbortSignal): Promise<MacCalendarListResult> {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      unsupportedPlatform: true,
      calendars: [],
      error: "系统日历读取仅在 macOS 上可用；其他平台可通过 .ics 订阅、本地文件或导出 .ics 使用。",
    };
  }
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", eventKitCalendarLister],
      {
        signal,
        env: {},
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
      }
    );
    return parseMacCalendarList(stdout);
  } catch (err) {
    signal?.throwIfAborted();
    return {
      ok: false,
      calendars: [],
      error: err instanceof Error ? err.message : "无法只读枚举系统日历列表",
    };
  }
}

export function macSnapshot(raw: string, range: Range) {
  const trimmed = raw.trim();
  check(trimmed !== "permission", "系统日历尚未授权读取，未请求新权限");
  check(trimmed !== "missing", "已绑定的系统日历已被删除、账号已变更或标识失效，请重新选择日历");
  check(trimmed !== "ambiguous", "找不到唯一同名日历，请核对完整名称或从系统日历列表重新绑定");
  const parsed = snapshot.parse(JSON.parse(trimmed));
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
  return {
    items,
    gaps,
    removed: [] as CalendarRemoval[],
    calendarIdentifier: parsed.calendar,
    title: parsed.title,
    sourceTitle: parsed.sourceTitle,
    allowsWrite: parsed.allowsWrite,
  };
}

export async function macCalendar(
  target: string | { calendarIdentifier?: string; name?: string },
  range: Range,
  signal: AbortSignal
) {
  const scope =
    typeof target === "string"
      ? { name: target.trim(), calendarIdentifier: "" }
      : {
          name: target.name?.trim() || "",
          calendarIdentifier: target.calendarIdentifier?.trim() || "",
        };
  check(
    process.platform === "darwin" && Boolean(scope.calendarIdentifier || scope.name),
    "系统日历需使用 macOS 并选择具体日历或填写完整日历名称"
  );
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        eventKitReader,
        JSON.stringify({
          ...(scope.calendarIdentifier ? { calendarIdentifier: scope.calendarIdentifier } : {}),
          ...(scope.name ? { name: scope.name } : {}),
          from: range.from,
          until: range.until,
        }),
      ],
      {
        signal,
        env: {},
        timeout: 8000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      }
    );
    const trimmed = stdout.trim();
    if (trimmed === "permission" || trimmed === "ambiguous" || trimmed === "missing") {
      return macSnapshot(stdout, range);
    }
    try {
      return macSnapshot(stdout, range);
    } catch {
      throw new Error("本机日历未能返回完整时段");
    }
  } catch (e) {
    signal.throwIfAborted();
    if (
      e instanceof Error &&
      /^(系统日历尚未授权|找不到唯一同名日历|已绑定的系统日历|本机日历未能返回)/.test(e.message)
    )
      throw e;
    throw new Error("无法只读访问本机日历，未请求系统权限");
  }
}
