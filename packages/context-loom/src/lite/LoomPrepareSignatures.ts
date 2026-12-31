import { extractJsonFromModelText, parseWithCompiledSchema } from "@veloom/shared/JsonSchemaTargets.js";
import { z } from "zod";
import { getCompiledPolicyRule } from "./LoomCompiledPolicies.js";
import { sensitivity } from "./LoomDecisions.js";
import {
  preparedEventSchema,
  preparedFilePlanSchema,
  preparedReplySchema,
  proposedCardSchema,
} from "./LoomDraftAmountAudit.js";
import type { LoomSignature, PolicyClause } from "./LoomSignature.js";

const text = z.string().trim().min(1).max(6000);
const tiny = z.string().min(1).max(150);
const position = z.number().int().nonnegative();
const cellScalar = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]);

const adviceOptionSchema = z.object({
  id: tiny,
  title: text,
  pros: text.nullish(),
  risk: text.nullish(),
  recommended: z.boolean().nullish(),
});

const adviceWireSchema = z.object({
  summary: text.nullish(),
  steps: z.array(text).max(15).nullish(),
  unknowns: z.array(text).max(12).nullish(),
  options: z.array(adviceOptionSchema).max(8).nullish(),
});

const moveDetailIntent = z.object({
  op: z.literal("move_detail"),
  rowRef: tiny,
  destinationSheet: tiny,
});

const updateCellsIntent = z.object({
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
});

const appendDetailRowIntent = z.object({
  op: z.literal("append_detail_row"),
  sheet: tiny,
  values: z.array(cellScalar).min(1).max(256),
});

const replaceTextIntent = z.object({
  op: z.literal("replace_text"),
  before: z.string().min(1).max(4000),
  after: z.string().max(4000),
});

const replaceHunksIntent = z.object({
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
});

const textFilePlanWireSchema = z.object({
  id: tiny.nullish(),
  title: tiny.nullish(),
  optionId: tiny.nullish(),
  fileRef: tiny,
  intent: z.discriminatedUnion("op", [replaceTextIntent, replaceHunksIntent]),
});

const workbookFilePlanWireSchema = z.object({
  id: tiny.nullish(),
  title: tiny.nullish(),
  optionId: tiny.nullish(),
  fileRef: tiny,
  intent: z.discriminatedUnion("op", [moveDetailIntent, updateCellsIntent, appendDetailRowIntent]),
});

export interface PrepareWorkContext {
  neededFacets: ReadonlySet<string>;
  hasTextFiles: boolean;
  hasWorkbookFiles: boolean;
  hasReplyTargets: boolean;
  hasPrevious: boolean;
  hasRuleBudgetGap: boolean;
  allFilesComplete: boolean;
}

export interface PrepareReadRequest {
  readMore: Array<{ id: string; offset: number }>;
  readingNote?: string;
}

export interface PrepareSelfHealDiagnostic {
  code: "verify_plan_mismatch" | "amount_mismatch";
  ref: string;
  message: string;
  detail?: Record<string, unknown>;
}

const prepareReadRequestSchema = z.object({
  readMore: z.array(z.object({ id: tiny, offset: position })).min(1),
  readingNote: z.string().max(2400).nullish(),
});

export function buildPrepareCardWireSchema(ctx: PrepareWorkContext) {
  const includeAdvice = ctx.neededFacets.has("advice") || ctx.neededFacets.size === 0;
  const includeFilePlans = ctx.neededFacets.has("filePlans") && (ctx.hasTextFiles || ctx.hasWorkbookFiles);
  const includeReplyDrafts = ctx.neededFacets.has("replyDrafts") && ctx.hasReplyTargets;
  const includeEvents = ctx.neededFacets.has("events");

  const filePlanItemSchema =
    ctx.hasTextFiles && !ctx.hasWorkbookFiles
      ? textFilePlanWireSchema
      : ctx.hasWorkbookFiles && !ctx.hasTextFiles
        ? workbookFilePlanWireSchema
        : preparedFilePlanSchema;

  return z.object({
    proactiveMessageMd: text.nullish(),
    card: z.object({
      title: text,
      statusBadge: tiny.nullish(),
      facets: z.object({
        ...(includeAdvice ? { advice: adviceWireSchema.nullish() } : {}),
        ...(includeFilePlans ? { filePlans: z.array(filePlanItemSchema).max(10).nullish() } : {}),
        ...(includeReplyDrafts ? { replyDrafts: z.array(preparedReplySchema).max(12).nullish() } : {}),
        ...(includeEvents ? { events: z.array(preparedEventSchema).max(8).nullish() } : {}),
        sensitive: sensitivity(400),
      }),
    }),
  });
}

export function buildPrepareWorkWireSchema(ctx: PrepareWorkContext) {
  const cardSchema = buildPrepareCardWireSchema(ctx);
  if (ctx.allFilesComplete) {
    return cardSchema;
  }
  return z.object({
    step: z.enum(["continue_read", "produce"]),
    readRequest: prepareReadRequestSchema.nullish(),
    result: cardSchema.nullish(),
  });
}

