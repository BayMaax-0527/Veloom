import { followUpExpectationSchema } from "@veloom/shared/LoomFollowUp.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import { z } from "zod";
import { sensitivity } from "./LoomDecisions.js";

const text = z.string().trim().min(1).max(6000);
const tiny = z.string().min(1).max(150);
const cellScalar = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]);

const adviceOption = z.object({
  id: tiny,
  title: text,
  pros: text.nullish(),
  risk: text.nullish(),
  recommended: z.boolean().nullish(),
});

const advice = z.object({
  summary: text.nullish(),
  steps: z.array(text).max(15).nullish(),
  unknowns: z.array(text).max(12).nullish(),
  options: z.array(adviceOption).max(8).nullish(),
});

export const preparedFilePlanSchema = z.object({
  id: tiny.nullish(),
  title: tiny.nullish(),
  optionId: tiny.nullish(),
  fileRef: tiny,
  intent: z.discriminatedUnion("op", [
    z.object({ op: z.literal("move_detail"), rowRef: tiny, destinationSheet: tiny }),
    z.object({
      op: z.literal("update_cells"),
      sheet: tiny,
      rowRef: tiny,
      edits: z
        .array(
          z.object({
            columnHeader: tiny,
            beforeValue: cellScalar,
            afterValue: cellScalar,
          })
        )
        .min(1)
        .max(16),
    }),
    z.object({
      op: z.literal("append_detail_row"),
      sheet: tiny,
      values: z.array(cellScalar).min(1).max(256),
    }),
    z.object({
      op: z.literal("replace_text"),
      before: z.string().min(1).max(4000),
      after: z.string().max(4000),
    }),
    z.object({
      op: z.literal("replace_hunks"),
      hunks: z
        .array(
          z.object({
            before: z.string().min(1).max(4000),
            after: z.string().max(4000),
          })
        )
        .min(1)
        .max(8),
    }),
  ]),
});

export const preparedReplySchema = z.object({
  id: tiny.nullish(),
  sourceRef: tiny,
  bodyText: text,
  subject: z.string().max(400).nullish(),
  cc: z.array(z.string()).max(10).nullish(),
  attachmentRefs: z.array(tiny).max(10).nullish(),
  followUpExpectation: followUpExpectationSchema.nullish(),
  taskMeta: z
    .object({
      assignee: z.string().trim().max(128).nullish(),
      dueAt: z.string().trim().max(64).nullish(),
      tasklist: z.string().trim().max(128).nullish(),
    })
    .nullish(),
});

const eventDate = z.union([
  z.iso.datetime({ offset: true }).transform((s) => Date.parse(s)),
  z.number().int().positive().max(8640000000000000),
]);

export const preparedEventSchema = z
  .object({
    id: tiny.nullish(),
    title: text,
    startAt: eventDate,
    endAt: eventDate,
    allDay: z.boolean().nullish(),
    timezone: tiny.nullish(),
    location: tiny.nullish(),
    notes: z.string().max(4000).nullish(),
    attendees: z.array(tiny).max(32).nullish(),
  })
  .refine(
    (e) => Number.isFinite(e.startAt) && Number.isFinite(e.endAt) && e.startAt < e.endAt,
    "结束应晚于开始"
  );

export const proposedCardSchema = z.object({
  proactiveMessageMd: text.nullish(),
  card: z.object({
    title: text,
    statusBadge: tiny.nullish(),
    facets: z.object({
      advice: advice.nullish(),
      filePlans: z.array(z.unknown()).max(10).nullish(),
      replyDrafts: z.array(z.unknown()).max(12).nullish(),
      events: z.array(z.unknown()).max(8).nullish(),
      sensitive: sensitivity(400),
    }),
  }),
});

