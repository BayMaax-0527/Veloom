import { check, hash } from "../../../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../../../packages/context-loom/src/core/WindowAging.js";
import { calendarClock } from "./CalendarSense.js";
import { type Civil, type Clock, type Range, type Budget, civil, expand } from "./CoreCalendarRecurrence.js";

type Field = { value: string; zone?: string; params: string };
type Fields = Map<string, Field[]>;
interface Row {
  fields: Fields;
  sequence: number;
  changed: number;
  observed: number;
  status: string;
  start?: Civil;
  instance?: Civil;
}
export type CalendarRemoval = { uid: string; sequence: number; changed: number };
export interface CalendarInstance {
  uid: string;
  instance: string;
  start: number;
  end: number;
  sequence: number;
  changed: number;
  cancelled: boolean;
  tentative: boolean;
  free: boolean;
  allDay: boolean;
  civilDate?: { first: string; last: string; zone: string };
  private: boolean;
  title: string;
  location: string;
  description: string;
  attendees: string[];
  organizer: string;
}

function one(fields: Fields, name: string) {
  const list = fields.get(name) ?? [];
  check(list.length <= 1, "日历关键字段重复");
  return list[0] as Field | undefined;
}
function unescapeIcs(value = "") {
  return value.replace(/\\([nN,;\\])/g, (_, char: string) => (/[nN]/.test(char) ? "\n" : char)).trim();
}
function add(fields: Fields, line: string) {
  let pos = 0,
    quoted = false;
  for (; pos < line.length; ++pos) {
    if (line[pos] === '"') quoted = !quoted;
    if (!quoted && line[pos] === ":") break;
  }
  check(!quoted && pos > 0 && pos < line.length, "日历字段不完整");
  const header = line.slice(0, pos);
  const name = header.split(";", 1)[0].toUpperCase();
  const params = header.slice(name.length);
  const zone = /;TZID=(?:"([^"]+)"|([^;]+))/i.exec(params);
  const val = { value: line.slice(pos + 1).trim(), params, zone: zone?.[1] ?? zone?.[2] };
  const list = fields.get(name) ?? [];
  check(list.length < 512, "日历字段超限");
  list.push(val);
  fields.set(name, list);
}

function components(unfolded: string) {
  const root: Fields = new Map(),
    records: Fields[] = [],
    stack: string[] = [];
  let closed = false,
    zones = 0,
    zoneLines = 0;
  const lines = unfolded.split(/\r?\n/);
  check(lines.length < 100000 && !unfolded.includes("\0"), "日历过大或内容无效");
  for (const line of lines) {
    if (!line.trim()) continue;
    check(!closed && line.length <= 65536 && !line.includes("\r"), "日历列举不完整");
    const mark = /^(BEGIN|END):([\w-]+)$/i.exec(line.trim());
    if (mark) {
      const name = mark[2].toUpperCase();
      if (mark[1].toUpperCase() === "END") {
        check(stack.pop() === name, "日历结构不完整");
        if (stack.length === 0) closed = true;
      } else {
        check(stack.length < 8 && (stack.length > 0 || name === "VCALENDAR"), "日历结构不受支持");
        if (name === "VTIMEZONE") check(stack.length === 1 && ++zones <= 32, "时区定义过多");
        if (name === "VEVENT") {
          check(stack.length === 1 && records.length < 5000, "日历实例超出本轮上限");
          records.push(new Map());
        }
        stack.push(name);
      }
    } else if (stack.length === 1) add(root, line);
    else if (stack.length === 2 && stack[1] === "VEVENT") add(records.at(-1)!, line);
    else if (stack[1] === "VTIMEZONE") {
      check(++zoneLines <= 2000 && line.length <= 2048, "时区规则过大");
    } else check(stack.length > 0, "缺少日历标记");
  }
  check(closed && !stack.length, "未读到日历结束标记");
  const method = one(root, "METHOD")?.value.toUpperCase() || "";
  check(["", "PUBLISH", "REQUEST", "CANCEL"].includes(method), "此文件不是日历清单或行程更新");
  return { records, method, zone: one(root, "X-WR-TIMEZONE")?.value || "" };
}

function readDate(field: Field, defaultZone: string, clock: Clock) {
  check(
    !/;RANGE=|;VALUE=PERIOD/i.test(field.params) && !(field.zone && field.value.endsWith("Z")),
    "日程例外或时区格式不受支持"
  );
  const result = civil(field.value, field.zone ?? defaultZone, clock);
  check(!/;VALUE=DATE(?:;|$)/i.test(field.params) || result.allDay, "日历日期类型不一致");
  return result;
}