const preparePolicies: readonly PolicyClause<PrepareWorkContext>[] = [
  {
    id: "prepare.core",
    when: () => true,
    rule: () =>
      `${getCompiledPolicyRule("prepare.grounding_and_preview")}只处理本卡所列的一项具体责任，不代同一线程其他工作表态；仅生成 neededFacets 所需部分，缺口列在 advice.unknowns。高返工成本只给提纲、利弊与待决定项。涉及敏感信息在 sensitive 填写醒目提示，不混入正文。`,
  },
  {
    id: "prepare.reply_drafts",
    when: (c) => c.neededFacets.has("replyDrafts") && c.hasReplyTargets,
    rule: "回信草稿对每位收件人分别拟稿，sourceRef 仅选 replyTargets 所列 O 编号；未拍板时仅询问或中性陈述，不写已执行或已附文件；cc 仅限来件已有干系人或本人明确指定邮箱；确需等候对方答复时填 followUpExpectation，明确的回复期限用 expectedByMs（Unix 毫秒）；voice 仅供措辞参考，金额按原文币种与工作簿复算一致。",
  },
  {
    id: "prepare.text_files",
    when: (c) => c.neededFacets.has("filePlans") && c.hasTextFiles,
    rule: "文本文档仅使用 replace_text 或 replace_hunks（最多 8 处非重叠替换），before 必须是原文非空且唯一的片段；fileRef 仅引用 files 中已读 O 编号，有选项时填写 optionId 对应 advice.options。",
  },
  {
    id: "prepare.workbook_files",
    when: (c) => c.neededFacets.has("filePlans") && c.hasWorkbookFiles,
    rule: "含 sheets 的工作簿仅使用 move_detail、update_cells 或 append_detail_row，禁止 replace_text；rowRef 与表头须逐字来自已读 files，有选项时填写 optionId。",
  },
  {
    id: "prepare.events",
    when: (c) => c.neededFacets.has("events"),
    rule: "需要预约会议或日程时在 events 返回含时区 ISO 起止时间的日程提议。",
  },
  {
    id: "prepare.previous",
    when: (c) => c.hasPrevious,
    rule: "用户要求修改时以 previous 为基础增量调整，不丢失其他既有产物。",
  },
  {
    id: "prepare.file_pagination",
    when: (c) => !c.allFilesComplete,
    rule: "文件预览未完整读取时，按疑点返回 step='continue_read' 与 readRequest.readMore（编号限 files 内文件，文本用 UTF-16 起点、工作簿用跨表全局行序，均从 0 开始），否则返回 step='produce' 与 result；禁止把缺失片段当作已核实。",
  },
  {
    id: "prepare.rule_budget_gap",
    when: (c) => c.hasRuleBudgetGap,
    rule: "存在超出预算的本人硬约束（ruleBudgetGap），暂停生成可直接交付的草稿与文件改动，仅在 advice 说明缺口与待核实项。",
  },
];

export const prepareWorkSignature: LoomSignature<PrepareWorkContext, Record<string, unknown>> = {
  id: "PrepareWork",
  stage: "S3",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: false,
  wireSchema: (ctx) => buildPrepareWorkWireSchema(ctx) as z.ZodType<Record<string, unknown>>,
  policies: preparePolicies,
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Dual-accept decoder for `PrepareWork` supporting:
 * - New step envelope `{ step: "continue_read", readRequest }` / `{ step: "produce", result }`
 * - Direct card payload when `allFilesComplete` is true or from legacy stubs `{ card, proactiveMessageMd }`
 * - Legacy flat `{ readMore, readingNote }` pagination stubs
 * Always strips injected `rationale` cleanly while preserving raw card object for per-item `safeParse`.
 */
export function decodePrepareStepRaw(
  rawText: string
): { kind: "read_more"; request: PrepareReadRequest } | { kind: "card"; rawCard: unknown } {
  const extracted = extractJsonFromModelText(rawText);
  if (!extracted.ok || !isRecord(extracted.value)) {
    throw new Error("模型未返回完整 JSON，已保留待处理输入");
  }
  const { rationale: _stripped, ...obj } = extracted.value;
  if (obj.step === "continue_read" && isRecord(obj.readRequest)) {
    const parsed = parseWithCompiledSchema(prepareReadRequestSchema, obj.readRequest);
    if (parsed.success) {
      return {
        kind: "read_more",
        request: {
          readMore: parsed.data.readMore,
          ...(parsed.data.readingNote ? { readingNote: parsed.data.readingNote } : {}),
        },
      };
    }
  }
  if (obj.step === "produce" && isRecord(obj.result)) {
    return { kind: "card", rawCard: obj.result };
  }
  const flatRead = parseWithCompiledSchema(prepareReadRequestSchema, obj);
  if (flatRead.success && !("card" in obj)) {
    return {
      kind: "read_more",
      request: {
        readMore: flatRead.data.readMore,
        ...(flatRead.data.readingNote ? { readingNote: flatRead.data.readingNote } : {}),
      },
    };
  }
  return { kind: "card", rawCard: obj };
}

/**
 * Tolerantly parse the outer card payload (restoring strict-mode `null -> undefined`
 * on non-nullable fields) while leaving `filePlans`, `replyDrafts`, and `events` items
 * to be validated individually via per-item `parseWithCompiledSchema` so one bad item
 * never discards valid sibling items.
 */
export function parseProposedCardTolerant(rawCard: unknown) {
  const parsed = parseWithCompiledSchema(proposedCardSchema, rawCard);
  if (!parsed.success) {
    throw new Error(parsed.error);
  }
  return parsed.data;
}

export function parsePreparedFilePlanItem(rawItem: unknown) {
  return parseWithCompiledSchema(preparedFilePlanSchema, rawItem);
}

export function parsePreparedReplyItem(rawItem: unknown) {
  return parseWithCompiledSchema(preparedReplySchema, rawItem);
}

export function parsePreparedEventItem(rawItem: unknown) {
  return parseWithCompiledSchema(preparedEventSchema, rawItem);
}

export function formatPrepareSelfHealInstruction(diagnostics: readonly PrepareSelfHealDiagnostic[]): string {
  const lines = diagnostics.slice(0, 6).map((d) => `- [${d.code}] (${d.ref}): ${d.message}`);
  return [
    "上一轮预制草稿未通过本地核验，请仅根据以下精确诊断修正对应文件锚点或回信金额，并保留其他已通过项：",
    ...lines,
  ].join("\n");
}