const ASCII_NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const DATE_SPAN_RE = /\b(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])(?:[-/.](?:0?[1-9]|[12]\d|3[01]))?\b/g;
const TIME_SPAN_RE = /(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?!\d)/g;
const RANGE_SEP_AND_NUM_RE = /^[-~]\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/;
const NON_AMOUNT_SUFFIXES = [
  "年",
  "月",
  "日",
  "号",
  "时",
  "点",
  "分钟",
  "小时",
  "分",
  "秒",
  "周",
  "天",
  "%",
  "％",
  "个",
  "项",
  "条",
  "行",
  "列",
  "页",
  "份",
  "台",
  "套",
  "张",
  "次",
  "人",
  "名",
  "位",
  "期",
  "批",
  "折",
  "倍",
];
const CURRENCY_PREFIXES = [
  "人民币",
  "RMB",
  "CNY",
  "¥",
  "\uFFE5",
  "US$",
  "HK$",
  "USD",
  "EUR",
  "HKD",
  "GBP",
  "$",
  "€",
  "£",
  "美元",
  "美金",
  "欧元",
  "港币",
  "英镑",
];
const NON_MONEY_AFTER_YUAN = [
  "数据",
  "素",
  "旦",
  "年",
  "器件",
  "件",
  "老",
  "气",
  "凶",
  "首",
  "帅",
  "宵",
  "宝",
  "音",
  "神",
  "勋",
  "宇宙",
];
const NON_MONEY_AFTER_WAN = [
  "人",
  "名",
  "位",
  "次",
  "台",
  "套",
  "件",
  "条",
  "字",
  "行",
  "列",
  "个",
  "份",
  "张",
  "页",
  "米",
  "吨",
  "步",
  "公里",
  "亩",
  "户",
  "家",
  "篇",
  "一",
  "分",
  "能",
  "岁",
  "象",
  "物",
  "事",
  "里",
  "全",
  "幸",
  "般",
  "万",
];
const NON_MONEY_AFTER_YI = [
  "人",
  "名",
  "位",
  "次",
  "台",
  "套",
  "件",
  "条",
  "字",
  "行",
  "个",
  "份",
  "张",
  "页",
  "米",
  "吨",
  "公里",
  "户",
  "家",
  "篇",
  "年",
  "岁",
  "倍",
];
const FOREIGN_UNIT_SUFFIXES: ReadonlyArray<readonly [string, number]> = [
  ["亿美元", 100_000_000],
  ["亿美金", 100_000_000],
  ["亿欧元", 100_000_000],
  ["亿港币", 100_000_000],
  ["亿英镑", 100_000_000],
  ["万美元", 10_000],
  ["万美金", 10_000],
  ["万欧元", 10_000],
  ["万港币", 10_000],
  ["万英镑", 10_000],
  ["千美元", 1_000],
  ["千美金", 1_000],
  ["千欧元", 1_000],
  ["千港币", 1_000],
  ["千英镑", 1_000],
  ["美元", 1],
  ["美金", 1],
  ["欧元", 1],
  ["港币", 1],
  ["英镑", 1],
];
const FOREIGN_CODE_SUFFIXES = ["USD", "EUR", "HKD", "GBP", "CNY", "RMB"];
const AMOUNT_CONTEXT_WORDS = [
  "金额",
  "合计",
  "总计",
  "总价",
  "报价",
  "预算",
  "费用",
  "尾款",
  "首付",
  "款项",
  "共计",
  "调整为",
  "降至",
  "变为",
  "剩余",
  "总额",
  "单价",
  "差额",
  "移出",
  "移入",
  "增加",
  "减少",
  "扣减",
  "拆分",
  "分期",
  "付款",
  "支付",
  "元",
  "美元",
  "欧元",
  "港币",
  "USD",
  "EUR",
  "HKD",
  "$",
  "€",
  "¥",
  "\uFFE5",
];
const CELL_AMOUNT_LABEL_HINTS = [
  "金额",
  "合计",
  "总计",
  "总价",
  "单价",
  "价格",
  "报价",
  "预算",
  "费用",
  "成本",
  "款",
  "价",
  "元",
  "万",
  "亿",
  "千",
  "人民币",
  "rmb",
  "cny",
  "usd",
  "eur",
  "hkd",
  "$",
  "¥",
  "€",
  "amount",
  "total",
  "price",
  "cost",
  "budget",
  "fee",
  "sum",
];

function findDateSpans(input: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  DATE_SPAN_RE.lastIndex = 0;
  for (const m of input.matchAll(DATE_SPAN_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0]!.length;
    const nextCh = input[end] ?? "";
    if (nextCh === "元" || nextCh === "万" || nextCh === "亿" || nextCh === "千") continue;
    spans.push([start, end]);
  }
  return spans;
}

function matchCurrencyPrefix(prevTrim: string): string | undefined {
  const upper = prevTrim.toUpperCase();
  for (const pfx of CURRENCY_PREFIXES) {
    const up = pfx.toUpperCase();
    if (!upper.endsWith(up)) continue;
    if (/^[A-Z]+$/.test(up)) {
      const beforeIdx = upper.length - up.length - 1;
      if (beforeIdx >= 0 && /[A-Z]/.test(upper[beforeIdx]!)) continue;
    }
    return pfx;
  }
  return undefined;
}

