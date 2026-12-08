import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import ICAL from "ical.js";
import type { CalendarFeedConfig } from "../../../packages/shared/src/OfficeConnectorTypes.js";

const execFileAsync = promisify(execFile);

export interface ParsedCalendarEvent {
  uid: string;
  summary: string;
  startIso: string;
  endIso?: string;
  location?: string;
  description?: string;
  attendees: string[];
}

function unescapeIcsText(raw: string): string {
  return raw
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

const WINDOWS_TIMEZONE_MAP: Record<string, string> = {
  "china standard time": "Asia/Shanghai",
  "taipei standard time": "Asia/Taipei",
  "singapore standard time": "Asia/Singapore",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "india standard time": "Asia/Kolkata",
  "aus eastern standard time": "Australia/Sydney",
  "utc": "Etc/UTC",
  "gmt standard time": "Europe/London",
  "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw",
  "romance standard time": "Europe/Paris",
  "eastern standard time": "America/New_York",
  "central standard time": "America/Chicago",
  "mountain standard time": "America/Denver",
  "pacific standard time": "America/Los_Angeles",
};

function resolveIanaTimeZone(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "");
  return WINDOWS_TIMEZONE_MAP[cleaned.toLowerCase()] ?? cleaned;
}

function zonedIcsInstant(wallTime: string, timeZone: string): string | null {
  const wallMs = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(wallMs)) return null;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: resolveIanaTimeZone(timeZone),
      hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    // Unknown/custom VTIMEZONE identifiers fall back to local wall time rather than aborting the entire feed.
    const fallback = new Date(wallTime);
    return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
  }
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map((p) => [p.type, p.value]));
    return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`) - instant;
  };
  // RFC 5545 uses the first occurrence in a fold and the pre-transition offset in a gap.
  const margin = 36 * 3600_000;
  const before = offsetAt(wallMs - margin);
  const after = offsetAt(wallMs + margin);
  const candidates = [before, after]
    .map((offset) => wallMs - offset)
    .filter((instant) => instant + offsetAt(instant) === wallMs);
  return new Date(candidates.length ? Math.min(...candidates) : wallMs - before).toISOString();
}

function embeddedTimezones(icsText: string): Map<string, ICAL.Timezone> {
  const zones = new Map<string, ICAL.Timezone>();
  for (const match of icsText.matchAll(/^BEGIN:VTIMEZONE\r?$[\s\S]*?^END:VTIMEZONE\r?$/gim)) {
    try {
      const component = ICAL.Component.fromString(match[0]);
      const observations = component.getAllSubcomponents().filter((part) => part.name === "standard" || part.name === "daylight");
      if (!observations.length || !observations.every((part) =>
        part.hasProperty("dtstart") && part.hasProperty("tzoffsetfrom") && part.hasProperty("tzoffsetto")
      )) continue;
      const zone = ICAL.Timezone.fromData(component);
      if (zone.tzid) zones.set(zone.tzid, zone);
    } catch {
      // A malformed definition should not discard unrelated events in the feed.
    }
  }
  return zones;
}

function embeddedIcsInstant(wallTime: string, zone: ICAL.Timezone): string | null {
  const wallMs = Date.parse(wallTime + "Z");
  // Expand DTSTART, RDATE and RRULE using ical.js. Compare local transition bounds so
  // ambiguous or missing wall times use the preceding offset, as required by RFC 5545.
  zone.utcOffset(ICAL.Time.fromDateTimeString(wallTime));
  if (!zone.changes.length) return null;
  let offset = zone.changes[0].prevUtcOffset;
  for (const change of zone.changes) {
    const instant = Date.UTC(change.year, change.month - 1, change.day, change.hour, change.minute, change.second);
    const lastOldWallTime = instant + Math.max(change.prevUtcOffset, change.utcOffset) * 1000;
    if (wallMs < lastOldWallTime) break;
    offset = change.utcOffset;
  }
  return new Date(wallMs - offset * 1000).toISOString();
}

function parseIcsDate(raw: string, timeZone?: string, zones?: Map<string, ICAL.Timezone>): string | null {
  const clean = raw.trim();
  // YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(clean);
  if (dt) {
    const [, y, mo, d, h, mi, s, z] = dt;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${z || ""}`;
    if (timeZone && !z) {
      const zone = zones?.get(timeZone);
      if (zone) {
        try {
          const instant = embeddedIcsInstant(iso, zone);
          if (instant) return instant;
        } catch {
          // Keep the existing IANA, Windows and floating-time fallbacks for unreadable definitions.
        }
      }
      return zonedIcsInstant(iso, timeZone);
    }
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  // All-day YYYYMMDD
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (day) {
    const [, y, mo, d] = day;
    const parsed = new Date(`${y}-${mo}-${d}T09:00:00`);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const fallback = new Date(clean);
  return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

export function parseIcsEvents(icsText: string, nowMs = Date.now(), windowHoursBack = 24, windowHoursForward = 72): ParsedCalendarEvent[] {
  // RFC 5545 line unfolding (CRLF/LF followed by single space or tab)
  const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
  const zones = embeddedTimezones(unfolded);
  const lines = unfolded.split(/\r?\n/);
  const events: ParsedCalendarEvent[] = [];
  let inEvent = false;
  let current: Partial<ParsedCalendarEvent> & { attendees: string[] } = { attendees: [] };

  const minMs = nowMs - windowHoursBack * 3600 * 1000;
  const maxMs = nowMs + windowHoursForward * 3600 * 1000;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "BEGIN:VEVENT") {
      inEvent = true;
      current = { attendees: [] };
      continue;
    }
    if (trimmed === "END:VEVENT") {
      inEvent = false;
      if (current.summary && current.startIso) {
        const startMs = Date.parse(current.startIso);
        if (Number.isFinite(startMs) && startMs >= minMs && startMs <= maxMs) {
          events.push({
            uid: current.uid || `${current.startIso}:${current.summary}`,
            summary: current.summary,
            startIso: current.startIso,
            endIso: current.endIso,
            location: current.location,
            description: current.description,
            attendees: current.attendees,
          });
        }
      }
      continue;
    }
    if (!inEvent) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const keyRaw = trimmed.slice(0, colon);
    const key = keyRaw.split(";")[0].toUpperCase();
    const tz = /;TZID=(?:"([^"]+)"|([^;]+))/i.exec(keyRaw);
    const timeZone = tz?.[1] ?? tz?.[2];
    const val = trimmed.slice(colon + 1);

    if (key === "UID") current.uid = val.trim();
    else if (key === "SUMMARY") current.summary = unescapeIcsText(val);
    else if (key === "DTSTART") current.startIso = parseIcsDate(val, timeZone, zones) ?? undefined;
    else if (key === "DTEND") current.endIso = parseIcsDate(val, timeZone, zones) ?? undefined;
    else if (key === "LOCATION") current.location = unescapeIcsText(val);
    else if (key === "DESCRIPTION") current.description = unescapeIcsText(val);
    else if (key === "ATTENDEE") {
      const cn = /CN=([^;:]+)/i.exec(keyRaw)?.[1]?.replace(/^"|"$/g, "");
      const mail = val.replace(/^mailto:/i, "").trim();
      const label = cn ? `${cn} <${mail}>` : mail;
      if (label) current.attendees.push(label);
    }
  }

  return events.sort((a, b) => a.startIso.localeCompare(b.startIso) || a.uid.localeCompare(b.uid));
}