function row(fields: Fields, zone: string, method: string, clock: Clock): Row {
  const sequence = one(fields, "SEQUENCE")?.value || "0";
  check(/^\d{1,10}$/.test(sequence) && !fields.has("EXRULE"), "日程序号或排除规则无效");
  // A subscription export may mint a fresh DTSTAMP for every download. LAST-MODIFIED
  // is the authoritative content revision when supplied, so that export alone is not a rewrite.
  const stamps = ["LAST-MODIFIED", "DTSTAMP", "CREATED"].map((field) => {
    const value = one(fields, field);
    if (!value) return 0;
    check(value.value.endsWith("Z"), "缺少可信的日程修订时区");
    return readDate(value, "UTC", clock).at;
  });
  const changed = stamps.find(Boolean) ?? 0;
  const contentStamps = [stamps[0], stamps[2]].filter(Boolean);
  const observed = contentStamps.length ? Math.max(...contentStamps) : stamps[1];
  const dt = one(fields, "DTSTART"),
    instance = one(fields, "RECURRENCE-ID");
  const status = method === "CANCEL" ? "CANCELLED" : (one(fields, "STATUS")?.value.toUpperCase() ?? "");
  check(
    ["", "CONFIRMED", "TENTATIVE", "CANCELLED"].includes(status) && (dt || status === "CANCELLED"),
    "缺少有效的日程起始时间"
  );
  return {
    fields,
    sequence: Number(sequence),
    changed,
    observed,
    status,
    start: dt && readDate(dt, zone, clock),
    instance: instance && readDate(instance, zone, clock),
  };
}

function latest(list: Row[]) {
  list.sort((a, b) => b.sequence - a.sequence || b.changed - a.changed);
  const [first, second] = list;
  if (second && first.sequence === second.sequence && first.changed === second.changed) {
    const fingerprint = (row: Row) => hash(Object.fromEntries(row.fields));
    check(
      list.every(
        (r) =>
          r.sequence !== first.sequence ||
          r.changed !== first.changed ||
          fingerprint(r) === fingerprint(first)
      ),
      "同一日程版本互相矛盾"
    );
  }
  return first;
}

type Duration = { days: number; elapsed: number };
function duration(row: Row, clock: Clock, fallback: Duration = { days: 0, elapsed: 0 }): Duration {
  const dt = row.start;
  if (!dt) return fallback;
  const finish = one(row.fields, "DTEND"),
    value = one(row.fields, "DURATION")?.value;
  check(!(finish && value), "日程结束时间冲突");
  if (finish) {
    const end = readDate(finish, dt.zone, clock);
    check(end.allDay === dt.allDay && end.at >= dt.at, "日程时段不完整");
    return dt.allDay
      ? { days: (end.wall - dt.wall) / dayMs, elapsed: 0 }
      : { days: 0, elapsed: end.at - dt.at };
  }
  if (value) {
    const m = /^P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(value);
    check(m, "日程时长不受支持");
    const [weeks, days, hours, minutes, seconds] = m.slice(1).map((s) => Number(s || 0));
    const elapsed = ((hours * 60 + minutes) * 60 + seconds) * 1000;
    check(!dt.allDay || !elapsed, "全天日程时长不符");
    return { days: days + weeks * 7, elapsed };
  }
  if (fallback.days || fallback.elapsed) return fallback;
  return { days: dt.allDay ? 1 : 0, elapsed: 0 };
}

