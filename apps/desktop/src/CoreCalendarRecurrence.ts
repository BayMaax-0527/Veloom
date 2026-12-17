import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../../../packages/context-loom/src/core/WindowAging.js";

export interface Civil {
  wall: number;
  zone: string;
  at: number;
  allDay: boolean;
}
export type Clock = (wall: number, zone: string) => number;
export type Range = { from: number; until: number; asOf: number };
export interface Budget {
  days: number;
  instances: number;
}

export function civil(value: string, zone: string, clock: Clock): Civil {
  const parts = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  check(parts, "日历日期格式不受支持");
  const [year, month, day, hours, minutes, seconds] = parts.slice(1, 7).map((t) => Number(t || 0));
  check(
    year >= 1600 &&
      year < 9999 &&
      month &&
      month <= 12 &&
      day &&
      day <= new Date(Date.UTC(year, month, 0)).getUTCDate() &&
      hours < 24 &&
      minutes < 60 &&
      seconds < 60,
    "无效的日历时间"
  );
  const wall = Date.UTC(year, month - 1, day, hours, minutes, seconds);
  if (parts[7]) zone = "UTC";
  return { wall, zone, at: clock(wall, zone), allDay: !parts[4] };
}

const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const ruleParts = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "WKST",
  "BYDAY",
  "BYMONTH",
  "BYMONTHDAY",
  "BYSETPOS",
]);
function numbers(input: string | undefined, max: number, signed: boolean) {
  if (input === undefined) return [];
  const values = input.split(",").map((v) => (/^[+-]?\d+$/.test(v) ? Number(v) : 0));
  check(
    values.length <= max * 2 && values.every((v) => v && Math.abs(v) <= max && (signed || v > 0)),
    "重复日程序号无效"
  );
  return values;
}
function parseRule(raw: string, start: Civil, clock: Clock) {
  const rule: Record<string, string> = Object.create(null);
  for (const pair of raw.toUpperCase().split(";")) {
    const [key, value, ...rest] = pair.split("=");
    check(value && !rest.length && ruleParts.has(key) && !rule[key], "重复规则不受支持");
    rule[key] = value;
  }
  const frequency = rule.FREQ;
  check(
    ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(frequency) && !(rule.COUNT && rule.UNTIL),
    "重复日程频率或截止条件不受支持"
  );
  const interval = Number(rule.INTERVAL || 1);
  const count = Number(rule.COUNT || Infinity);
  check(
    Number.isSafeInteger(interval) &&
      interval > 0 &&
      (!rule.COUNT || (Number.isSafeInteger(count) && count > 0)),
    "重复日程次数或间隔无效"
  );
  const until = rule.UNTIL ? civil(rule.UNTIL, start.zone, clock) : undefined;
  check(!until || until.allDay === start.allDay, "重复日程的截止日期类型不一致");
  const first = rule.WKST ? days.indexOf(rule.WKST) : 1;
  check(first >= 0, "星期起点无效");
  const months = numbers(rule.BYMONTH, 12, false);
  const monthDays = numbers(rule.BYMONTHDAY, 31, true);
  const positions = numbers(rule.BYSETPOS, 31, true);
  const weekdays = rule.BYDAY
    ? rule.BYDAY.split(",").map((raw) => {
        const part = /^([+-]?[1-5])?(SU|MO|TU|WE|TH|FR|SA)$/.exec(raw);
        check(
          part && (!part[1] || frequency === "MONTHLY" || (frequency === "YEARLY" && months.length)),
          "重复星期序号不受支持"
        );
        return { day: days.indexOf(part[2]), ordinal: Number(part[1] || 0) };
      })
    : [];
  check(
    weekdays.length <= 35 &&
      !(frequency === "WEEKLY" && monthDays.length) &&
      (!positions.length || (frequency === "MONTHLY" && (weekdays.length || monthDays.length))),
    "重复组合不受支持"
  );
  return {
    frequency,
    interval,
    count,
    first,
    months,
    monthDays,
    weekdays,
    positions,
    until: until?.at ?? Infinity,
  };
}

/** Walk civil dates (not elapsed UTC days), so a 09:00 weekly meeting stays at 09:00 across DST. */
export function expand(
  start: Civil,
  rule: string,
  clock: Clock,
  range: Range,
  duration: number,
  budget: Budget
) {
  if (!rule) return [start];
  const { frequency, interval, count, first, months, monthDays, weekdays, positions, until } = parseRule(
    rule,
    start,
    clock
  );
  const seed = new Date(start.wall);
  const offset = (seed.getUTCDay() - first + 7) % 7;
  const minWall = range.from - Math.max(0, duration) - 2 * dayMs;
  const lastWall = Math.min(range.until, until) + 2 * dayMs;
  const candidates: Civil[] = [];
  let seen = 0;
  // A finite COUNT may be exhausted before this window. Never restart it at the lower bound.
  const lower = Number.isFinite(count) ? 0 : Math.max(0, Math.floor((minWall - start.wall) / dayMs));
  let positionMonth = -1,
    selectedDays: number[] = [];
  for (let index = lower; index * dayMs + start.wall <= lastWall && seen < count; index++) {
    check(--budget.days >= 0, "重复日程达到计算上限");
    const wall = index * dayMs + start.wall;
    const current = new Date(wall);
    const month = current.getUTCMonth() + 1,
      date = current.getUTCDate(),
      year = current.getUTCFullYear();
    const monthCount = (year - seed.getUTCFullYear()) * 12 + month - 1 - seed.getUTCMonth();
    const period =
      frequency === "DAILY"
        ? index
        : frequency === "WEEKLY"
          ? Math.floor((index + offset) / 7)
          : frequency === "MONTHLY"
            ? monthCount
            : year - seed.getUTCFullYear();
    if (period % interval || (months.length && !months.includes(month))) continue;
    if (
      frequency === "YEARLY" &&
      !months.length &&
      !weekdays.length &&
      !monthDays.length &&
      month !== seed.getUTCMonth() + 1
    )
      continue;
    if (!weekdays.length && !monthDays.length) {
      if (frequency === "WEEKLY" && current.getUTCDay() !== seed.getUTCDay()) continue;
      if (["MONTHLY", "YEARLY"].includes(frequency) && date !== seed.getUTCDate()) continue;
    }
    const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const match = (d: number) => {
      if (monthDays.length && !monthDays.includes(d) && !monthDays.includes(d - length - 1)) return false;
      const dow = (current.getUTCDay() + d - date + 35) % 7;
      return (
        !weekdays.length ||
        weekdays.some(
          (w) =>
            w.day === dow &&
            (!w.ordinal ||
              (w.ordinal > 0
                ? Math.ceil(d / 7) === w.ordinal
                : -Math.ceil((length - d + 1) / 7) === w.ordinal))
        )
      );
    };
    if (!match(date)) continue;
    if (positions.length) {
      if (positionMonth !== monthCount) {
        positionMonth = monthCount;
        const pool = Array.from({ length }, (_, n) => n + 1).filter(match);
        selectedDays = positions.map((p) => pool[p > 0 ? p - 1 : pool.length + p]);
      }
      if (!selectedDays.includes(date)) continue;
    }
    seen++;
    if (wall < minWall) continue;
    check(--budget.instances >= 0, "重复日程超出本轮实例上限");
    const at = clock(wall, start.zone);
    if (at <= until && at < range.until) candidates.push({ ...start, wall, at });
  }
  return candidates;
}