async function readMacOsCalendarEvents(calendarFilter: string): Promise<ParsedCalendarEvent[]> {
  if (process.platform !== "darwin") throw new Error("当前系统无法读取 macOS 日历");
  const safeFilter = calendarFilter.trim().replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ");
  const script = [
    'set nowDate to current date',
    'set startDate to nowDate - (1 * days)',
    'set endDate to nowDate + (3 * days)',
    'set outLines to {}',
    'tell application "Calendar"',
    '  repeat with cal in calendars',
    safeFilter ? `    if (name of cal) contains "${safeFilter}" then` : "    if true then",
    '      set evs to (every event of cal whose start date >= startDate and start date <= endDate)',
    '      repeat with ev in evs',
    '        set s to summary of ev',
    '        if s is missing value then set s to ""',
    '        set st to (start date of ev) as «class isot» as string',
    '        set uidVal to uid of ev',
    '        if uidVal is missing value then set uidVal to ""',
    '        set end of outLines to (uidVal & "\t" & st & "\t" & s)',
    '      end repeat',
    '    end if',
    '  end repeat',
    'end tell',
    'set AppleScript\'s text item delimiters to linefeed',
    'return outLines as string',
  ].join("\n");
  const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 8_000 });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [uid, startRaw, summary] = line.split("\t");
      const startIso = parseIcsDate(startRaw || "") || new Date().toISOString();
      return { uid: uid || startIso, summary: summary || "(未命名日程)", startIso, attendees: [] };
    });
}

export async function collectCalendarFeedEvents(
  feed: CalendarFeedConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<ParsedCalendarEvent[]> {
  if (feed.sourceKind === "macos_calendar") {
    return readMacOsCalendarEvents(feed.location);
  }
  if (feed.sourceKind === "ics_file") {
    const raw = await readFile(feed.location, "utf8");
    return parseIcsEvents(raw);
  }
  const resp = await fetchImpl(feed.location, {
    headers: { Accept: "text/calendar, text/plain, */*" },
    signal,
  });
  if (!resp.ok) throw new Error(`拉取日程订阅失败 (HTTP ${resp.status})`);
  const text = await resp.text();
  return parseIcsEvents(text);
}
