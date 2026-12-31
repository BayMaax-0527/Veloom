import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CalendarFeedConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { z } from "zod";
import { check, hash, type Binding } from "@veloom/context-loom/core/Contracts.js";
import {
  calendarEventOutputHash,
  canonicalCalendarTimezone,
  type CalendarWriteTarget,
  type Verification,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import { calendarBinding } from "./CoreCalendar.js";
import type { Outcome, SubmitGate } from "./CoreDeliveryMail.js";

export { calendarEventOutputHash };
export type MacJxaRunner = (script: string, payloadJson: string, signal?: AbortSignal) => Promise<string>;

class PreSaveCalendarRefusal extends Error {}

/**
 * Read-only macOS EventKit preflight script executed BEFORE `permit()` so permission loss,
 * missing calendar, or readonly calendar state fails without consuming the delivery nonce.
 */
export const eventKitPreflight = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run(args) {
  const status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeEvent));
  if (status !== 3 && status !== 4) return "permission";
  const req = JSON.parse(args[0]);
  const store = $.EKEventStore.alloc.init;
  function str(v) { return v && !v.isNil() ? String(ObjC.unwrap(v) || "") : ""; }
  const calendars = store.calendarsForEntityType($.EKEntityTypeEvent);
  let target = null;
  for (let i = 0; i < Number(calendars.count); ++i) {
    const cal = calendars.objectAtIndex(i);
    if (str(cal.calendarIdentifier) === req.calendarIdentifier) {
      target = cal;
      break;
    }
  }
  if (!target) return "missing";
  if (!Boolean(target.allowsContentModifications)) return "readonly";
  let conflictTitle = "";
  if (status === 3 && req.startMs && req.endMs) {
    const pred = store.predicateForEventsWithStartDateEndDateCalendars(
      $.NSDate.dateWithTimeIntervalSince1970(req.startMs / 1000),
      $.NSDate.dateWithTimeIntervalSince1970(req.endMs / 1000),
      $.NSArray.arrayWithObject(target)
    );
    const existing = store.eventsMatchingPredicate(pred);
    if (existing && !existing.isNil()) {
      for (let i = 0; i < Number(existing.count); ++i) {
        const ev = existing.objectAtIndex(i);
        if (!req.ticket || !str(ev.notes).includes("[veloom-op:" + req.ticket + "]")) {
          conflictTitle = str(ev.title);
          break;
        }
      }
    }
  }
  return JSON.stringify({
    ok: true,
    access: status === 3 ? "full" : "write_only",
    calendarIdentifier: str(target.calendarIdentifier),
    allowsContentModifications: true,
    conflictTitle
  });
}`;

/**
 * macOS EventKit writer executed via JXA (`osascript -l JavaScript`).
 * Never prompts for permission, never selects by display name, never adds attendees or sends invitations.
 * Records `[veloom-op:<ticket>]` in notes so readback can verify exact event identity.
 */
export const eventKitWriter = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run(args) {
  const status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeEvent));
  if (status !== 3 && status !== 4) return "permission";
  const req = JSON.parse(args[0]);
  const store = $.EKEventStore.alloc.init;
  function str(v) { return v && !v.isNil() ? String(ObjC.unwrap(v) || "") : ""; }
  const calendars = store.calendarsForEntityType($.EKEntityTypeEvent);
  let target = null;
  for (let i = 0; i < Number(calendars.count); ++i) {
    const cal = calendars.objectAtIndex(i);
    if (str(cal.calendarIdentifier) === req.calendarIdentifier) {
      target = cal;
      break;
    }
  }
  if (!target) return "missing";
  if (!Boolean(target.allowsContentModifications)) return "readonly";

  const marker = "[veloom-op:" + req.ticket + "]";
  let startDate = $.NSDate.dateWithTimeIntervalSince1970(req.startMs / 1000);
  let endDate = $.NSDate.dateWithTimeIntervalSince1970(req.endMs / 1000);
  if (req.allDay) {
    const cal = $.NSCalendar.currentCalendar;
    const sComps = cal.componentsFromDate($.NSCalendarUnitYear | $.NSCalendarUnitMonth | $.NSCalendarUnitDay, startDate);
    const eRef = req.endMs > req.startMs ? $.NSDate.dateWithTimeIntervalSince1970((req.endMs - 1) / 1000) : startDate;
    const eComps = cal.componentsFromDate($.NSCalendarUnitYear | $.NSCalendarUnitMonth | $.NSCalendarUnitDay, eRef);
    sComps.hour = 0; sComps.minute = 0; sComps.second = 0;
    eComps.hour = 23; eComps.minute = 59; eComps.second = 59;
    startDate = cal.dateFromComponents(sComps);
    endDate = cal.dateFromComponents(eComps);
  }
  if (status === 3) {
    const pred = store.predicateForEventsWithStartDateEndDateCalendars(
      $.NSDate.dateWithTimeIntervalSince1970((req.startMs - 86400000) / 1000),
      $.NSDate.dateWithTimeIntervalSince1970((req.endMs + 86400000) / 1000),
      $.NSArray.arrayWithObject(target)
    );
    const existing = store.eventsMatchingPredicate(pred);
    if (existing && !existing.isNil()) {
      for (let i = 0; i < Number(existing.count); ++i) {
        const ev = existing.objectAtIndex(i);
        if (str(ev.notes).includes(marker)) {
          return JSON.stringify({
            eventIdentifier: str(ev.eventIdentifier),
            calendarIdentifier: str(target.calendarIdentifier),
            title: str(ev.title),
            startMs: Math.round(Number(ev.startDate.timeIntervalSince1970) * 1000),
            endMs: Math.round(Number(ev.endDate.timeIntervalSince1970) * 1000),
            allDay: Boolean(ev.allDay),
            location: str(ev.location),
            timezone: ev.timeZone && !ev.timeZone.isNil() ? str(ev.timeZone.name) : "",
            attendeeCount: ev.attendees && !ev.attendees.isNil() ? Number(ev.attendees.count) : 0,
            duplicate: true
          });
        }
      }
    }
  }

  const ev = $.EKEvent.eventWithEventStore(store);
  ev.calendar = target;
  ev.title = req.title;
  ev.startDate = startDate;
  ev.endDate = endDate;
  ev.allDay = Boolean(req.allDay);
  if (req.timezone && !req.allDay) {
    const tz = $.NSTimeZone.timeZoneWithName(req.timezone);
    if (tz && !tz.isNil()) ev.timeZone = tz;
  }
  if (req.location) ev.location = req.location;
  ev.notes = req.notes ? req.notes + "\\n" + marker : marker;

  const errRef = Ref();
  const saved = Boolean(store.saveEventSpanCommitError(ev, $.EKSpanThisEvent, true, errRef));
  if (!saved) return "save_failed";
  return JSON.stringify({
    eventIdentifier: str(ev.eventIdentifier),
    calendarIdentifier: str(target.calendarIdentifier),
    title: str(ev.title),
    startMs: Math.round(Number(ev.startDate.timeIntervalSince1970) * 1000),
    endMs: Math.round(Number(ev.endDate.timeIntervalSince1970) * 1000),
    allDay: Boolean(ev.allDay),
    location: str(ev.location),
    timezone: ev.timeZone && !ev.timeZone.isNil() ? str(ev.timeZone.name) : "",
    attendeeCount: ev.attendees && !ev.attendees.isNil() ? Number(ev.attendees.count) : 0
  });
}`;

