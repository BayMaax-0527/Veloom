import assert from "node:assert/strict";
import test from "node:test";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";

function calendarEvent(start: string, end: string, fields: string[] = ["SUMMARY:会议"]) {
  return [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:stable",
    start,
    end,
    ...fields,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

test("ICS dates preserve UTC, floating time and IANA DST transitions for both endpoints", () => {
  for (const [local, utc] of [
    ["20261207T090000", "20261207T140000Z"],
    ["20260707T090000", "20260707T130000Z"],
    ["20260308T023000", "20260308T073000Z"],
    ["20261101T013000", "20261101T053000Z"],
  ]) {
    const iso = `${utc.slice(0, 4)}-${utc.slice(4, 6)}-${utc.slice(6, 8)}T${utc.slice(9, 11)}:${utc.slice(11, 13)}:00Z`;
    const now = Date.parse(iso);
    const actual = parseIcsEvents(
      calendarEvent(`DTSTART;TZID="America/New_York":${local}`, `DTEND;TZID=America/New_York:${local}`),
      now
    );
    const expected = parseIcsEvents(calendarEvent(`DTSTART:${utc}`, `DTEND:${utc}`), now);
    assert.equal(actual.length, 1);
    assert.equal(actual[0].startIso, new Date(now).toISOString());
    assert.deepEqual(actual, expected);
  }
  const floating = parseIcsEvents(
    calendarEvent("DTSTART:20261207T090000", "DTEND:20261207T103000"),
    Date.parse("2026-12-07")
  );
  assert.equal(floating[0].startIso, new Date(2026, 11, 7, 9).toISOString());

  // Windows/Exchange TZID names (e.g. Outlook / DingTalk) map accurately and unknown TZIDs fall back cleanly without crashing.
  const shanghaiNow = Date.parse("2026-12-07T02:00:00Z");
  const winEvent = parseIcsEvents(
    calendarEvent(
      'DTSTART;TZID="China Standard Time":20261207T100000',
      'DTEND;TZID="China Standard Time":20261207T110000'
    ),
    shanghaiNow
  );
  assert.equal(winEvent.length, 1);
  assert.equal(winEvent[0].startIso, "2026-12-07T02:00:00.000Z");
  const unknownTz = parseIcsEvents(
    calendarEvent(
      'DTSTART;TZID="Custom/Unknown_Corp_Zone":20261207T090000',
      'DTEND;TZID="Custom/Unknown_Corp_Zone":20261207T100000'
    ),
    Date.parse("2026-12-07")
  );
  assert.equal(unknownTz.length, 1);
  assert.equal(unknownTz[0].startIso, new Date(2026, 11, 7, 9).toISOString());
});
