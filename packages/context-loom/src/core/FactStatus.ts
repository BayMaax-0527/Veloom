import { check, date } from "./Contracts.js";
import type { Observation } from "./Evidence.js";

import { uncertain } from "../../../shared/src/LoomEvidence.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}
export { uncertain };
const APPOINTMENT_TERMS = ["任命", "上任", "履新", "接替", "就任", "出任"] as const;
const relativeYears: Record<string, number> = { 明年: 1, 次年: 1, 来年: 1, 后年: 2, 今年: 0 };

// A quoted "3月12日" can be a strict substring of "次年3月12日". Restore the
// adjacent qualifier, never a year taken from an unrelated sentence or receipt time.
function effectiveText(f: Observation) {
  const { effective, quote } = f.claim;
  if (!effective || !quote.includes(effective)) return quote;
  const left = quote.slice(0, quote.indexOf(effective));
  const adjacent = left.match(/(?:明年|次年|后年|来年|今年|\d{4}年|下个?月)\s*$/);
  return (adjacent?.[0] ?? "") + effective;
}

export function future(f: Observation, at: string) {
  const source = effectiveText(f).normalize("NFKC").replace(/\s+/g, "");
  const offset = 8 * 3600000;
  const ref = new Date(date(f.original.when) + offset);
  const now = date(at) + offset;
  const year = ref.getUTCFullYear(),
    month = ref.getUTCMonth(),
    day = ref.getUTCDate();
  const match = source.match(
    /(?:(\d{4})[年/-]|(明年|次年|后年|来年|今年))?(\d{1,2})[月/-](\d{1,2})(?:日|号)?/
  );
  if (match) {
    const y = match[1] ? +match[1] : year + (relativeYears[match[2]] ?? 0);
    const target = new Date(Date.UTC(y, +match[3] - 1, +match[4]));
    if (
      target.getUTCFullYear() !== y ||
      target.getUTCMonth() !== +match[3] - 1 ||
      target.getUTCDate() !== +match[4]
    )
      return true;
    return now < target.getTime();
  }
  const relative = source.match(/(明年|次年|后年|来年)(?:(\d{1,2})月)?/);
  if (relative)
    return now < Date.UTC(year + relativeYears[relative[1]], relative[2] ? +relative[2] - 1 : 0, 1);
  if (source.includes("下季度")) return now < Date.UTC(year, 3 * (Math.floor(month / 3) + 1), 1);
  const nextMonth = source.match(/下个?月(?:(\d{1,2})[日号])?/);
  if (nextMonth) return now < Date.UTC(year, month + 1, nextMonth[1] ? +nextMonth[1] : 1);
  const nextWeek = source.match(/下(?:个)?(?:周|星期)([一二三四五六日天])?/);
  if (nextWeek) {
    const dow = nextWeek[1] ? Math.min(6, "一二三四五六日天".indexOf(nextWeek[1])) : 0;
    return now < Date.UTC(year, month, day + 7 - ((ref.getUTCDay() + 6) % 7) + dow);
  }
  if (includesAnyTerm(source, ["明日", "明天", "次日", "翌日"])) return now < Date.UTC(year, month, day + 1);
  return includesAnyTerm(source, ["后续生效", "生效时间另行"]);
}

export function disposition(f: Observation, at: string) {
  const { kind, quote } = f.claim;
  if (
    kind === "idea" ||
    kind === "open" ||
    (["appointment", "decision", "change", "correction", "result"].includes(kind) && uncertain.test(quote))
  )
    return "待核";
  if ((kind === "appointment" || includesAnyTerm(quote, APPOINTMENT_TERMS)) && future(f, at))
    return "尚未生效";
  return "原文";
}

/** A statement in prose is just as consequential as a revision edge. Keep draft
 * appointments and formally issued future changes available as qualified context. */
export function checkAppointment(text: string, facts: Observation[], at: string) {
  const roles = facts.filter(
    (f) => f.claim.kind === "appointment" || includesAnyTerm(f.claim.quote, APPOINTMENT_TERMS)
  );
  if (!roles.length) return;
  for (const clause of text.split(/[，。；！？\n]/)) {
    if (
      !/已(?:经)?(?:正式)?(?:接替|履新|就任|担任|出任|上任|生效)|现任|目前(?:由|是|为|担任)|现由|(?:任命|变更)(?:即时|即日)生效/.test(
        clause
      )
    )
      continue;
    if (
      includesAnyTerm(clause, [
        "尚未",
        "是否",
        "能否",
        "未见",
        "未发现",
        "没有",
        "无法确认",
        "不能证明",
        "不能说明",
        "不代表",
        "有无",
        "如果",
        "并未",
      ])
    )
      continue;
    const named = roles.filter((f) =>
      [f.claim.value, f.claim.subject].some((token) => token.length >= 2 && clause.includes(token))
    );
    const from = named.length ? named : roles;
    check(
      from.some(
        (f) =>
          disposition(f, at) === "原文" &&
          !uncertain.test(f.claim.quote) &&
          !["request", "idea", "open"].includes(f.claim.kind)
      ),
      "任命未定或尚未生效，不能更新现任"
    );
  }
}
