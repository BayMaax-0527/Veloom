import { strict as assert } from "node:assert";
import { once } from "node:events";
import { link, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import { calendarBinding, readCalendar } from "../apps/desktop/src/CoreCalendar.js";
import { eventKitReader, macSnapshot } from "../apps/desktop/src/CoreCalendarMac.js";
import { parseCalendar } from "../apps/desktop/src/CoreCalendarIcs.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { collectLiteSources } from "../apps/desktop/src/LiteSources.js";
import type { CalendarFeedConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import {
  type Original,
  type ReadIndex,
  type ReadPage,
  iso,
} from "../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { isolatedRoot, noon, owner } from "./fixtures/CoreSamples.js";

type WithEvent = Original & {
  calendar: { start: string; end: string; cancelled: boolean; allDay?: boolean; tentative?: boolean };
};
const signal = new AbortController().signal;
const feed = (location: string): CalendarFeedConfig => ({
  id: "team",
  name: "工作",
  enabled: true,
  sourceKind: "ics_file",
  location,
  domainScope: "work",
});
const wrap = (...events: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR", ""].join("\r\n");
const event = (uid: string, ...fields: string[]) =>
  ["BEGIN:VEVENT", "UID:" + uid, ...fields, "END:VEVENT"].join("\r\n");
const revision = "LAST-MODIFIED:20261206T000000Z";
const start = "DTSTART:20261208T050000Z";
const slot = (uid: string, ...fields: string[]) => event(uid, start, "DURATION:PT1H", ...fields);
const range = (asOf: string) => {
  const time = Date.parse(asOf);
  return { from: time - 30 * dayMs, asOf: time, until: time + 7 * dayMs };
};
async function list(
  config: CalendarFeedConfig,
  known: ReadIndex = [],
  binding = calendarBinding(config),
  until = noon,
  cancel = signal
) {
  const pages: ReadPage[] = [];
  for await (const p of readCalendar(config, binding, until, cancel, known)) pages.push(p);
  return {
    pages,
    items: pages.flatMap((p) => p.items) as WithEvent[],
    unchanged: pages.flatMap((p) => p.unchanged ?? []),
    gaps: pages.flatMap((p) => p.gaps),
  };
}

test("C calendar signed pages preserve recurring occurrence identity through moves, cancellations, exclusions and edits", async (t) => {
  const config = feed(join(isolatedRoot(t), "daily.ics"));
  const binding = calendarBinding(config);
  assert.equal(binding.account, config.id);
  assert.equal(binding.category, "calendar");
  const master = event(
    "weekly",
    "SUMMARY:晨会",
    revision,
    "DTSTART;TZID=Asia/Shanghai:20261207T100000",
    "DTEND;TZID=Asia/Shanghai:20261207T110000",
    "RRULE:FREQ=DAILY;COUNT=6",
    "EXDATE;TZID=Asia/Shanghai:20261209T100000",
    "RDATE:20261213T020000Z",
    "DESCRIPTION:分行",
    " 合并",
    'ATTENDEE;CN="吴:青":mailto:wu@sample.invalid',
    "BEGIN:VALARM",
    "SUMMARY:弹窗不能替换日程",
    "DESCRIPTION:不可当作会议内容",
    "END:VALARM"
  );
  const change = (hour = "12", sequence = 2) =>
    event(
      "weekly",
      "RECURRENCE-ID:20261210T020000Z",
      "SEQUENCE:" + sequence,
      "SUMMARY:已改期",
      "DTSTART;TZID=Asia/Shanghai:20261210T" + hour + "0000",
      "DTSTAMP:20261208T011000Z"
    );
  const cancel = event(
    "weekly",
    "RECURRENCE-ID:20261211T020000Z",
    "STATUS:CANCELLED",
    "SEQUENCE:3",
    "DTSTAMP:20261208T012000Z"
  );
  const old = event(
    "weekly",
    "RECURRENCE-ID:20261211T020000Z",
    "DTSTART:20261211T030000Z",
    "SUMMARY:已作废",
    "SEQUENCE:1"
  );
  const raw = wrap(master, change(), old, cancel);
  await writeFile(config.location, raw);
  let now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings: [binding] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  const run = async (asOf = noon) => {
    now = Date.parse(asOf);
    const pages: ReadPage[] = [];
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "calendar-test",
      access,
      controller,
      async handle(job: HostJob) {
        const q = job.query;
        if (q.kind === "check") return;
        if (q.kind === "release") {
          const it = streams.get(q.source);
          streams.delete(q.source);
          await it?.return?.(undefined);
          return;
        }
        if (q.kind === "pull") {
          let it = streams.get(q.binding.source);
          if (!it) {
            it = readCalendar(config, q.binding, q.until, controller.signal, q.known ?? [])[
              Symbol.asyncIterator
            ]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          pages.push(next.value);
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
    await collectLiteSources(store, session);
    return {
      pages,
      items: pages.flatMap((p) => p.items) as WithEvent[],
      unchanged: pages.flatMap((p) => p.unchanged ?? []),
      gaps: pages.flatMap((p) => p.gaps),
    };
  };
  const first = await run();
  assert.equal(await readFile(config.location, "utf8"), raw);
  assert.equal(first.items.length, 6, first.gaps.join());
  assert.equal(first.pages[0].complete, true);
  assert.equal(new Set(first.items.map((i) => i.object)).size, 6);
  assert.equal(new Set(first.items.map((i) => i.origin)).size, 6);
  assert.deepEqual(first.items.map((i) => i.calendar.start.slice(8, 13)).sort(), [
    "07T02",
    "08T02",
    "10T04",
    "11T02",
    "12T02",
    "13T02",
  ]);
  assert.ok(first.items.every((i) => Date.parse(i.when) <= Date.parse(noon)));
  assert.doesNotMatch(JSON.stringify(first.items), /弹窗|不可当作|已作废/);
  assert.match(
    first.items.find((i) => i.title === "晨会" && !i.calendar.cancelled)!.text,
    /吴:青 wu@sample.invalid[\s\S]*分行合并/
  );
  const moved = first.items.find((i) => i.title === "已改期")!;
  assert.equal(moved.calendar.end, "2026-12-10T05:00:00.000Z");
  assert.equal(moved.when, "2026-12-08T01:10:00.000Z");
  const cancelled = first.items.find((i) => i.calendar.cancelled)!;
  assert.ok(cancelled.text.includes("已取消") && !cancelled.text.includes("分行合并"));
  await writeFile(config.location, wrap(cancel, master, old, change()));
  const second = await run();
  assert.equal(second.items.length, 0);
  assert.equal(second.unchanged.length, 6);
  await writeFile(config.location, wrap(master, cancel, change("13", 3)));
  const updated = await run();
  assert.equal(updated.items.length, 1);
  assert.equal(updated.items[0].object, moved.object);
  assert.equal(updated.items[0].origin, moved.origin);
  assert.notEqual(updated.items[0].version, moved.version);
  assert.equal(updated.items[0].calendar.start, "2026-12-10T05:00:00.000Z");
  await writeFile(config.location, raw);
  const stale = await run();
  assert.equal(stale.pages[0].complete, false);
  assert.match(stale.gaps.join(), /较旧修订/);
  assert.equal(stale.items.length, 0);
  assert.equal(stale.unchanged.length, 5);
  await writeFile(
    config.location,
    wrap("METHOD:CANCEL", event("weekly", "STATUS:CANCELLED", "SEQUENCE:9", "DTSTAMP:20261208T035900Z"))
  );
  const retired = await run();
  assert.equal(retired.items.length, 6);
  assert.ok(retired.items.every((i) => i.calendar.cancelled));
  assert.deepEqual(retired.items.map((i) => i.object).sort(), first.items.map((i) => i.object).sort());
  assert.doesNotMatch(JSON.stringify(retired.items), /吴:青|晨会|分行合并/);
  assert.equal(retired.pages[0].complete, false, "a change message alone cannot claim full coverage");
  await writeFile(config.location, wrap());
  const empty = await run();
  assert.equal(empty.pages[0].complete, true);
  assert.equal(empty.items.length, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM originals WHERE active=1").get()?.n, 0);
});

test("C recurrence honors DST, month end, weekly expansion, UNTIL, embedded timezone, all-day boundaries and finite COUNT", () => {
  const parse = (event: string, asOf: string) => {
    const { items, gaps } = parseCalendar(wrap(event), range(asOf));
    assert.deepEqual(gaps, []);
    return items.map((e) => [iso(e.start), iso(e.end)]);
  };
  const march = "2026-03-07T00:00:00Z";
  const starts = parse(
    event(
      "dst",
      "DTSTART;TZID=America/New_York:20260307T090000",
      "DURATION:PT1H30M",
      "RRULE:FREQ=DAILY;UNTIL=20260309T130000Z"
    ),
    march
  );
  assert.deepEqual(starts, [
    ["2026-03-07T14:00:00.000Z", "2026-03-07T15:30:00.000Z"],
    ["2026-03-08T13:00:00.000Z", "2026-03-08T14:30:00.000Z"],
    ["2026-03-09T13:00:00.000Z", "2026-03-09T14:30:00.000Z"],
  ]);
  const allday = parse(
    "X-WR-TIMEZONE:America/New_York\r\n" + event("all", "DTSTART;VALUE=DATE:20260308"),
    march
  );
  assert.deepEqual(allday, [["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]]);
  const zones = [
    "BEGIN:VTIMEZONE",
    "TZID:Demo/Branch",
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0530",
    "TZOFFSETTO:+0530",
    "END:STANDARD",
    "END:VTIMEZONE",
  ].join("\r\n");
  const custom = parse(
    zones + "\r\n" + event("custom", "DTSTART;TZID=Demo/Branch:20261208T120000", "DURATION:PT5M"),
    noon
  );
  assert.deepEqual(custom, [["2026-12-08T06:30:00.000Z", "2026-12-08T06:35:00.000Z"]]);
  const weekly = parse(
    event(
      "weekly",
      "DTSTART:20261130T020000Z",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;INTERVAL=2;COUNT=4;WKST=MO"
    ),
    noon
  );
  assert.deepEqual(
    weekly.map((e) => e[0].slice(5, 10)),
    ["11-30", "12-02", "12-04", "12-14"]
  );
  const monthly = parse(
    event("monthly", "DTSTART:20260130T020000Z", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"),
    noon
  );
  assert.deepEqual(
    monthly.map((e) => e[0].slice(5, 10)),
    ["11-30"]
  );
  assert.deepEqual(parse(event("expired", "DTSTART:20190101T090000Z", "RRULE:FREQ=DAILY;COUNT=3"), noon), []);
  assert.deepEqual(parse(event("previous", "DTSTART:20261108T030000Z", "DURATION:PT2H"), noon), [
    ["2026-11-08T03:00:00.000Z", "2026-11-08T05:00:00.000Z"],
  ]);
});

test("C future revisions never overwrite current truth. Partial listings avoid inventing times, private content or complete coverage", async (t) => {
  const config = feed(join(isolatedRoot(t), "scope.ics"));
  const asOf = "2026-12-08T04:00:00.000Z";
  const current = slot("invite", "SUMMARY:当前安排", revision);
  const future = slot("invite", "SUMMARY:未来修订", "DTSTAMP:20261208T040001Z", "SEQUENCE:2");
  const older = slot("known-late", "SUMMARY:尚未发生的行程", "LAST-MODIFIED:20241010T030000Z");
  const inaccessible = slot(
    "private",
    "SUMMARY:医疗预约",
    "CLASS:PRIVATE",
    "LOCATION:不应透露",
    "DESCRIPTION:不得泄露"
  );
  const bad = [
    event("invalid", "DTSTART:20261131T040000Z"),
    event("zone", "DTSTART;TZID=Demo/Unknown:20261208T090000"),
    slot("bad-rule", "RRULE:FREQ=SECONDLY;COUNT=9999999"),
    slot("ambiguous", "SUMMARY:冲突一"),
    slot("ambiguous", "SUMMARY:冲突二"),
  ];
  await writeFile(config.location, wrap(current, future, older, inaccessible, ...bad));
  const result = await list(config);
  assert.equal(result.items.length, 3);
  assert.equal(result.pages[0].complete, false);
  assert.equal(result.gaps.length, 2);
  assert.ok(result.items.some((i) => i.title === "当前安排"));
  assert.ok(result.items.some((i) => i.title === "尚未发生的行程" && i.when === asOf));
  assert.ok(result.items.some((i) => i.title === "忙碌"));
  assert.doesNotMatch(JSON.stringify(result), /冲突[一二]|未来修订|医疗预约|不应透露|不得泄露/);
  const later = await list(config, [], calendarBinding(config), iso(Date.parse(asOf) + 1000));
  assert.ok(later.items.some((i) => i.title === "未来修订"));
  const personal = { ...config, domainScope: "personal" as const };
  assert.notEqual(calendarBinding(personal).source, calendarBinding(config).source);
  const masked = await list(personal);
  assert.ok(masked.items.every((i) => i.title === "忙碌"));
  assert.doesNotMatch(JSON.stringify(masked), /当前安排|尚未发生的行程|医疗预约/);
  const exported = (stamp: string) => wrap(slot("same", revision, "DTSTAMP:" + stamp, "SUMMARY:固定修订"));
  await writeFile(config.location, exported("20261207T010000Z"));
  const listed = await list(config);
  await writeFile(config.location, exported("20261207T120000Z"));
  const again = await list(
    config,
    listed.items.map(({ object, stamp, version }) => ({ object, stamp, version, id: "known" }))
  );
  assert.deepEqual(
    again.unchanged,
    ["known"],
    "a fresh export time alone must not rewrite an existing revision"
  );
  assert.equal(again.items.length, 0);
  const old = calendarBinding(config);
  for (const clone of [
    { ...config, enabled: false },
    personal,
    { ...config, location: config.location + ".ics" },
    { ...config, id: "other" },
  ]) {
    await assert.rejects(list(clone, [], old), /授权|启用/);
  }
  await assert.rejects(list(config, [], old, noon, AbortSignal.abort()), /abort/i);
  const linked = { ...config, location: config.location + ".linked.ics" };
  let symlinkCreated = false;
  try {
    await symlink(config.location, linked.location);
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  if (symlinkCreated) {
    await assert.rejects(list(linked), /日历未读完/);
  }
  await link(config.location, config.location + ".hard.ics");
  await assert.rejects(list(config), /日历未读完/);
});

test("C actual loopback subscription is scoped, paginated, cancellation-aware and rejects redirects, partial and oversized responses", async (t) => {
  const requests: string[] = [];
  let ready!: () => void;
  const stalled = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const server = createServer((req, res) => {
    const route = req.url!.split("?")[0];
    requests.push(route);
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    if (route === "/follow") {
      res.writeHead(302, { Location: "/trap" });
      res.end();
      return;
    }
    if (route === "/truncated") {
      res.writeHead(206);
      res.end(wrap());
      return;
    }
    if (route === "/invalid") {
      res.end("BEGIN:VCALENDAR\r\n");
      return;
    }
    if (route === "/large") {
      res.write("BEGIN:VCALENDAR\r\n");
      res.end("x".repeat(4 * 1024 * 1024));
      return;
    }
    if (route === "/wait") {
      res.write("BEGIN:VCALENDAR\r\n");
      ready();
      return;
    }
    if (route === "/closed") {
      res.destroy();
      return;
    }
    const bytes = Buffer.from(
      wrap(...Array.from({ length: 34 }, (_, n) => slot("meeting-" + n, "SUMMARY:公司日程 " + n)))
    );
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" });
    res.write(bytes.subarray(0, bytes.length - 20));
    res.end(bytes.subarray(bytes.length - 20));
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const at = (path: string): CalendarFeedConfig => ({
    ...feed("http://127.0.0.1:" + addr.port + path + "?token=SECRET"),
    sourceKind: "ics_url",
  });
  const config = at("/agenda");
  const loaded = await list(config);
  assert.equal(loaded.items.length, 34);
  assert.deepEqual(
    loaded.pages.map((p) => p.items.length),
    [16, 16, 2]
  );
  assert.equal(loaded.pages[0].next, loaded.pages[1].cursor);
  assert.equal(loaded.pages.at(-1)?.complete, true);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify([calendarBinding(config), loaded]), /SECRET|127\.0\.0\.1|token/);
  for (const route of ["/follow", "/truncated", "/invalid", "/large", "/closed"]) {
    await assert.rejects(list(at(route)), (e) => /日历未读完/.test(String(e)) && !/SECRET/.test(String(e)));
  }
  assert.ok(!requests.includes("/trap"));
  for (const url of [
    "http://calendar.invalid/a",
    "https://me:pass@calendar.invalid/private",
    "file:///a.ics",
  ]) {
    assert.throws(() => calendarBinding({ ...config, location: url }), /HTTPS/);
  }
  const controller = new AbortController();
  const pending = list(at("/wait"), [], calendarBinding(at("/wait")), noon, controller.signal);
  await stalled;
  controller.abort();
  await assert.rejects(pending, /abort/i);
});

test("C system calendar checks pre-existing permission before opening EventKit. Simulated bridge only, no real provider", () => {
  let opened = false;
  const mock = {
    ObjC: { import() {} },
    $: {
      EKEntityTypeEvent: 0,
      EKEventStore: {
        authorizationStatusForEntityType: () => 0,
        get alloc() {
          opened = true;
          throw new Error("must not open");
        },
      },
    },
  };
  assert.equal(runInNewContext(eventKitReader + "\nrun([])", mock), "permission");
  assert.equal(opened, false);
  const field = (value: string) => ({ value, isNil: () => false });
  const books = [{ title: field("团队活动"), calendarIdentifier: field("private1") }];
  let reads = 0;
  const eventStore = {
    calendarsForEntityType: () => ({ count: books.length, objectAtIndex: (i: number) => books[i] }),
    predicateForEventsWithStartDateEndDateCalendars(
      from: number,
      until: number,
      calendar: (typeof books)[number]
    ) {
      assert.equal(from, range(noon).from / 1000);
      assert.equal(until, range(noon).until / 1000);
      assert.equal(calendar, books[1]);
      reads++;
      return calendar;
    },
    eventsMatchingPredicate: () => ({ count: 0, isNil: () => false }),
  };
  const kit = {
    args: [JSON.stringify({ name: "团队", ...range(noon) })],
    ObjC: { import() {}, unwrap: (f: { value: string }) => f.value },
    $: {
      EKEntityTypeEvent: 0,
      EKEventStore: { authorizationStatusForEntityType: () => 3, alloc: { init: eventStore } },
      NSDate: { dateWithTimeIntervalSince1970: (n: number) => n },
      NSArray: { arrayWithObject: (v: unknown) => v },
    },
  };
  const snapshot = () => runInNewContext(eventKitReader + "\nrun(args)", kit);
  assert.equal(snapshot(), "ambiguous");
  assert.equal(reads, 0, "a containing name is not an exact name");
  books.push({ title: field("团队"), calendarIdentifier: field("authorized") });
  const snapParsed = JSON.parse(snapshot()) as { calendar: string; title?: string; rows: unknown[] };
  assert.equal(snapParsed.calendar, "authorized");
  assert.equal(snapParsed.title, "团队");
  assert.deepEqual(snapParsed.rows, []);
  books.push({ title: field("团队"), calendarIdentifier: field("duplicate") });
  assert.equal(snapshot(), "ambiguous");
  assert.equal(reads, 1, "duplicate labels must not reselect an arbitrary account");
  assert.doesNotMatch(eventKitReader, /requestAccess|requestFullAccess|requestWrite|saveEvent|removeEvent/);
  assert.throws(() => macSnapshot("permission", range(noon)), /未请求新权限/);
  assert.throws(() => macSnapshot("ambiguous", range(noon)), /唯一同名/);
  const calendar = { ...feed(""), sourceKind: "macos_calendar" as const };
  assert.throws(() => calendarBinding(calendar), /完整日历名称/);
  const event = {
    uid: "event",
    occurrence: Date.parse(noon),
    start: Date.parse(noon),
    end: Date.parse(noon) + 3600000,
    changed: Date.parse(noon) - 1,
    cancelled: false,
    allDay: false,
    tentative: false,
    free: false,
    title: "开会",
    description: "预算",
    location: "上海",
  };
  const data = {
    calendar: "old",
    rows: [
      event,
      { ...event, occurrence: event.occurrence + dayMs, start: event.start + dayMs, end: event.end + dayMs },
    ],
  };
  const parsed = macSnapshot(JSON.stringify(data), range(noon));
  assert.equal(parsed.items.length, 2);
  assert.notEqual(parsed.items[0].instance, parsed.items[1].instance);
  assert.throws(
    () => macSnapshot(JSON.stringify({ ...data, rows: [{ ...event, end: event.start - 1 }] }), range(noon)),
    /时段无效/
  );
});
