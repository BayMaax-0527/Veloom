import type {
  LoomActionItem,
  LoomActionKind,
  LoomActionStatus,
  LoomExecutionPlanCategory,
  LoomExecutionPlanDeliverable,
  LoomExecutionPlanSpec,
} from "../../../shared/src/Types.js";

export type TodoFilterTab = "open" | "snoozed" | "closed" | "all";

export const OPEN_STATUSES = new Set<LoomActionStatus>([
  "pending",
  "draft_saved",
  "plan_saved",
  "executing",
  "awaiting_review",
  "unknown",
  "issued",
]);

export const KIND_LABEL: Record<LoomActionKind, string> = {
  decision: "决策建议",
  draft: "预制草稿",
  plan: "执行方案",
  todo: "人工待办",
};

export const PLAN_CATEGORY_LABEL: Record<LoomExecutionPlanCategory, string> = {
  code: "代码修改",
  office: "办公文件",
  document: "长文档与脑图",
  media: "图片与视觉",
  multi_step: "多步骤任务",
};

export const STATUS_LABEL: Record<LoomActionStatus, string> = {
  pending: "待处理",
  draft_saved: "草稿已暂存",
  plan_saved: "方案已暂存",
  decided: "已拍板",
  issued: "执行中",
  dispatched: "已执行",
  executing: "后台执行中",
  awaiting_review: "待验收",
  completed: "已验收",
  unknown: "结果待核验",
  completed_manually: "已完成",
  dismissed: "已忽略",
  rejected_as_wrong: "已标记推演有误",
  cancelled_source_deleted: "来源已删除",
  deleted: "已删除",
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isOpenStatus(status: LoomActionStatus): boolean {
  return OPEN_STATUSES.has(status);
}

export function isActionSnoozed(action: LoomActionItem, nowMs = Date.now()): boolean {
  if (!action.snoozedUntil) return false;
  const ts = Date.parse(action.snoozedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export function buildSnoozePreset(kind: "tomorrow_morning" | "next_monday"): string {
  const d = new Date();
  if (kind === "tomorrow_morning") {
    d.setDate(d.getDate() + 1);
  } else {
    const day = d.getDay();
    const diff = day === 0 ? 1 : 8 - day;
    d.setDate(d.getDate() + diff);
  }
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function buildEditedPlanSpec(params: {
  action: LoomActionItem;
  planCategory: LoomExecutionPlanCategory;
  planSummary: string;
  planDeliverables: LoomExecutionPlanDeliverable[];
  planStepsText: string;
  planAcceptanceText: string;
}): LoomExecutionPlanSpec {
  const { action, planCategory, planSummary, planDeliverables, planStepsText, planAcceptanceText } = params;
  const basePlan = action.executionPlan ?? action.aiExecutionPlan;
  const steps = planStepsText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const acceptanceCriteria = planAcceptanceText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const deliverables = planDeliverables
    .map((d) => ({
      path: d.path.trim(),
      description: d.description.trim(),
      format: d.format,
    }))
    .filter((d) => d.path || d.description);
  return {
    category: planCategory,
    summary: planSummary.trim() || action.title,
    deliverables: deliverables.length > 0 ? deliverables : [{ path: "待确定产出路径", description: action.title }],
    steps: steps.length > 0 ? steps : ["核对上下文并完成目标产出"],
    expectedTools: basePlan?.expectedTools,
    acceptanceCriteria: acceptanceCriteria.length > 0 ? acceptanceCriteria : undefined,
    followUpHint: basePlan?.followUpHint ?? null,
  };
}
