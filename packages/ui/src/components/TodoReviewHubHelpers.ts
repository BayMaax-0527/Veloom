import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { TodoListState } from "./TodoCatalogList.js";
import type { LoomCatalog } from "./LoomCatalog.js";
import type {
  LoomActionItem,
  LoomActionKind,
  LoomActionStatus,
  LoomExecutionPlanCategory,
  LoomExecutionPlanDeliverable,
  LoomExecutionPlanSpec,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";

export type TodoFilterTab = "open" | "snoozed" | "closed" | "all";

export type TodoSidebarCategory = "open" | "work" | "personal" | "snoozed" | "closed" | "deliveries";

export interface TodoReviewHubViewProps {
  listState?: React.MutableRefObject<TodoListState | null>;
  loadError?: string;
  selectedProposalId?: string | null;
  onSelectProposal?(id: string): void;
  project: ProjectRecord | null;
  actions: LoomActionItem[];
  documents?: CoreDocument[];
  catalog?: LoomCatalog;
  action: LoomActionItem | null;
  activeCategory: TodoSidebarCategory;
  nowMs: number;
  creatingTodo: boolean;
  searchQuery: string;
  createSignal?: number;
  loading?: boolean;
  providers: ProviderInfo[];
  defaultProviderId: ProviderId | null;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onSearchQueryChange: (query: string) => void;
  onBackToList: () => void;
  onCreatingChange: (creating: boolean) => void;
  onPickProject: () => void;
  onRefresh: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  onSelectCategory?: (category: TodoSidebarCategory) => void;
  onSelectAction: (actionId: string) => void;
  onTodoCreated?: (action: LoomActionItem) => void;
  onInspectStarMap: (actionId: string) => void;
  onOpenLoomDoc: (docId: string, anchorId?: string | null) => void;
  onOpenLoomPanorama: () => void;
  onOpenSpaceFile: (relOrAbsPath: string) => void;
  onDelegateTodoToQuickAi?: (action: LoomActionItem) => void;
}

export const TODO_CATEGORY_LABEL: Record<TodoSidebarCategory, string> = {
  open: "待处理",
  work: "工作事项",
  personal: "个人事务",
  snoozed: "已延后",
  closed: "已闭环",
  deliveries: "签发与执行",
};

export interface TodoCategoryCounts {
  open: number;
  work: number;
  personal: number;
  snoozed: number;
  closed: number;
}

export function computeTodoCategoryCounts(actions: LoomActionItem[], nowMs = Date.now()): TodoCategoryCounts {
  let open = 0;
  let work = 0;
  let personal = 0;
  let snoozed = 0;
  let closed = 0;
  for (const item of actions) {
    if (item.status === "deleted") continue;
    if (isOpenStatus(item.status)) {
      if (isActionSnoozed(item, nowMs)) {
        snoozed += 1;
      } else {
        open += 1;
        if (item.domainScope === "personal") personal += 1;
        else work += 1;
      }
    } else {
      closed += 1;
    }
  }
  return { open, work, personal, snoozed, closed };
}

export function filterTodosByCategory(
  actions: LoomActionItem[],
  category: TodoSidebarCategory,
  searchQuery: string,
  nowMs = Date.now()
): LoomActionItem[] {
  const q = searchQuery.trim().toLowerCase();
  return actions.filter((item) => {
    if (item.status === "deleted") return false;
    const open = isOpenStatus(item.status);
    const snoozed = isActionSnoozed(item, nowMs);
    const isPersonal = item.domainScope === "personal";
    if (category === "open" && (!open || snoozed)) return false;
    if (category === "work" && (!open || snoozed || isPersonal)) return false;
    if (category === "personal" && (!open || snoozed || !isPersonal)) return false;
    if (category === "snoozed" && (!open || !snoozed)) return false;
    if (category === "closed" && open) return false;
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.shortLabel.toLowerCase().includes(q) ||
      (item.reasoningView.goal ?? "").toLowerCase().includes(q) ||
      (item.reasoningView.origin ?? "").toLowerCase().includes(q)
    );
  });
}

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
  todo: "跟进待办",
};

export function isUserOrigin(action: Pick<LoomActionItem, "origin" | "fingerprint">): boolean {
  return action.origin === "user" || action.fingerprint.startsWith("manual:");
}

export function getOriginBadgeLabel(
  action: Pick<LoomActionItem, "origin" | "actionKind" | "fingerprint">
): string {
  if (isUserOrigin(action)) return "自建待办";
  switch (action.actionKind) {
    case "decision":
      return "AI 建议";
    case "draft":
      return "AI 草稿";
    case "plan":
      return "AI 方案";
    default:
      return "AI 待办";
  }
}

export function getDetailIdentityLabel(
  action: Pick<LoomActionItem, "origin" | "actionKind" | "fingerprint">
): string {
  if (isUserOrigin(action)) return "自建待办";
  switch (action.actionKind) {
    case "decision":
      return "AI 决策建议";
    case "draft":
      return "AI 预制草稿";
    case "plan":
      return "AI 执行方案";
    default:
      return "AI 跟进待办";
  }
}

export function extractUserTodoNotes(action: LoomActionItem): string {
  return action.reasoningView.goal ?? "";
}