/**
 * Readback EventKit verifier: locates event by eventIdentifier or `[veloom-op:<ticket>]` marker
 * within the exact target calendar and checks that zero attendees/invitations were attached.
 */
export const eventKitVerifier = `
ObjC.import("Foundation");
ObjC.import("EventKit");
function run(args) {
  const status = Number($.EKEventStore.authorizationStatusForEntityType($.EKEntityTypeEvent));
  if (status !== 3) return "permission";
  const req = JSON.parse(args[0]);
  const store = $.EKEventStore.alloc.init;
  function str(v) { return v && !v.isNil() ? String(ObjC.unwrap(v) || "") : ""; }
  const marker = "[veloom-op:" + req.ticket + "]";
  let found = null;
  if (req.eventIdentifier) {
    const direct = store.eventWithIdentifier(req.eventIdentifier);
    if (direct && !direct.isNil() && str(direct.calendar.calendarIdentifier) === req.calendarIdentifier) {
      found = direct;
    }
  }
  if (!found && req.startMs && req.endMs) {
    const calendars = store.calendarsForEntityType($.EKEntityTypeEvent);
    let target = null;
    for (let i = 0; i < Number(calendars.count); ++i) {
      const cal = calendars.objectAtIndex(i);
      if (str(cal.calendarIdentifier) === req.calendarIdentifier) {
        target = cal;
        break;
      }
    }
    if (target) {
      const pred = store.predicateForEventsWithStartDateEndDateCalendars(
        $.NSDate.dateWithTimeIntervalSince1970((req.startMs - 86400000) / 1000),
        $.NSDate.dateWithTimeIntervalSince1970((req.endMs + 86400000) / 1000),
        $.NSArray.arrayWithObject(target)
      );
      const rows = store.eventsMatchingPredicate(pred);
      if (rows && !rows.isNil()) {
        for (let i = 0; i < Number(rows.count); ++i) {
          const ev = rows.objectAtIndex(i);
          if (str(ev.notes).includes(marker)) {
            found = ev;
            break;
          }
        }
      }
    }
  }
  if (!found) return "missing";
  return JSON.stringify({
    eventIdentifier: str(found.eventIdentifier),
    calendarIdentifier: str(found.calendar.calendarIdentifier),
    title: str(found.title),
    startMs: Math.round(Number(found.startDate.timeIntervalSince1970) * 1000),
    endMs: Math.round(Number(found.endDate.timeIntervalSince1970) * 1000),
    allDay: Boolean(found.allDay),
    location: str(found.location),
    timezone: found.timeZone && !found.timeZone.isNil() ? str(found.timeZone.name) : "",
    attendeeCount: found.attendees && !found.attendees.isNil() ? Number(found.attendees.count) : 0
  });
}`;

