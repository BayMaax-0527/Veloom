import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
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
  return raw.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

const WINDOWS_TIMEZONE_MAP: Record<string, string> = {
  "china standard time": "Asia/Shanghai",
  "taipei standard time": "Asia/Taipei",
  "singapore standard time": "Asia/Singapore",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "india standard time": "Asia/Kolkata",
  "aus eastern standard time": "Australia/Sydney",
  utc: "Etc/UTC",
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

function zonedIcsInstant(wallTime: string, timeZone: string, strict = false): string | null {
  const wallMs = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(wallMs)) return null;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: resolveIanaTimeZone(timeZone),
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    if (strict) return null;
    // Unknown/custom VTIMEZONE identifiers fall back to local wall time rather than aborting the entire feed.
    const fallback = new Date(wallTime);
    return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
  }
  const offsetAt = (instant: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map((p) => [p.type, p.value]));
    return (
      Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`) -
      instant
    );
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

interface EmbeddedZoneObservance {
  dtStart: { year: number; month: number; day: number; hour: number; minute: number; second: number };
  offsetFromSec: number;
  offsetToSec: number;
  rrule?: string;
  rdates: string[];
}

interface EmbeddedTimezone {
  tzid: string;
  observances: EmbeddedZoneObservance[];
}

const ICS_WEEKDAY: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function parseIcsUtcOffsetSeconds(raw: string): number | null {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(raw.trim());
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0));
}

function parseIcsWallParts(raw: string): EmbeddedZoneObservance["dtStart"] | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(raw.trim());
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6]),
  };
}

function nthWeekdayDay(year: number, month: number, weekday: number, nth: number): number | null {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (nth > 0) {
    const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const day = 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7;
    return day <= daysInMonth ? day : null;
  }
  const lastDow = new Date(Date.UTC(year, month - 1, daysInMonth)).getUTCDay();
  const day = daysInMonth - ((lastDow - weekday + 7) % 7) + (nth + 1) * 7;
  return day >= 1 ? day : null;
}

function embeddedTimezones(icsText: string): Map<string, EmbeddedTimezone> {
  const zones = new Map<string, EmbeddedTimezone>();
  for (const match of icsText.matchAll(/^BEGIN:VTIMEZONE\r?$[\s\S]*?^END:VTIMEZONE\r?$/gim)) {
    let tzid = "";
    const observances: EmbeddedZoneObservance[] = [];
    let current: { dtstart?: string; from?: string; to?: string; rrule?: string; rdates: string[] } | null =
      null;
    let valid = true;
    for (const rawLine of match[0].split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^BEGIN:(STANDARD|DAYLIGHT)$/i.test(line)) {
        current = { rdates: [] };
        continue;
      }
      if (/^END:(STANDARD|DAYLIGHT)$/i.test(line)) {
        if (current) {
          const dtStart = current.dtstart ? parseIcsWallParts(current.dtstart) : null;
          const offsetFromSec = current.from ? parseIcsUtcOffsetSeconds(current.from) : null;
          const offsetToSec = current.to ? parseIcsUtcOffsetSeconds(current.to) : null;
          if (!dtStart || offsetFromSec === null || offsetToSec === null) {
            valid = false;
          } else {
            observances.push({
              dtStart,
              offsetFromSec,
              offsetToSec,
              rrule: current.rrule,
              rdates: current.rdates,
            });
          }
          current = null;
        }
        continue;
      }
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).split(";")[0].toUpperCase();
      const val = line.slice(colon + 1).trim();
      if (!current) {
        if (key === "TZID") tzid = val;
      } else if (key === "DTSTART") {
        current.dtstart = val;
      } else if (key === "TZOFFSETFROM") {
        current.from = val;
      } else if (key === "TZOFFSETTO") {
        current.to = val;
      } else if (key === "RRULE") {
        current.rrule = val;
      } else if (key === "RDATE") {
        for (const item of val.split(",")) if (item.trim()) current.rdates.push(item.trim());
      }
    }
    if (valid && tzid && observances.length > 0) zones.set(tzid, { tzid, observances });
  }
  return zones;
}

function embeddedIcsInstant(wallTime: string, zone: EmbeddedTimezone): string | null {
  const wallMs = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(wallMs)) return null;
  const targetYear = Number(wallTime.slice(0, 4));
  const transitions: Array<{ instantMs: number; prevSec: number; nextSec: number }> = [];
  const pushWallTransition = (p: EmbeddedZoneObservance["dtStart"], prevSec: number, nextSec: number) => {
    const localMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    transitions.push({ instantMs: localMs - prevSec * 1000, prevSec, nextSec });
  };

  for (const obs of zone.observances) {
    pushWallTransition(obs.dtStart, obs.offsetFromSec, obs.offsetToSec);
    for (const rdate of obs.rdates) {
      const p = parseIcsWallParts(rdate);
      if (p) pushWallTransition(p, obs.offsetFromSec, obs.offsetToSec);
    }
    if (obs.rrule) {
      const parts = Object.fromEntries(
        obs.rrule.split(";").map((kv) => {
          const [k, v = ""] = kv.split("=");
          return [k.toUpperCase(), v.toUpperCase()];
        })
      );
      if (parts.FREQ === "YEARLY") {
        const interval = Math.max(1, Number(parts.INTERVAL) || 1);
        const month = parts.BYMONTH ? Number(parts.BYMONTH) : obs.dtStart.month;
        const byDayMatch = parts.BYDAY ? /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(parts.BYDAY) : null;
        const untilParts = parts.UNTIL ? parseIcsWallParts(parts.UNTIL) : null;
        const untilMs = untilParts
          ? Date.UTC(
              untilParts.year,
              untilParts.month - 1,
              untilParts.day,
              untilParts.hour,
              untilParts.minute,
              untilParts.second
            )
          : Infinity;
        const startYear = Math.max(obs.dtStart.year, targetYear - 2);
        const alignedStart =
          startYear === obs.dtStart.year
            ? startYear
            : obs.dtStart.year + Math.ceil((startYear - obs.dtStart.year) / interval) * interval;
        for (let year = alignedStart; year <= targetYear + 1; year += interval) {
          let day: number | null = parts.BYMONTHDAY ? Number(parts.BYMONTHDAY) : obs.dtStart.day;
          if (byDayMatch) {
            day = nthWeekdayDay(year, month, ICS_WEEKDAY[byDayMatch[2]], Number(byDayMatch[1] ?? "1"));
          }
          if (!day) continue;
          const localMs = Date.UTC(
            year,
            month - 1,
            day,
            obs.dtStart.hour,
            obs.dtStart.minute,
            obs.dtStart.second
          );
          const instantMs = localMs - obs.offsetFromSec * 1000;
          if (instantMs <= untilMs) {
            transitions.push({ instantMs, prevSec: obs.offsetFromSec, nextSec: obs.offsetToSec });
          }
        }
      }
    }
  }
  if (!transitions.length) return null;
  transitions.sort((a, b) => a.instantMs - b.instantMs);
  let offsetSec = transitions[0].prevSec;
  for (const change of transitions) {
    const lastOldWallTime = change.instantMs + Math.max(change.prevSec, change.nextSec) * 1000;
    if (wallMs < lastOldWallTime) break;
    offsetSec = change.nextSec;
  }
  return new Date(wallMs - offsetSec * 1000).toISOString();
}

/** Core reads cannot silently substitute local time for an unknown TZID. Build the embedded clock once. */
export function calendarClock(unfolded: string) {
  const zones = embeddedTimezones(unfolded);
  return (wall: number, timeZone: string): number => {
    if (timeZone === "UTC") return wall;
    const value = new Date(wall).toISOString().slice(0, 19);
    if (!timeZone) return Date.parse(value);
    const zone = zones.get(timeZone);
    const instant = zone ? embeddedIcsInstant(value, zone) : zonedIcsInstant(value, timeZone, true);
    if (!instant) throw new Error("日历时区无法确认");
    return Date.parse(instant);
  };
}

function parseIcsDate(raw: string, timeZone?: string, zones?: Map<string, EmbeddedTimezone>): string | null {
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

export function parseIcsEvents(
  icsText: string,
  nowMs = Date.now(),
  windowHoursBack = 24,
  windowHoursForward = 72
): ParsedCalendarEvent[] {
  // RFC 5545 line unfolding (CRLF/LF followed by single space or tab)
  const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
  const zones = embeddedTimezones(unfolded);
  const lines = unfolded.split(/\r?\n/);
  const events: ParsedCalendarEvent[] = [];
  let inEvent = false;
  let nestedDepth = 0;
  let current: Partial<ParsedCalendarEvent> & { attendees: string[] } = { attendees: [] };

  const minMs = nowMs - windowHoursBack * 3600 * 1000;
  const maxMs = nowMs + windowHoursForward * 3600 * 1000;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "BEGIN:VEVENT") {
      inEvent = true;
      nestedDepth = 0;
      current = { attendees: [] };
      continue;
    }
    if (trimmed === "END:VEVENT") {
      inEvent = false;
      nestedDepth = 0;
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
    // Skip nested sub-components (e.g. BEGIN:VALARM ... END:VALARM) so reminder text never clobbers VEVENT fields.
    if (trimmed.startsWith("BEGIN:")) {
      nestedDepth += 1;
      continue;
    }
    if (trimmed.startsWith("END:")) {
      if (nestedDepth > 0) nestedDepth -= 1;
      continue;
    }
    if (nestedDepth > 0) continue;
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
  const safeFilter = calendarFilter
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ");
  const script = [
    "set nowDate to current date",
    "set startDate to nowDate - (1 * days)",
    "set endDate to nowDate + (3 * days)",
    "set outLines to {}",
    'tell application "Calendar"',
    "  repeat with cal in calendars",
    safeFilter ? `    if (name of cal) contains "${safeFilter}" then` : "    if true then",
    "      set evs to (every event of cal whose start date >= startDate and start date <= endDate)",
    "      repeat with ev in evs",
    "        set s to summary of ev",
    '        if s is missing value then set s to ""',
    "        set st to (start date of ev) as «class isot» as string",
    "        set uidVal to uid of ev",
    '        if uidVal is missing value then set uidVal to ""',
    '        set end of outLines to (uidVal & "\t" & st & "\t" & s)',
    "      end repeat",
    "    end if",
    "  end repeat",
    "end tell",
    "set AppleScript's text item delimiters to linefeed",
    "return outLines as string",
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