function resolveUnitMultiplier(
  nextTrim: string,
  hasCurrencyPrefix: boolean,
  wideContext: string
): number | undefined {
  if (nextTrim.startsWith("亿元")) return 100_000_000;
  if (nextTrim.startsWith("万元")) return 10_000;
  if (nextTrim.startsWith("千元")) return 1_000;
  for (const [sfx, mult] of FOREIGN_UNIT_SUFFIXES) {
    if (nextTrim.startsWith(sfx)) return mult;
  }
  const upperNext = nextTrim.toUpperCase();
  for (const code of FOREIGN_CODE_SUFFIXES) {
    if (upperNext.startsWith(code) && !/^[A-Z]/.test(upperNext[code.length] ?? "")) {
      return 1;
    }
  }
  if (nextTrim.startsWith("€") || nextTrim.startsWith("$") || nextTrim.startsWith("£")) {
    return 1;
  }
  if (hasCurrencyPrefix) {
    if (upperNext.startsWith("B") && !/^[A-Z]/.test(upperNext[1] ?? "")) return 1_000_000_000;
    if (upperNext.startsWith("M") && !/^[A-Z]/.test(upperNext[1] ?? "")) return 1_000_000;
    if (upperNext.startsWith("K") && !/^[A-Z]/.test(upperNext[1] ?? "")) return 1_000;
  }
  if (nextTrim.startsWith("亿")) {
    const afterYi = nextTrim.slice(1).trimStart();
    if (
      !NON_MONEY_AFTER_YI.some((n) => afterYi.startsWith(n)) &&
      (hasCurrencyPrefix || AMOUNT_CONTEXT_WORDS.some((w) => wideContext.includes(w)))
    ) {
      return 100_000_000;
    }
    return undefined;
  }
  if (nextTrim.startsWith("万")) {
    const afterWan = nextTrim.slice(1).trimStart();
    if (
      !NON_MONEY_AFTER_WAN.some((n) => afterWan.startsWith(n)) &&
      (hasCurrencyPrefix || AMOUNT_CONTEXT_WORDS.some((w) => wideContext.includes(w)))
    ) {
      return 10_000;
    }
    return undefined;
  }
  if (nextTrim.startsWith("元")) {
    const afterYuan = nextTrim.slice(1);
    if (!NON_MONEY_AFTER_YUAN.some((n) => afterYuan.startsWith(n))) {
      return 1;
    }
    return hasCurrencyPrefix ? 1 : undefined;
  }
  return hasCurrencyPrefix ? 1 : undefined;
}

/**
 * Extracts explicit currency amounts normalized into base unit without using any CJK regex.
 * Supports NFKC digit folding, negative amounts (`-50000元`), ranges (`10-50万元`),
 * foreign currencies (`$`/`USD`/`EUR`/`€`/`HKD`/`美元`/`欧元`), bare `亿`, and filters
 * dates, times, versions, percentages, counts, and non-currency `元`/`万` phrases.
 */
export function extractExplicitCurrencyAmountsInYuan(rawInput: string): number[] {
  return currencyAmounts(rawInput).map((a) => a.value);
}

type Amount = { value: number; currency: string };
function currencyOf(label: string) {
  const text = label.normalize("NFKC").toUpperCase();
  if (["HK$", "港币", "HKD"].some((s) => text.includes(s))) return "HKD";
  if (["美元", "美金", "USD", "$"].some((s) => text.includes(s))) return "USD";
  if (["欧元", "€", "EUR"].some((s) => text.includes(s))) return "EUR";
  if (["英镑", "£", "GBP"].some((s) => text.includes(s))) return "GBP";
  return "CNY";
}

function findTimeSpans(input: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  TIME_SPAN_RE.lastIndex = 0;
  for (const m of input.matchAll(TIME_SPAN_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0]!.length;
    const prevTrim = input.slice(Math.max(0, start - 12), start).trimEnd();
    const nextTrim = input.slice(end, Math.min(input.length, end + 12)).trimStart();
    if (matchCurrencyPrefix(prevTrim)) continue;
    const upperNext = nextTrim.toUpperCase();
    const hasExplicitCurrencyUnit =
      nextTrim.startsWith("元") ||
      nextTrim.startsWith("万元") ||
      nextTrim.startsWith("千元") ||
      nextTrim.startsWith("亿元") ||
      FOREIGN_UNIT_SUFFIXES.some(([sfx]) => nextTrim.startsWith(sfx)) ||
      FOREIGN_CODE_SUFFIXES.some(
        (code) => upperNext.startsWith(code) && !/^[A-Z]/.test(upperNext[code.length] ?? "")
      ) ||
      nextTrim.startsWith("€") ||
      nextTrim.startsWith("$") ||
      nextTrim.startsWith("£");
    if (hasExplicitCurrencyUnit) continue;
    spans.push([start, end]);
  }
  return spans;
}