function series(
  uid: string,
  rows: Row[],
  clock: Clock,
  range: Range,
  budget: Budget,
  removed: CalendarRemoval[]
) {
  const masterRows = rows.filter((r) => !r.instance);
  const main = masterRows.length ? latest(masterRows) : undefined;
  if (main?.status === "CANCELLED") removed.push({ uid, sequence: main.sequence, changed: main.changed });
  const base = main?.start ? main : masterRows.find((r) => r.start);
  const overrides = new Map<number, Row[]>();
  for (const r of rows)
    if (r.instance) {
      check(!r.fields.has("RRULE") && !r.fields.has("RDATE"), "实例范围无法定位");
      const set = overrides.get(r.instance.at) ?? [];
      set.push(r);
      overrides.set(r.instance.at, set);
    }
  const span = base ? duration(base, clock) : { days: 0, elapsed: 0 };
  const elapsed = span.days * dayMs + span.elapsed;
  check(elapsed >= 0 && elapsed <= 366 * dayMs, "日程跨度不受支持");
  const seen = new Set<number>();
  const out: CalendarInstance[] = [];
  const put = (instance: string, appearance: Civil, owner: Row) => {
    const len = owner === main ? span : duration(owner, clock, span);
    const start = appearance.at;
    const end = (len.days ? clock(appearance.wall + len.days * dayMs, appearance.zone) : start) + len.elapsed;
    check(end >= start && end - start <= 367 * dayMs, "日程时段超出范围");
    if (start >= range.until || (end <= range.from && start < range.from)) return;
    const value = (name: string) =>
      unescapeIcs((one(owner.fields, name) ?? (base && one(base.fields, name)))?.value);
    const attendees = (owner.fields.get("ATTENDEE") ?? base?.fields.get("ATTENDEE") ?? [])
      .map((v) =>
        unescapeIcs(
          (/;CN=(?:"([^"]+)"|([^;]+))/i.exec(v.params)?.slice(1).find(Boolean) || "") +
            " " +
            v.value.replace(/^mailto:/i, "")
        )
      )
      .filter(Boolean)
      .sort();
    const status = owner.status || main?.status;
    const cancelled = status === "CANCELLED" || main?.status === "CANCELLED";
    const free =
      value("TRANSP").toUpperCase() === "TRANSPARENT" ||
      value("X-MICROSOFT-CDO-BUSYSTATUS").toUpperCase() === "FREE";
    const item: CalendarInstance = {
      uid,
      instance,
      start,
      end,
      sequence: Math.max(main?.sequence ?? 0, owner.sequence),
      changed: Math.max(main?.changed ?? 0, owner.changed),
      cancelled,
      allDay: appearance.allDay,
      ...(appearance.allDay
        ? {
            civilDate: {
              first: new Date(appearance.wall).toISOString().slice(0, 10),
              last: new Date(appearance.wall + Math.max(0, len.days - 1) * dayMs).toISOString().slice(0, 10),
              zone: appearance.zone || Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          }
        : {}),
      free,
      tentative: status === "TENTATIVE" || value("X-MICROSOFT-CDO-BUSYSTATUS").toUpperCase() === "TENTATIVE",
      private: /^(PRIVATE|CONFIDENTIAL)$/i.test(value("CLASS")),
      title: value("SUMMARY") || "未命名日程",
      description: value("DESCRIPTION"),
      location: value("LOCATION"),
      attendees,
      organizer: value("ORGANIZER").replace(/^mailto:/i, ""),
    };
    check(
      item.title.length <= 1000 &&
        item.description.length + attendees.join().length + item.location.length + item.organizer.length <=
          24000,
      "单场日程超出本轮读取上限"
    );
    out.push(item);
  };
  if (base?.start && main) {
    const seed = base.start;
    const rule = one(base.fields, "RRULE")?.value || "";
    const repeated = !!rule || base.fields.has("RDATE") || !!overrides.size;
    const dates = (name: string) =>
      (base.fields.get(name) ?? []).flatMap((f) =>
        f.value.split(",").map((value) => {
          check(--budget.instances >= 0, "日程例外超出本轮上限");
          const d = readDate({ ...f, value }, seed.zone, clock);
          check(d.allDay === seed.allDay, "日程例外日期类型不符");
          return d;
        })
      );
    const skip = new Set(dates("EXDATE").map((d) => d.at));
    for (const d of [...expand(seed, rule, clock, range, elapsed, budget), ...dates("RDATE")]) {
      if (seen.has(d.at) || skip.has(d.at) || overrides.has(d.at)) continue;
      seen.add(d.at);
      put(repeated ? String(d.at) : "single", d, main);
    }
  }
  for (const [original, list] of overrides) {
    const winner = latest(list);
    const appearance = winner.start ?? winner.instance!;
    put(String(original), appearance, winner);
  }
  return out;
}

export function parseCalendar(text: string, range: Range) {
  const unfolded = text.replace(/^\uFEFF/, "").replace(/\r?\n[ \t]/g, "");
  const { records, zone, method } = components(unfolded);
  const clock = calendarClock(unfolded);
  const groups = new Map<string, Row[]>();
  const bad = new Set<string>();
  const gaps = new Set<string>();
  if (method === "CANCEL" || method === "REQUEST") gaps.add("仅收到单次日程更新，无法确认完整日历");
  for (const fields of records) {
    let uid = "";
    try {
      uid = one(fields, "UID")?.value ?? "";
      check(uid && uid.length <= 1024, "日程缺少标识");
      const record = row(fields, zone, method, clock);
      if (record.observed > range.asOf) continue;
      const list = groups.get(uid) ?? [];
      list.push(record);
      groups.set(uid, list);
    } catch {
      if (uid) bad.add(uid);
      gaps.add("部分日程的标识、时区或修订时间无法核实");
    }
  }
  const budget = { days: 120000, instances: 4096 };
  const items: CalendarInstance[] = [],
    removed: CalendarRemoval[] = [];
  for (const [uid, records] of groups) {
    if (bad.has(uid)) continue;
    try {
      const changes: CalendarRemoval[] = [];
      const events = series(uid, records, clock, range, budget, changes);
      removed.push(...changes);
      if (items.length + events.length > 2000) {
        gaps.add("本轮日程超出实例上限");
        break;
      }
      items.push(...events);
    } catch {
      gaps.add("部分日程的版本、时段或重复规则无法完整核实");
    }
  }
  return { items, gaps: [...gaps], removed };
}
