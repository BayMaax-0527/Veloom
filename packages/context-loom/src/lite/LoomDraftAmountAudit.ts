import { z } from "zod";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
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
const CURRENCY_PREFIXES = ["人民币", "RMB", "CNY", "¥", "\uFFE5"];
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
];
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
  "¥",
  "\uFFE5",
];

/**
 * Extracts explicit currency amounts normalized into base `元` without using any CJK regex.
 * Ignores dates (`2026-05-12`, `5月12日`), times (`14:30`), versions (`v2.1`), percentages, and counts.
 */
export function extractExplicitCurrencyAmountsInYuan(input: string): number[] {
  const amounts: number[] = [];
  ASCII_NUMBER_RE.lastIndex = 0;
  for (const match of input.matchAll(ASCII_NUMBER_RE)) {
    const rawToken = match[0]!;
    const idx = match.index ?? 0;
    const endIdx = idx + rawToken.length;
    const prevSlice = input.slice(Math.max(0, idx - 8), idx);
    const nextSlice = input.slice(endIdx, Math.min(input.length, endIdx + 8));
    const prevTrim = prevSlice.trimEnd();
    const nextTrim = nextSlice.trimStart();

    const prevChar = input[idx - 1] ?? "";
    const nextChar = input[endIdx] ?? "";
    if (
      prevChar === "-" ||
      prevChar === "/" ||
      prevChar === ":" ||
      prevChar === "." ||
      nextChar === "-" ||
      nextChar === "/" ||
      nextChar === ":" ||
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

    const hasCurrencyPrefix = CURRENCY_PREFIXES.some((pfx) =>
      prevTrim.toUpperCase().endsWith(pfx.toUpperCase())
    );
    let multiplier: number | undefined;
    if (nextTrim.startsWith("亿元")) {
      multiplier = 100_000_000;
    } else if (nextTrim.startsWith("万元")) {
      multiplier = 10_000;
    } else if (nextTrim.startsWith("千元")) {
      multiplier = 1_000;
    } else if (nextTrim.startsWith("万")) {
      const afterWan = nextTrim.slice(1).trimStart();
      const wideContext = input.slice(Math.max(0, idx - 24), Math.min(input.length, endIdx + 24));
      if (
        !NON_MONEY_AFTER_WAN.some((n) => afterWan.startsWith(n)) &&
        (hasCurrencyPrefix || AMOUNT_CONTEXT_WORDS.some((w) => wideContext.includes(w)))
      ) {
        multiplier = 10_000;
      }
    } else if (nextTrim.startsWith("元") || hasCurrencyPrefix) {
      multiplier = 1;
    }

    if (multiplier === undefined) continue;
    const numeric = Number(rawToken.replaceAll(",", ""));
    if (!Number.isFinite(numeric) || numeric < 0) continue;
    amounts.push(numeric * multiplier);
  }
  return amounts;
}

function amountMatchesAny(target: number, candidates: readonly number[]): boolean {
  return candidates.some((cand) => {
    const tol = Math.max(0.5, Math.abs(cand) * 0.0005);
    return Math.abs(target - cand) <= tol;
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

  const draftAmounts = extractExplicitCurrencyAmountsInYuan(draftBody);
  if (!draftAmounts.length) return true;

  const workbookCandidates: number[] = [];
  for (const plan of activePlans) {
    for (const total of plan.workbook?.totals ?? []) {
      const unitScale = total.label.includes("万") ? 10_000 : total.label.includes("亿") ? 100_000_000 : 1;
      for (const rawNum of [total.before, total.remaining, Math.abs(total.moved)]) {
        if (!Number.isFinite(rawNum)) continue;
        workbookCandidates.push(rawNum * unitScale);
        if (unitScale !== 1) workbookCandidates.push(rawNum);
      }
    }
    for (const cell of plan.workbook?.cells ?? []) {
      const scale = cell.label.includes("万") ? 10_000 : 1;
      for (const m of cell.value.matchAll(ASCII_NUMBER_RE)) {
        const parsed = Number(m[0]!.replaceAll(",", ""));
        if (Number.isFinite(parsed)) {
          workbookCandidates.push(parsed * scale);
          workbookCandidates.push(parsed);
        }
      }
    }
  }
  if (!workbookCandidates.length) return true;

  const sourceCandidates = sourceTexts.flatMap(extractExplicitCurrencyAmountsInYuan);
  const allAllowed = [...workbookCandidates, ...sourceCandidates];
  const everyAmountGrounded = draftAmounts.every((amt) => amountMatchesAny(amt, allAllowed));
  const mentionsWorkbookFigure = draftAmounts.some((amt) => amountMatchesAny(amt, workbookCandidates));
  return (
    everyAmountGrounded &&
    (mentionsWorkbookFigure || draftAmounts.every((amt) => amountMatchesAny(amt, sourceCandidates)))
  );
}