function currencyAmounts(rawInput: string): Amount[] {
  const input = rawInput.normalize("NFKC");
  const dateSpans = findDateSpans(input);
  const timeSpans = findTimeSpans(input);
  const amounts: Amount[] = [];
  ASCII_NUMBER_RE.lastIndex = 0;
  for (const match of input.matchAll(ASCII_NUMBER_RE)) {
    const rawToken = match[0]!;
    const idx = match.index ?? 0;
    const endIdx = idx + rawToken.length;
    if (dateSpans.some(([s, e]) => idx >= s && endIdx <= e)) continue;
    if (timeSpans.some(([s, e]) => idx >= s && endIdx <= e)) continue;

    const prevSlice = input.slice(Math.max(0, idx - 12), idx);
    const nextSlice = input.slice(endIdx, Math.min(input.length, endIdx + 12));
    const prevTrim = prevSlice.trimEnd();
    const nextTrim = nextSlice.trimStart();

    const prevChar = input[idx - 1] ?? "";
    const beforePrev = input[idx - 2] ?? "";
    const nextChar = input[endIdx] ?? "";
    if (
      prevChar === "/" ||
      prevChar === "." ||
      nextChar === "/" ||
      prevChar === "v" ||
      prevChar === "V" ||
      (nextChar === "." && /^\.\d+\./.test(nextSlice)) ||
      prevTrim.endsWith("版本") ||
      prevTrim.toLowerCase().endsWith("ver") ||
      prevTrim.endsWith("第")
    ) {
      continue;
    }
    if (NON_AMOUNT_SUFFIXES.some((sfx) => nextTrim.startsWith(sfx))) {
      continue;
    }

    let isNegative = false;
    let prefixCandidate = prevTrim;
    if (prevChar === "-" && !/[0-9A-Za-z]/.test(beforePrev)) {
      isNegative = true;
      prefixCandidate = prevTrim.slice(0, -1).trimEnd();
    }
    const matchedPrefix = matchCurrencyPrefix(prefixCandidate);
    const hasCurrencyPrefix = Boolean(matchedPrefix);
    if (matchedPrefix && !isNegative) {
      const beforePfx = prefixCandidate.slice(0, -matchedPrefix.length).trimEnd();
      if (beforePfx.endsWith("-")) {
        const beforeSign = beforePfx[beforePfx.length - 2] ?? "";
        if (!/[0-9A-Za-z]/.test(beforeSign)) isNegative = true;
      }
    }

    const wideContext = input.slice(Math.max(0, idx - 24), Math.min(input.length, endIdx + 24));
    let suffix = nextTrim;
    let multiplier = resolveUnitMultiplier(nextTrim, hasCurrencyPrefix, wideContext);

    if (multiplier === undefined) {
      let rangeTail: string | undefined;
      const asciiRange = RANGE_SEP_AND_NUM_RE.exec(nextTrim);
      if (asciiRange) {
        rangeTail = nextTrim.slice(asciiRange[0].length).trimStart();
      } else if (nextTrim.startsWith("至") || nextTrim.startsWith("到")) {
        const afterSep = nextTrim.slice(1).trimStart();
        const numMatch = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/.exec(afterSep);
        if (numMatch) rangeTail = afterSep.slice(numMatch[0].length).trimStart();
      }
      if (rangeTail !== undefined) {
        const rangeWide = input.slice(Math.max(0, idx - 24), Math.min(input.length, endIdx + 32));
        suffix = rangeTail;
        multiplier = resolveUnitMultiplier(rangeTail, hasCurrencyPrefix, rangeWide);
      }
    }

    if (multiplier === undefined) continue;
    const numeric = Number(rawToken.replaceAll(",", ""));
    if (!Number.isFinite(numeric)) continue;
    const unit =
      [...FOREIGN_UNIT_SUFFIXES.map(([s]) => s), ...FOREIGN_CODE_SUFFIXES, "€", "$", "£"].find((s) =>
        suffix.toUpperCase().startsWith(s)
      ) ?? "";
    amounts.push({
      value: (isNegative ? -numeric : numeric) * multiplier,
      currency: currencyOf(matchedPrefix ?? unit),
    });
  }
  return amounts;
}