/** Earlier date-only controls stored local placeholder hours. Never present them as promises. */
export function todoDueParts(due: LoomActionItem["dueAt"]) {
  const date = due?.slice(0, 10) || "";
  if (!due || /^\d{4}-\d\d-\d\d(?:T(?:00:00|18:00)(?::00(?:\.0+)?)?|T23:59:59(?:\.0+)?)?$/.test(due)) {
    return { date, time: "" };
  }
  const instant = new Date(due);
  if (!Number.isFinite(instant.getTime())) return { date, time: "" };
  const local = new Date(instant.getTime() - instant.getTimezoneOffset() * 60000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}
export function todoDueLabel(due: string) {
  const { date, time } = todoDueParts(due);
  return time ? date + " " + time : date;
}
export function todoOverdue(due: string, now: number) {
  const { date, time } = todoDueParts(due);
  return Date.parse(time ? due : date + "T23:59:59.999") < now;
}
export function resolveEditedTodoDueAt(
  original: LoomActionItem["dueAt"],
  date: string,
  time?: string
): string | null {
  if (!date) return null;
  if (time === undefined && original?.slice(0, 10) === date) return original;
  const previous = todoDueParts(original);
  if (original && previous.date === date && previous.time === time) return original;
  if (!time) return date + "T18:00:00";
  const stamp = date + "T" + time + ":00";
  const local = new Date(stamp);
  const offset = -local.getTimezoneOffset();
  if (
    !Number.isFinite(offset) ||
    new Date(local.getTime() + offset * 60000).toISOString().slice(0, 19) !== stamp
  ) {
    throw new Error("所选日期或时间在本地时区无效，请重新选择");
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    stamp +
    (offset < 0 ? "-" : "+") +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ":" +
    pad(Math.abs(offset) % 60)
  );
}

export function buildTodoQuickContext(action: LoomActionItem): {
  label: string;
  text: string;
  actionId: string;
} {
  const userOrig = isUserOrigin(action);
  const lines = [
    "【关联待办上下文】",
    `- 标题：${action.title}`,
    `- 来源：${userOrig ? "用户自建待办" : getDetailIdentityLabel(action)}`,
    `- 归属：${action.domainScope === "personal" ? "个人事务" : "工作事项"}`,
  ];
  if (action.dueAt) {
    lines.push(`- 截止日期：${todoDueLabel(action.dueAt)}`);
  }
  const detailText = userOrig
    ? extractUserTodoNotes(action)
    : [action.reasoningView.origin, action.reasoningView.goal, action.reasoningView.considerations]
        .filter(Boolean)
        .join("；");
  if (detailText) {
    lines.push(`- 说明与背景：${detailText}`);
  }
  const draft = (action.draftText ?? action.aiDraftText ?? "").trim();
  if (draft) {
    lines.push(`- 当前草稿：\n${draft}`);
  }
  const plan = action.executionPlan ?? action.aiExecutionPlan;
  if (action.actionKind === "plan" && plan) {
    lines.push(`- 执行方案：${plan.summary}`);
    if (plan.steps.length) lines.push("执行步骤", ...plan.steps.map((step, i) => `${i + 1}. ${step}`));
    if (plan.deliverables.length) {
      lines.push(
        "交付物",
        ...plan.deliverables.map((item) =>
          [item.path, item.description, item.format].filter(Boolean).join(" · ")
        )
      );
    }
    if (plan.acceptanceCriteria?.length) lines.push("验收标准", ...plan.acceptanceCriteria);
    if (plan.expectedTools?.length) lines.push(`- 所需工具：${plan.expectedTools.join("、")}`);
  }
  return {
    label: `待办：${action.shortLabel || action.title}`,
    text: lines.join("\n"),
    actionId: action.actionId,
  };
}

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
  if (!action.snoozedUntil || !isOpenStatus(action.status)) return false;
  const ts = Date.parse(action.snoozedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export function localDateOffsetIso(daysOffset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function nextFridayIso(): string {
  const d = new Date();
  const diff = (5 - d.getDay() + 7) % 7;
  return localDateOffsetIso(diff);
}

export type SnoozePreset = "today_evening" | "tomorrow_morning" | "next_week";

export function computeDuePresetDate(preset: "today" | "tomorrow" | "friday"): string {
  if (preset === "today") return localDateOffsetIso(0);
  if (preset === "tomorrow") return localDateOffsetIso(1);
  return nextFridayIso();
}

export function computeSnoozeUntilIso(preset: SnoozePreset): string {
  if (preset === "today_evening") {
    const d = new Date();
    d.setHours(18, 0, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  return buildSnoozePreset(preset === "next_week" ? "next_monday" : "tomorrow_morning");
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
  return formatLocaleDateTime(date, {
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
    deliverables:
      deliverables.length > 0 ? deliverables : [{ path: "待确定产出路径", description: action.title }],
    steps: steps.length > 0 ? steps : ["核对上下文并完成目标产出"],
    expectedTools: basePlan?.expectedTools,
    acceptanceCriteria: acceptanceCriteria.length > 0 ? acceptanceCriteria : undefined,
    followUpHint: basePlan?.followUpHint ?? null,
  };
}
