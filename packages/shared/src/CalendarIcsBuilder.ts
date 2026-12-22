export interface CalendarIcsEventInput {
  /** Stable identifier seed (e.g. schedule card/work ID); falls back to event fields if omitted. */
  uidSeed?: string;
  title: string;
  startIso: string;
  endIso?: string;
  allDay?: boolean;
  /** Optional IANA timezone identifier (e.g. "Asia/Shanghai", "America/New_York"). */
  timezone?: string;
  location?: string;
  description?: string;
  /** Explicitly user-selected valid attendee email addresses ONLY; names are never guessed into emails. */
  attendeeEmails?: string[];
  /** When true, allDay endIso is already an exclusive midnight boundary (RFC 5545 DTEND) and will not be incremented by +1 day. */
  endIsExclusive?: boolean;
  createdAtIso?: string;
  sequence?: number;
}

const VALID_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const SAFE_TZID_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const MAX_ICS_LINE_OCTETS = 75;

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function isValidAttendeeEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n\0<>",;:]/.test(trimmed)) return false;
  return VALID_EMAIL_RE.test(trimmed);
}

export function isValidIanaTimezone(raw?: string | null): raw is string {
  if (!raw || !SAFE_TZID_RE.test(raw.trim())) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function escapeIcsText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

function utf8CodePointLength(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * RFC 5545 §3.1 content line folding by UTF-8 octet length (<= 75 octets per line).
 * Never splits multi-byte UTF-8 codepoints (Chinese characters, emoji, etc.).
 */
export function foldIcsLineUtf8(line: string): string {
  const clean = line.replace(/[\r\n]+/g, " ");
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = MAX_ICS_LINE_OCTETS;

  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0x20;
    const byteLen = utf8CodePointLength(cp);
    if (currentBytes + byteLen > limit && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + byteLen;
      limit = MAX_ICS_LINE_OCTETS;
    } else {
      current += ch;
      currentBytes += byteLen;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join("\r\n");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcTimestamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}Z`
  );
}

function formatZonedLocalTimestamp(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  return `${pick("year")}${pick("month")}${pick("day")}T${hour}${pick("minute")}${pick("second")}`;
}

function parseCalendarDateOnly(raw: string, timeZone?: string): { y: number; m: number; d: number } {
  const trimmed = raw.trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymd) {
    return { y: Number(ymd[1]), m: Number(ymd[2]), d: Number(ymd[3]) };
  }
  const dt = new Date(trimmed);
  if (!Number.isFinite(dt.getTime())) {
    throw new Error(`日程时间格式无效：${raw}`);
  }
  if (timeZone && isValidIanaTimezone(timeZone)) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dt);
    const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "1");
    return { y: pick("year"), m: pick("month"), d: pick("day") };
  }
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function formatDateValue(ymd: { y: number; m: number; d: number }): string {
  return `${String(ymd.y).padStart(4, "0")}${pad2(ymd.m)}${pad2(ymd.d)}`;
}

function addCalendarDays(
  ymd: { y: number; m: number; d: number },
  days: number
): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + days));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function buildCalendarIcsUid(input: CalendarIcsEventInput): string {
  const seed = input.uidSeed?.trim()
    ? `seed:${input.uidSeed.trim()}`
    : `ev:${input.title.trim()}|${input.startIso.trim()}|${input.endIso?.trim() ?? ""}|${input.allDay ? "1" : "0"}`;
  return `veloom-${fnv1aHex(seed)}@veloom.local`;
}

/**
 * Generates an RFC 5545 compliant iCalendar (.ics) payload with stable UID, CRLF line endings,
 * UTF-8 octet-safe line folding, UTC/TZID/all-day exclusive-DTEND semantics, and opt-in attendee emails only.
 */
function isUtcTimezoneName(tz: string): boolean {
  const upper = tz.trim().toUpperCase();
  return upper === "UTC" || upper === "ETC/UTC" || upper === "GMT" || upper === "ETC/GMT" || upper === "Z";
}

function formatUtcOffsetForIcs(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    }).formatToParts(date);
    const tzName = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+00:00";
    const m = /GMT([+-])(\d{2}):?(\d{2})/.exec(tzName);
    if (m) return `${m[1]}${m[2]}${m[3]}`;
  } catch {
    // fall through to +0000
  }
  return "+0000";
}

function buildMinimalVtimezoneLines(timeZone: string, referenceDate: Date): string[] {
  const offset = formatUtcOffsetForIcs(referenceDate, timeZone);
  return [
    "BEGIN:VTIMEZONE",
    `TZID:${timeZone}`,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    `TZOFFSETFROM:${offset}`,
    `TZOFFSETTO:${offset}`,
    "END:STANDARD",
    "END:VTIMEZONE",
  ];
}

export function buildCalendarIcs(input: CalendarIcsEventInput): {
  uid: string;
  ics: string;
  filename: string;
} {
  const title = input.title.trim() || "未命名日程";
  const uid = buildCalendarIcsUid(input);
  const stampDate =
    input.createdAtIso && Number.isFinite(Date.parse(input.createdAtIso))
      ? new Date(input.createdAtIso)
      : new Date();
  const rawTz = input.timezone && isValidIanaTimezone(input.timezone) ? input.timezone.trim() : undefined;
  const tz = rawTz && !isUtcTimezoneName(rawTz) ? rawTz : undefined;

  let dtStartLine: string;
  let dtEndLine: string;
  let vtimezoneLines: string[] = [];

  if (input.allDay) {
    const startYmd = parseCalendarDateOnly(input.startIso, rawTz);
    let exclusiveEndYmd = addCalendarDays(startYmd, 1);
    if (input.endIso?.trim()) {
      const parsedEnd = parseCalendarDateOnly(input.endIso, rawTz);
      const startMs = Date.UTC(startYmd.y, startYmd.m - 1, startYmd.d);
      const endMs = Date.UTC(parsedEnd.y, parsedEnd.m - 1, parsedEnd.d);
      if (input.endIsExclusive) {
        if (endMs > startMs) exclusiveEndYmd = parsedEnd;
      } else if (endMs >= startMs) {
        // RFC 5545 §3.6.1: All-day DTEND is non-inclusive (the next calendar day after the final day).
        exclusiveEndYmd = addCalendarDays(parsedEnd, 1);
      }
    }
    dtStartLine = `DTSTART;VALUE=DATE:${formatDateValue(startYmd)}`;
    dtEndLine = `DTEND;VALUE=DATE:${formatDateValue(exclusiveEndYmd)}`;
  } else {
    const startMs = Date.parse(input.startIso);
    if (!Number.isFinite(startMs)) {
      throw new Error(`日程开始时间无效：${input.startIso}`);
    }
    const parsedEndMs = input.endIso ? Date.parse(input.endIso) : NaN;
    const endMs =
      Number.isFinite(parsedEndMs) && parsedEndMs > startMs ? parsedEndMs : startMs + 60 * 60 * 1000;
    const startDate = new Date(startMs);
    const endDate = new Date(endMs);
    if (tz) {
      dtStartLine = `DTSTART;TZID=${tz}:${formatZonedLocalTimestamp(startDate, tz)}`;
      dtEndLine = `DTEND;TZID=${tz}:${formatZonedLocalTimestamp(endDate, tz)}`;
      vtimezoneLines = buildMinimalVtimezoneLines(tz, startDate);
    } else {
      dtStartLine = `DTSTART:${formatUtcTimestamp(startDate)}`;
      dtEndLine = `DTEND:${formatUtcTimestamp(endDate)}`;
    }
  }

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Veloom//Calendar Export 1.0//EN",
    "CALSCALE:GREGORIAN",
    ...vtimezoneLines,
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${formatUtcTimestamp(stampDate)}`,
    dtStartLine,
    dtEndLine,
    `SUMMARY:${escapeIcsText(title)}`,
  ];

  if (input.location?.trim()) {
    lines.push(`LOCATION:${escapeIcsText(input.location.trim())}`);
  }
  if (input.description?.trim()) {
    lines.push(`DESCRIPTION:${escapeIcsText(input.description.trim())}`);
  }
  if (typeof input.sequence === "number" && Number.isInteger(input.sequence) && input.sequence > 0) {
    lines.push(`SEQUENCE:${input.sequence}`);
  }

  const seenEmails = new Set<string>();
  for (const rawEmail of input.attendeeEmails ?? []) {
    const email = rawEmail.trim().toLowerCase();
    if (!isValidAttendeeEmail(email) || seenEmails.has(email)) continue;
    seenEmails.add(email);
    lines.push(`ATTENDEE;RSVP=FALSE:mailto:${email}`);
  }

  lines.push("END:VEVENT", "END:VCALENDAR");
  const folded = lines.map(foldIcsLineUtf8).join("\r\n") + "\r\n";
  const safeBase =
    title
      .replace(/[\\/:*?"<>|\r\n\0]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64) || "veloom-event";

  return {
    uid,
    ics: folded,
    filename: `${safeBase}.ics`,
  };
}