function labelUnitScale(label: string): number {
  if (label.includes("亿")) return 100_000_000;
  if (label.includes("万")) return 10_000;
  if (label.includes("千")) return 1_000;
  return 1;
}

function isCurrencyCellLabel(label: string): boolean {
  const lower = label.normalize("NFKC").toLowerCase();
  return CELL_AMOUNT_LABEL_HINTS.some((hint) => lower.includes(hint));
}

function amountMatchesAny(target: Amount, candidates: readonly Amount[]): boolean {
  return candidates.some((cand) => {
    // Only allow arithmetic noise from converting workbook units.
    const tol = Math.max(1, Math.abs(cand.value)) * Number.EPSILON * 8;
    return target.currency === cand.currency && Math.abs(target.value - cand.value) <= tol;
  });
}

export function verifyDraftAmountsAgainstWorkbook(
  draftBody: string,
  plans: readonly LiteFilePlan[],
  chosenOptionId: string | undefined,
  sourceTexts: readonly string[]
): boolean {
  const activePlans = plans.filter(
    (p) =>
      p.verified &&
      p.workbook?.totals?.length &&
      (!chosenOptionId || !p.optionId || p.optionId === chosenOptionId)
  );
  if (!activePlans.length) return true;

  const draftAmounts = currencyAmounts(draftBody);
  if (!draftAmounts.length) return true;

  const currentWorkbookCandidates: Amount[] = [];
  const beforeCandidates: Amount[] = [];
  const changedTotals: Array<{ beforeVals: Amount[]; remainingVals: Amount[] }> = [];

  for (const plan of activePlans) {
    for (const total of plan.workbook?.totals ?? []) {
      const unitScale = labelUnitScale(total.label);
      const scaleValues = (n: number): Amount[] =>
        !Number.isFinite(n) ? [] : [{ value: n * unitScale, currency: currencyOf(total.label) }];
      const beforeVals = scaleValues(total.before);
      const remainingVals = scaleValues(total.remaining);
      const movedVals = [...scaleValues(total.moved), ...scaleValues(Math.abs(total.moved))];
      currentWorkbookCandidates.push(...remainingVals, ...movedVals);
      beforeCandidates.push(...beforeVals);
      if (
        Number.isFinite(total.before) &&
        Number.isFinite(total.remaining) &&
        Math.abs(total.before - total.remaining) > 0.0001
      ) {
        changedTotals.push({ beforeVals, remainingVals });
      }
    }
    for (const cell of plan.workbook?.cells ?? []) {
      const explicitCellAmounts = currencyAmounts(cell.value);
      if (explicitCellAmounts.length > 0) {
        currentWorkbookCandidates.push(...explicitCellAmounts);
        continue;
      }
      if (!isCurrencyCellLabel(cell.label)) continue;
      const scale = labelUnitScale(cell.label);
      const normVal = cell.value.normalize("NFKC");
      for (const m of normVal.matchAll(/-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g)) {
        const parsed = Number(m[0]!.replaceAll(",", ""));
        if (Number.isFinite(parsed)) {
          currentWorkbookCandidates.push({ value: parsed * scale, currency: currencyOf(cell.label) });
        }
      }
    }
  }
  if (!currentWorkbookCandidates.length && !beforeCandidates.length) return true;

  // Do not let a stale `before` total pass when `remaining !== before` unless `remaining` is also present.
  for (const changed of changedTotals) {
    const mentionsStaleBefore = draftAmounts.some(
      (amt) =>
        amountMatchesAny(amt, changed.beforeVals) &&
        !amountMatchesAny(amt, changed.remainingVals) &&
        !amountMatchesAny(amt, currentWorkbookCandidates)
    );
    if (mentionsStaleBefore) {
      const alsoMentionsRemaining = draftAmounts.some((amt) => amountMatchesAny(amt, changed.remainingVals));
      if (!alsoMentionsRemaining) return false;
    }
  }

  const workbookCandidates = [...currentWorkbookCandidates, ...beforeCandidates];
  const sourceCandidates = sourceTexts.flatMap(currencyAmounts);
  const allAllowed = [...workbookCandidates, ...sourceCandidates];
  const everyAmountGrounded = draftAmounts.every((amt) => amountMatchesAny(amt, allAllowed));
  const mentionsWorkbookFigure = draftAmounts.some((amt) => amountMatchesAny(amt, workbookCandidates));
  return (
    everyAmountGrounded &&
    (mentionsWorkbookFigure || draftAmounts.every((amt) => amountMatchesAny(amt, sourceCandidates)))
  );
}