const macPreflightSchema = z.strictObject({
  ok: z.literal(true),
  access: z.enum(["full", "write_only"]),
  calendarIdentifier: z.string().min(1).max(512),
  allowsContentModifications: z.literal(true),
  conflictTitle: z.string().max(1000).optional(),
});

const macWriteRowSchema = z.strictObject({
  eventIdentifier: z.string().min(1).max(512),
  calendarIdentifier: z.string().min(1).max(512),
  title: z.string().min(1).max(1000),
  startMs: z.number().finite(),
  endMs: z.number().finite(),
  allDay: z.boolean(),
  location: z.string().max(1000),
  timezone: z.string().max(128).optional(),
  attendeeCount: z.number().int().nonnegative(),
  duplicate: z.boolean().optional(),
});

export type MacCalendarEventSnapshot = z.infer<typeof macWriteRowSchema>;

function assertNotPreSaveRefusal(trimmed: string): void {
  if (trimmed === "permission") {
    throw new PreSaveCalendarRefusal(
      "尚未获得 macOS「日历」写入权限，请在「系统设置 → 隐私与安全性 → 日历」授权后重试，或改用导出 .ics。"
    );
  }
  if (trimmed === "missing") {
    throw new PreSaveCalendarRefusal("目标系统日历不存在或已被删除，请重新绑定日历或改用导出 .ics。");
  }
  if (trimmed === "readonly") {
    throw new PreSaveCalendarRefusal("目标系统日历为只读日历，无法直接写入，请改用导出 .ics。");
  }
}

