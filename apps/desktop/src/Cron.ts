import { CronExpressionParser } from "cron-parser";

const RANGES = [
  [0, 59, "分钟"],
  [0, 23, "小时"],
  [1, 31, "日期"],
  [1, 12, "月份"],
  [0, 7, "星期"],
] as const;

export function validateCronExpression(expression: string): { valid: boolean; error?: string } {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    return { valid: false, error: "Cron 必须为 5 段（分 时 日 月 周），例如 0 9 * * 1-5" };
  for (const [index, field] of fields.entries()) {
    const [min, max, label] = RANGES[index];
    for (const part of field.split(",")) {
      const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/([1-9]\d*))?$/.exec(part);
      const start = match?.[2] === undefined ? min : Number(match[2]);
      const end = match?.[3] === undefined ? max : Number(match[3]);
      const step = Number(match?.[4] ?? 1);
      if (!match || start < min || start > end || end > max || !Number.isSafeInteger(step)) {
        return { valid: false, error: `${label}字段「${field}」格式或范围无效（${min}–${max}）` };
      }
    }
  }
  try {
    CronExpressionParser.parse(expression);
    return { valid: true };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function latestCronSlot(
  expression: string,
  now: Date,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): string | null {
  if (!validateCronExpression(expression).valid) return null;
  const minute = Math.floor(now.getTime() / 60_000) * 60_000;
  try {
    const iterator = CronExpressionParser.parse(expression, {
      currentDate: new Date(minute + 60_000),
      tz: timeZone,
    });
    return new Date(iterator.prev().getTime()).toISOString();
  } catch {
    return null;
  }
}

export function nextCronSlot(
  expression: string,
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): string | null {
  if (!validateCronExpression(expression).valid) return null;
  try {
    const iterator = CronExpressionParser.parse(expression, { currentDate: now, tz: timeZone });
    return new Date(iterator.next().getTime()).toISOString();
  } catch {
    return null;
  }
}