export function parseMacCalendarWriteOutput(raw: string): MacCalendarEventSnapshot {
  const trimmed = raw.trim();
  assertNotPreSaveRefusal(trimmed);
  check(trimmed !== "save_failed", "写入系统日历未成功，请核对日历状态或改用导出 .ics。");
  const parsed = macWriteRowSchema.parse(JSON.parse(trimmed));
  check(parsed.attendeeCount === 0, "核验异常：写入的日历事件不应包含参会邀请。");
  return parsed;
}

export function calendarWriteRoute(
  feed: CalendarFeedConfig,
  binding: Binding,
  allowNonDarwinTest = false
): string {
  check(
    allowNonDarwinTest || process.platform === "darwin",
    "直接写入系统日历仅在 macOS 可用，当前平台请使用「导出 .ics」。"
  );
  check(
    binding.category === "calendar" &&
      !binding.localOnly &&
      feed.enabled &&
      feed.sourceKind === "macos_calendar" &&
      Boolean(feed.calendarIdentifier?.trim()) &&
      feed.allowsWrite === true &&
      calendarBinding(feed, "details").source === binding.source,
    "目标系统日历不可写、尚未绑定唯一标识或授权已变更，请重新选择可写日历或改用导出 .ics。"
  );
  return hash("calendar-write-route", binding.fingerprint, feed.id, feed.calendarIdentifier!.trim());
}

async function defaultMacJxaRunner(
  script: string,
  payloadJson: string,
  signal?: AbortSignal
): Promise<string> {
  check(process.platform === "darwin", "直接写入系统日历仅在 macOS 可用，请改用导出 .ics。");
  const { stdout } = await promisify(execFile)(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script, payloadJson],
    {
      signal,
      env: {},
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    }
  );
  return stdout;
}

export interface MacCalendarPreflightResult {
  access: "full" | "write_only";
  conflictTitle?: string;
}

export async function preflightMacCalendarWrite(params: {
  feed: CalendarFeedConfig;
  binding: Binding;
  target: CalendarWriteTarget;
  ticket?: string;
  signal: AbortSignal;
  runner?: MacJxaRunner;
}): Promise<MacCalendarPreflightResult> {
  const { feed, binding, target, ticket, signal } = params;
  const runJxa = params.runner ?? defaultMacJxaRunner;
  calendarWriteRoute(feed, binding, Boolean(params.runner));
  const calendarIdentifier = feed.calendarIdentifier!.trim();
  const startMs = Date.parse(target.startIso);
  const endMs = Date.parse(target.endIso);
  check(Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs, "日程起止时间无效");
  const raw = await runJxa(
    eventKitPreflight,
    JSON.stringify({ calendarIdentifier, startMs, endMs, ...(ticket ? { ticket } : {}) }),
    signal
  );
  const trimmed = raw.trim();
  assertNotPreSaveRefusal(trimmed);
  const parsed = macPreflightSchema.parse(JSON.parse(trimmed));
  check(parsed.calendarIdentifier === calendarIdentifier, "目标系统日历标识不匹配");
  return {
    access: parsed.access,
    ...(parsed.conflictTitle ? { conflictTitle: parsed.conflictTitle } : {}),
  };
}

export interface MacCalendarWriteOutcome extends Outcome {
  calendarEventId?: string;
}

export async function submitMacCalendarWrite(params: {
  feed: CalendarFeedConfig;
  binding: Binding;
  target: CalendarWriteTarget;
  ticket: string;
  expectedOutput: string;
  onPreflight?: (result: MacCalendarPreflightResult) => void;
  permit: SubmitGate;
  signal: AbortSignal;
  runner?: MacJxaRunner;
}): Promise<MacCalendarWriteOutcome> {
  const { feed, binding, target, ticket, expectedOutput, permit, signal } = params;
  const runJxa = params.runner ?? defaultMacJxaRunner;
  calendarWriteRoute(feed, binding, Boolean(params.runner));
  const calendarIdentifier = feed.calendarIdentifier!.trim();
  const startMs = Date.parse(target.startIso);
  const endMs = Date.parse(target.endIso);
  check(Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs, "日程起止时间无效");

  const canonTz = canonicalCalendarTimezone(target.timezone);
  const payloadJson = JSON.stringify({
    ticket,
    calendarIdentifier,
    title: target.title,
    startMs,
    endMs,
    allDay: Boolean(target.allDay),
    timezone: canonTz,
    location: target.location ?? "",
    notes: target.notes ?? "",
  });

  let submitted = false;
  try {
    // Live read-only EventKit preflight BEFORE permit() so permission/readonly/missing errors never burn the nonce
    const preflight = await preflightMacCalendarWrite({
      feed,
      binding,
      target,
      ticket,
      signal,
      runner: params.runner,
    });
    params.onPreflight?.(preflight);
    signal.throwIfAborted();

    await permit();
    signal.throwIfAborted();
    submitted = true;
    const raw = await runJxa(eventKitWriter, payloadJson, signal);
    const created = parseMacCalendarWriteOutput(raw);
    check(created.calendarIdentifier === calendarIdentifier, "写入回执目标日历与签发不一致");

    // Attempt immediate EventKit readback verification; if readback fails or is write-only, stop at "accepted"
    try {
      const verifyRaw = await runJxa(
        eventKitVerifier,
        JSON.stringify({
          ticket,
          calendarIdentifier,
          eventIdentifier: created.eventIdentifier,
          startMs,
          endMs,
        }),
        signal
      );
      const verified = parseMacCalendarWriteOutput(verifyRaw);
      const readbackHash = calendarEventOutputHash(
        binding.source,
        verified.title,
        new Date(verified.startMs).toISOString(),
        new Date(verified.endMs).toISOString(),
        verified.allDay,
        canonTz || verified.timezone || "",
        verified.location
      );
      if (readbackHash === expectedOutput && verified.calendarIdentifier === calendarIdentifier) {
        return {
          status: "verified",
          result: expectedOutput,
          calendarEventId: verified.eventIdentifier,
        };
      }
    } catch {
      // Readback unavailable (e.g. write-only access or transient interruption) -> leave at "accepted"
    }
    return {
      status: "accepted",
      result: expectedOutput,
      calendarEventId: created.eventIdentifier,
    };
  } catch (err) {
    if (signal.aborted && !submitted) throw err;
    if (err instanceof PreSaveCalendarRefusal) {
      return { status: "rejected" };
    }
    return { status: submitted ? "unknown" : "rejected" };
  }
}

export async function verifyMacCalendarResult(params: {
  feed: CalendarFeedConfig;
  binding: Binding;
  verification: Verification;
  timezone?: string;
  signal: AbortSignal;
  runner?: MacJxaRunner;
}): Promise<string> {
  const { feed, binding, verification, signal } = params;
  const runJxa = params.runner ?? defaultMacJxaRunner;
  check(
    calendarWriteRoute(feed, binding, Boolean(params.runner)) === verification.route,
    "目标系统日历设置已变化"
  );
  const calendarIdentifier = verification.calendarIdentifier || feed.calendarIdentifier!.trim();
  const startMs = verification.calendarRange ? Date.parse(verification.calendarRange.startIso) : undefined;
  const endMs = verification.calendarRange ? Date.parse(verification.calendarRange.endIso) : undefined;
  const raw = await runJxa(
    eventKitVerifier,
    JSON.stringify({
      ticket: verification.ticket,
      calendarIdentifier,
      eventIdentifier: verification.calendarEventId,
      startMs,
      endMs,
    }),
    signal
  );
  const found = parseMacCalendarWriteOutput(raw);
  check(found.calendarIdentifier === calendarIdentifier, "系统日历回读目标不一致");
  return calendarEventOutputHash(
    binding.source,
    found.title,
    new Date(found.startMs).toISOString(),
    new Date(found.endMs).toISOString(),
    found.allDay,
    canonicalCalendarTimezone(params.timezone ?? verification.calendarTimezone ?? found.timezone ?? ""),
    found.location
  );
}
