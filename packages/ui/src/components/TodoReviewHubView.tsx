import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ClipboardCopy,
  Compass,
  EyeOff,
  FileDiff,
  FilePenLine,
  FileText,
  FolderOpen,
  ListChecks,
  MessageSquare,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  LoomActionItem,
  LoomActionKind,
  LoomActionStatus,
  LoomDispatchAuditRecord,
  LoomExecutionPlanCategory,
  LoomExecutionPlanDeliverable,
  LoomExecutionPlanSpec,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";

export type TodoFilterTab = "open" | "closed" | "all";

const OPEN_STATUSES = new Set<LoomActionStatus>([
  "pending",
  "draft_saved",
  "plan_saved",
  "executing",
  "awaiting_review",
  "unknown",
  "issued",
]);

const KIND_LABEL: Record<LoomActionKind, string> = {
  decision: "决策建议",
  draft: "预制草稿",
  plan: "执行方案",
  todo: "人工待办",
};

const PLAN_CATEGORY_LABEL: Record<LoomExecutionPlanCategory, string> = {
  code: "代码修改",
  office: "办公文件",
  document: "长文档与脑图",
  media: "图片与视觉",
  multi_step: "多步骤任务",
};

const STATUS_LABEL: Record<LoomActionStatus, string> = {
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isOpenStatus(status: LoomActionStatus): boolean {
  return OPEN_STATUSES.has(status);
}

function formatShortTime(iso: string): string {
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

// ---------------------------------------------------------------------------
// Dedicated Left Sidebar (rendered in .vl-context-track when navTab === "todo")
// ---------------------------------------------------------------------------

export interface TodoSidebarProps {
  project: ProjectRecord | null;
  actions: LoomActionItem[];
  selectedActionId: string | null;
  filter: TodoFilterTab;
  loading: boolean;
  runningCycle: boolean;
  onFilterChange: (filter: TodoFilterTab) => void;
  onSelectAction: (actionId: string) => void;
  onRefresh: () => void;
  onRunFastCycle: () => void;
}

export function TodoSidebar({
  project,
  actions,
  selectedActionId,
  filter,
  loading,
  runningCycle,
  onFilterChange,
  onSelectAction,
  onRefresh,
  onRunFastCycle,
}: TodoSidebarProps) {
  const [query, setQuery] = useState("");

  const openCount = useMemo(() => actions.filter((a) => isOpenStatus(a.status)).length, [actions]);

  const visibleActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return actions.filter((item) => {
      if (item.status === "deleted") return false;
      if (filter === "open" && !isOpenStatus(item.status)) return false;
      if (filter === "closed" && isOpenStatus(item.status)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.shortLabel.toLowerCase().includes(q) ||
        item.reasoningView.origin.toLowerCase().includes(q)
      );
    });
  }, [actions, filter, query]);

  return (
    <div className="lv2-sidebar">
      <header className="lv2-sidebar-header">
        <div className="lv2-sidebar-title-group">
          <div className="lv2-sidebar-title">
            <span>决策待办</span>
            {openCount > 0 && <span className="lv2-pill-count">{openCount}</span>}
          </div>
          <span className="lv2-sidebar-sub" title={project?.path ?? ""}>
            {project ? project.name : "未选择项目空间"}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className="vl-icon-button"
            title="立即检查更新待办"
            disabled={!project || runningCycle}
            onClick={onRunFastCycle}
          >
            <Sparkles size={15} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title="刷新待办"
            disabled={!project || loading}
            onClick={onRefresh}
          >
            <RefreshCw size={14} className={loading ? "spin" : undefined} />
          </button>
        </div>
      </header>

      <div className="lv2-segmented" role="tablist" aria-label="待办筛选">
        <button type="button" aria-pressed={filter === "open"} onClick={() => onFilterChange("open")}>
          待处理{openCount > 0 ? ` ${openCount}` : ""}
        </button>
        <button type="button" aria-pressed={filter === "closed"} onClick={() => onFilterChange("closed")}>
          已闭环
        </button>
        <button type="button" aria-pressed={filter === "all"} onClick={() => onFilterChange("all")}>
          全部
        </button>
      </div>

      <label className="lv2-search-box">
        <Search size={13} />
        <input
          type="search"
          placeholder="筛选待办标题或起因…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>

      <div className="lv2-list" role="listbox" aria-label="待办列表">
        {visibleActions.length === 0 ? (
          <div style={{ padding: "24px 10px", textAlign: "center", fontSize: 12.5, color: "var(--vl-muted)" }}>
            {project
              ? filter === "open"
                ? "当前没有待你拍板或授权的事项。"
                : "暂无匹配的待办记录。"
              : "请先打开一个项目空间。"}
          </div>
        ) : (
          visibleActions.map((item) => {
            const selected = item.actionId === selectedActionId;
            return (
              <button
                key={item.actionId}
                type="button"
                role="option"
                aria-selected={selected}
                className={`lv2-list-item${selected ? " is-selected" : ""}`}
                onClick={() => onSelectAction(item.actionId)}
              >
                <div className="lv2-list-item-top">
                  <span className={`lv2-badge kind-${item.actionKind}`}>{KIND_LABEL[item.actionKind]}</span>
                  <span className="lv2-item-time">{formatShortTime(item.updatedAt)}</span>
                </div>
                <div className="lv2-list-item-title">{item.title}</div>
                <div className="lv2-list-item-meta">
                  {item.status === "executing" ? (
                    <span className="lv2-badge tone-blue">后台执行中</span>
                  ) : item.status === "awaiting_review" ? (
                    <span className="lv2-badge tone-success">待验收</span>
                  ) : item.status === "unknown" ? (
                    <span className="lv2-badge tone-danger">结果待核验</span>
                  ) : (
                    <span>{STATUS_LABEL[item.status]}</span>
                  )}
                  {item.staleNeedsRefresh && <span className="lv2-badge tone-warn">依据已变动</span>}
                  {Boolean(item.reasoningView.humanEditConflictNotes?.length) && (
                    <span className="lv2-badge tone-warn">含改写冲突</span>
                  )}
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main Foreground Review Hub (rendered in .vl-main when navTab === "todo")
// ---------------------------------------------------------------------------

export interface TodoReviewHubViewProps {
  project: ProjectRecord | null;
  action: LoomActionItem | null;
  providers: ProviderInfo[];
  defaultProviderId: ProviderId | null;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onPickProject: () => void;
  onRefresh: () => Promise<void>;
  onRunFastCycle: () => Promise<void>;
  onSelectAction?: (actionId: string) => void;
  onInspectStarMap: (actionId: string) => void;
  onOpenLoomDoc: (docId: string, anchorId?: string | null) => void;
  onOpenLoomPanorama: () => void;
  onOpenSpaceFile: (relOrAbsPath: string) => void;
  onApproveAndRunPlan: (actionId: string, providerId?: ProviderId) => Promise<void>;
  onOpenPlanQuickPanel: (sessionId: string, pinned?: boolean) => void;
  onStageDraftToRevision: (actionId: string) => Promise<void>;
  onOpenQuickChatPrompt: (prompt: string) => void;
}

export function TodoReviewHubView({
  project,
  action,
  providers,
  defaultProviderId,
  runningCycle,
  cycleFeedback,
  onClearCycleFeedback,
  onPickProject,
  onRefresh,
  onRunFastCycle,
  onSelectAction,
  onInspectStarMap,
  onOpenLoomDoc,
  onOpenLoomPanorama,
  onOpenSpaceFile,
  onApproveAndRunPlan,
  onOpenPlanQuickPanel,
  onStageDraftToRevision,
  onOpenQuickChatPrompt,
}: TodoReviewHubViewProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    text: string;
    docLink?: { docId: string; anchorId?: string };
    actionLinkId?: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Decision inputs
  const [chosenOptionId, setChosenOptionId] = useState<string>("");
  const [customSummary, setCustomSummary] = useState<string>("");
  const [decisionRationale, setDecisionRationale] = useState<string>("");

  // Draft inputs
  const [draftBuffer, setDraftBuffer] = useState<string>("");
  const [draftDirty, setDraftDirty] = useState(false);

  // Execution Plan inputs
  const [planCategory, setPlanCategory] = useState<LoomExecutionPlanCategory>("document");
  const [planSummary, setPlanSummary] = useState<string>("");
  const [planDeliverables, setPlanDeliverables] = useState<LoomExecutionPlanDeliverable[]>([]);
  const [planStepsText, setPlanStepsText] = useState<string>("");
  const [planAcceptanceText, setPlanAcceptanceText] = useState<string>("");
  const [planDirty, setPlanDirty] = useState(false);
  const [selectedPlanProvider, setSelectedPlanProvider] = useState<string>("");
  const [acceptNote, setAcceptNote] = useState<string>("");

  // Manual todo input
  const [completionNote, setCompletionNote] = useState<string>("");

  // Unknown dispatch audit lookup
  const [unknownAttempt, setUnknownAttempt] = useState<LoomDispatchAuditRecord | null>(null);
  const [reconcileReceiptId, setReconcileReceiptId] = useState<string>("");

  // Inline confirmations for Dismiss, Reject & Delete
  const [dismissOpen, setDismissOpen] = useState(false);
  const [suppressCategory, setSuppressCategory] = useState(false);
  const [suppressStatement, setSuppressStatement] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const readyProviders = useMemo(() => providers.filter((p) => p.ready), [providers]);

  useEffect(() => {
    setError(null);
    setDismissOpen(false);
    setSuppressCategory(false);
    setRejectOpen(false);
    setRejectReason("");
    setDeleteConfirmOpen(false);
    setCompletionNote("");
    setAcceptNote("");
    setReconcileReceiptId("");
    setUnknownAttempt(null);

    if (!action) {
      setChosenOptionId("");
      setCustomSummary("");
      setDecisionRationale("");
      setDraftBuffer("");
      setDraftDirty(false);
      setPlanSummary("");
      setPlanDeliverables([]);
      setPlanStepsText("");
      setPlanAcceptanceText("");
      setPlanDirty(false);
      return;
    }

    setChosenOptionId(action.chosenOptionId ?? action.decisionOptions[0]?.optionId ?? "");
    setCustomSummary(action.chosenSummary ?? "");
    setDecisionRationale("");
    setDraftBuffer(action.draftText ?? action.aiDraftText ?? "");
    setDraftDirty(false);

    const activePlan = action.executionPlan ?? action.aiExecutionPlan;
    if (activePlan) {
      setPlanCategory(activePlan.category);
      setPlanSummary(activePlan.summary);
      setPlanDeliverables(activePlan.deliverables.map((d) => ({ ...d })));
      setPlanStepsText(activePlan.steps.join("\n"));
      setPlanAcceptanceText((activePlan.acceptanceCriteria ?? []).join("\n"));
    } else {
      setPlanCategory("document");
      setPlanSummary(action.reasoningView.goal || action.title);
      setPlanDeliverables([]);
      setPlanStepsText("");
      setPlanAcceptanceText("");
    }
    setPlanDirty(false);
    setSelectedPlanProvider(
      (prev) =>
        prev ||
        defaultProviderId ||
        readyProviders[0]?.id ||
        ""
    );
    setSuppressStatement(`不再自动推送类似「${action.shortLabel || action.title}」的提醒`);

    if (project && action.status === "unknown") {
      void window.veloom.loom2
        .getActiveUnknownAttempt(project.id, action.actionId)
        .then((attempt) => setUnknownAttempt(attempt))
        .catch(() => setUnknownAttempt(null));
    }
  }, [project?.id, action?.actionId, action?.updatedAt, action?.status, defaultProviderId, readyProviders]);

  if (!project) {
    return (
      <div className="lv2-page">
        <div className="lv2-empty-stage">
          <FolderOpen size={28} />
          <h3>请先打开一个项目空间</h3>
          <p>Veloom 的「待办」与「脉络」按空间严格隔离。打开本地项目后，AI 会在后台自动整理本空间的决策建议、预制草稿与人工待办。</p>
          <button type="button" className="lv2-btn primary" onClick={onPickProject}>
            打开项目文件夹
          </button>
        </div>
      </div>
    );
  }

  if (!action) {
    return (
      <div className="lv2-page">
        <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办工作台">
          <div className="vl-catalog-start">
            <div className="vl-capsule-pill vl-capsule-identity">
              <CheckCircle2 size={15} />
              <span className="vl-capsule-title">决策待办</span>
              <span className="vl-capsule-count">0 项待处理</span>
            </div>
          </div>
          <div className="vl-catalog-actions">
            <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onOpenLoomPanorama}>
              <Compass size={15} />
              <span>前往脉络</span>
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              disabled={runningCycle}
              onClick={() => void onRunFastCycle()}
            >
              <Sparkles size={15} />
              <span>{runningCycle ? "正在检查更新…" : "立即检查更新"}</span>
            </button>
          </div>
        </div>
        {cycleFeedback && (
          <div style={{ padding: "12px 20px 0", flexShrink: 0 }}>
            <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
              <div className="lv2-callout-body">{cycleFeedback.text}</div>
              {onClearCycleFeedback && (
                <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
                  知道了
                </button>
              )}
            </div>
          </div>
        )}
        <div className="lv2-empty-stage">
          <CheckCircle2 size={28} />
          <h3>当前空间没有待审阅事项</h3>
          <p>
            对话结束或定时整理后，需要你拍板、确认发送或跟进的事项会出现在这里。
          </p>
          <div className="lv2-action-group">
            <button
              type="button"
              className="lv2-btn primary"
              disabled={runningCycle}
              onClick={() => void onRunFastCycle()}
            >
              <Sparkles size={14} />
              {runningCycle ? "正在检查更新…" : "立即检查更新"}
            </button>
            <button type="button" className="lv2-btn" onClick={onOpenLoomPanorama}>
              <Compass size={14} />
              前往脉络
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isClosed = !isOpenStatus(action.status);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onRefresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleDecide = () => {
    const pickedOpt = action.decisionOptions.find((o) => o.optionId === chosenOptionId);
    const summary = customSummary.trim() || (pickedOpt ? `${pickedOpt.label}：${pickedOpt.quote}` : "");
    if (!summary) {
      setError("请选择一个方案，或填写你的最终拍板结论。");
      return;
    }
    void runAction(async () => {
      const res = await window.veloom.loom2.decideAction(project.id, {
        actionId: action.actionId,
        chosenOptionId: customSummary.trim() ? null : chosenOptionId || null,
        chosenSummary: summary,
        rationale: decisionRationale.trim() || undefined,
      });
      setNotice({
        text: `已拍板定调：解决 ${res.resolvedInferenceIds.length} 条冲突推演${
          res.unlockedActionIds.length ? `，解锁 ${res.unlockedActionIds.length} 项后续待办` : ""
        }。`,
        docLink: res.updatedDocId ? { docId: res.updatedDocId } : undefined,
      });
    });
  };

  const handleSaveDraft = () => {
    void runAction(async () => {
      await window.veloom.loom2.saveDraftEdit(project.id, action.actionId, draftBuffer);
      setDraftDirty(false);
      setNotice({ text: "草稿修改已暂存，授权校验摘要已刷新（暂存不修改脉络规则，也不会外发）。" });
    });
  };

  const handleAuthorizeDispatch = () => {
    if (!action.approvalHash) {
      setError("当前授权校验摘要已失效，请先点击「保存终稿并锁定授权」。");
      return;
    }
    if (draftDirty) {
      setError("你刚刚编辑了草稿，请先点击「暂存终稿」以锁定最新内容后再授权执行。");
      return;
    }
    void runAction(async () => {
      const res = await window.veloom.loom2.authorizeAndDispatch(
        project.id,
        action.actionId,
        action.approvalHash!
      );
      if (res.attempt.status === "dispatched") {
        const diffNote = res.diffFeedback?.changed
          ? res.diffFeedback.factOnly
            ? "（你的改动属于事实数值调整，系统已克制不提炼为通用风格规则）"
            : "（你的行文风格偏好已记入反馈台账）"
          : "";
        setNotice({
          text: `已通过「${res.attempt.channelLabel}」执行成功${
            res.attempt.receiptId ? `，回执：${res.attempt.receiptId}` : ""
          }${diffNote}。`,
        });
      } else if (res.attempt.status === "unknown") {
        setNotice({
          text: "通道返回超时或网络中断，已锁定防重发。请到目标渠道核实后点击上方「核实已发出 / 核实未发出」。",
        });
      } else {
        setError(res.attempt.errorMessage || "外部执行失败，可核对配置后重试或复制终稿手动发送。");
      }
    });
  };

  const handleReconcile = (resolvedStatus: "dispatched" | "failed") => {
    if (!unknownAttempt) {
      setError("未找到待核验的执行记录，请先刷新。");
      return;
    }
    void runAction(async () => {
      await window.veloom.loom2.reconcileDispatch(project.id, {
        attemptId: unknownAttempt.attemptId,
        resolvedStatus,
        receiptId: reconcileReceiptId.trim() || null,
      });
      setNotice({
        text:
          resolvedStatus === "dispatched"
            ? "已核实为成功执行，并写入回执闭环。"
            : "已核实为未发出，已解除防重发锁，你可以重新授权执行。",
      });
    });
  };

  const handleCompleteManual = () => {
    void runAction(async () => {
      const res = await window.veloom.loom2.completeActionManually(
        project.id,
        action.actionId,
        completionNote.trim() || undefined
      );
      setNotice({
        text: `已标记完成${
          res.clearedBlockingEdgeIds.length ? `，并解除 ${res.clearedBlockingEdgeIds.length} 条阻塞关联` : ""
        }。`,
      });
    });
  };

  const handleDismiss = () => {
    void runAction(async () => {
      const res = await window.veloom.loom2.dismissAction(project.id, {
        actionId: action.actionId,
        suppressCategory: suppressCategory
          ? {
              audience: "all",
              channel: action.dispatchPreview?.channelLabel ?? "general",
              docKind: action.actionKind,
              statement: suppressStatement.trim() || `不再推送类似「${action.shortLabel}」的提醒`,
            }
          : undefined,
      });
      setDismissOpen(false);
      setNotice({
        text: res.createdRule
          ? "已忽略该事项，并为你写入一条「亲定压制规则」，后续不再推送此类提醒。"
          : "已忽略该事项（不会改动已有脉络文档）。",
      });
    });
  };

  const handleRejectAsWrong = () => {
    if (!rejectReason.trim()) {
      setError("请简短说明哪一步推演或依据有误，方便系统精准纠偏。");
      return;
    }
    void runAction(async () => {
      const res = await window.veloom.loom2.rejectActionAsWrong(project.id, {
        actionId: action.actionId,
        reason: rejectReason.trim(),
      });
      setRejectOpen(false);
      const firstRoot = res.rootDocAnchorRefs[0];
      setNotice({
        text: `已标记为推演有误（影响 ${res.rejectedInferenceIds.length} 条推演、联动失效 ${res.affectedSiblingActionIds.length} 条同源待办）。`,
        docLink: firstRoot ? { docId: firstRoot.docId, anchorId: firstRoot.anchorId } : undefined,
      });
    });
  };

  const handleDelete = () => {
    void runAction(async () => {
      await window.veloom.loom2.deleteAction(project.id, action.actionId);
      setDeleteConfirmOpen(false);
      setNotice({ text: "已删除该条待办。" });
    });
  };

  const handleCopyDraft = async () => {
    try {
      await navigator.clipboard.writeText(draftBuffer);
      setNotice({ text: "终稿内容已复制到剪贴板。" });
    } catch {
      setError("复制失败，请手动选中文本复制。");
    }
  };

  const buildEditedPlanSpec = (): LoomExecutionPlanSpec => {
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
  };

  const handleSavePlanEdit = () => {
    void runAction(async () => {
      await window.veloom.loom2.savePlanEdit(project.id, action.actionId, buildEditedPlanSpec());
      setPlanDirty(false);
      setNotice({ text: "执行方案修改已暂存（不会提前触发执行，也不会改动脉络规则）。" });
    });
  };

  const handleApproveAndRunPlan = () => {
    void runAction(async () => {
      if (planDirty) {
        await window.veloom.loom2.savePlanEdit(project.id, action.actionId, buildEditedPlanSpec());
        setPlanDirty(false);
      }
      const chosen = (selectedPlanProvider || defaultProviderId || readyProviders[0]?.id || undefined) as
        | ProviderId
        | undefined;
      await onApproveAndRunPlan(action.actionId, chosen);
      setNotice({
        text: "已在后台启动执行方案，并在右下角打开执行进度（你可以固定到右侧、展开查看，或收起后继续处理其他待办）。",
      });
    });
  };

  const handleAcceptPlan = (withFollowUpDraft: boolean) => {
    void runAction(async () => {
      const followUpHint = (action.executionPlan ?? action.aiExecutionPlan)?.followUpHint;
      const res = await window.veloom.loom2.acceptPlanArtifacts(project.id, {
        actionId: action.actionId,
        note: acceptNote.trim() || undefined,
        createFollowUpDraft: withFollowUpDraft
          ? {
              channelLabel: followUpHint?.channelLabel || undefined,
              targetLabel: followUpHint?.targetLabel || undefined,
            }
          : undefined,
      });
      if (res.followUpDraftAction) {
        setNotice({
          text: `已验收通过并沉淀进展，已为你生成待审批的通知草稿「${res.followUpDraftAction.title}」。`,
          actionLinkId: res.followUpDraftAction.actionId,
        });
      } else {
        setNotice({
          text: `已验收通过，进展摘要与文件位置已回写脉络${
            res.clearedBlockingEdgeIds.length ? `，并解除 ${res.clearedBlockingEdgeIds.length} 条阻塞关联` : ""
          }。`,
        });
      }
    });
  };

  const handleEscalateDraftToPlan = () => {
    void runAction(async () => {
      await window.veloom.loom2.escalateDraftToPlan(project.id, { actionId: action.actionId });
      setNotice({ text: "已将该草稿升级为执行方案，原有来龙去脉与文档依据已完整保留。你可以补充产出清单与步骤后启动后台执行。" });
    });
  };

  const handleStageDraftRevision = () => {
    void runAction(async () => {
      if (draftDirty) {
        await window.veloom.loom2.saveDraftEdit(project.id, action.actionId, draftBuffer);
        setDraftDirty(false);
      }
      await onStageDraftToRevision(action.actionId);
    });
  };

  const isLocalWorkspaceDraft = action.actionKind === "draft" && action.dispatchPreview?.adapterKind === "local_workspace";
  const isLocalPatchDraft = isLocalWorkspaceDraft && action.dispatchPreview?.actionName === "patch_file";
  const patchOriginalText = isLocalPatchDraft ? String(action.dispatchPreview?.payload?.originalText ?? "") : "";
  const isPlanExecuting = action.actionKind === "plan" && action.status === "executing";
  const isPlanAwaitingReview = action.actionKind === "plan" && action.status === "awaiting_review";
  const showPlanArtifactsCard =
    action.actionKind === "plan" &&
    (isPlanAwaitingReview ||
      action.status === "completed" ||
      action.producedArtifacts.length > 0 ||
      Boolean(action.executionSummary));

  return (
    <div className="lv2-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办操作">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity">
            <span className={`lv2-kind-dot kind-${action.actionKind}`} aria-hidden="true" />
            <span className="vl-capsule-title">{KIND_LABEL[action.actionKind]}</span>
            <span
              className={`vl-capsule-count ${
                action.status === "unknown"
                  ? "lv2-status-tone-danger"
                  : action.status === "awaiting_review" || isClosed
                  ? "lv2-status-tone-success"
                  : action.status === "executing"
                  ? "lv2-status-tone-blue"
                  : ""
              }`}
            >
              {STATUS_LABEL[action.status]}
            </span>
            <span className="vl-capsule-count">· 更新于 {formatShortTime(action.updatedAt)}</span>
          </div>
        </div>
        <div className="vl-catalog-actions">
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            onClick={() => onInspectStarMap(action.actionId)}
          >
            <Compass size={15} />
            <span>查看来龙去脉</span>
          </button>
        </div>
      </div>

      <div className="lv2-scroll-body">
        <div className="lv2-center-column">
          {cycleFeedback && (
            <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
              <div className="lv2-callout-body">{cycleFeedback.text}</div>
              {onClearCycleFeedback && (
                <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
                  知道了
                </button>
              )}
            </div>
          )}

          {notice && (
            <div className="lv2-toast" role="status">
              <span>{notice.text}</span>
              <div className="lv2-action-group">
                {notice.actionLinkId && onSelectAction && (
                  <button
                    type="button"
                    className="lv2-btn sm accent"
                    onClick={() => {
                      const targetId = notice.actionLinkId!;
                      setNotice(null);
                      onSelectAction(targetId);
                    }}
                  >
                    去查看通知草稿
                  </button>
                )}
                {notice.docLink && (
                  <button
                    type="button"
                    className="lv2-btn sm accent"
                    onClick={() => onOpenLoomDoc(notice.docLink!.docId, notice.docLink!.anchorId)}
                  >
                    打开相关脉络文档
                  </button>
                )}
                <button type="button" className="lv2-btn sm subtle" onClick={() => setNotice(null)}>
                  知道了
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="lv2-callout danger" role="alert">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="lv2-callout-body">{error}</div>
            </div>
          )}

          <header className="lv2-action-heading">
            <h2 className="lv2-page-h2">{action.title}</h2>
          </header>

          {/* Compact Flat Thought-Chain Brief (no nested cards; keeps primary action above the fold) */}
          <section className="lv2-brief" aria-label="推演脉络说明">
            <div className="lv2-brief-head">
              <span className="lv2-brief-title">起因与目的</span>
              <span className="lv2-brief-provenance">
                采纳 {action.compiledAnchorIds.length} 处文档段落 · {action.evidenceVersionIds.length} 条事实来源
              </span>
            </div>
            <p className="lv2-brief-line">
              {action.reasoningView.origin}
              {action.reasoningView.goal ? ` — ${action.reasoningView.goal}` : ""}
            </p>
            {action.reasoningView.considerations && (
              <p className="lv2-brief-sub">{action.reasoningView.considerations}</p>
            )}
            {(action.reasoningView.appliedRules.length > 0 || action.reasoningView.risks.length > 0) && (
              <div className="lv2-chip-row">
                {action.reasoningView.appliedRules.map((rule, i) => (
                  <span key={`r-${i}`} className="lv2-badge tone-blue">
                    遵循规则：{rule}
                  </span>
                ))}
                {action.reasoningView.risks.map((risk, i) => (
                  <span key={`k-${i}`} className="lv2-badge tone-warn">
                    风险：{risk}
                  </span>
                ))}
              </div>
            )}
            {action.reasoningView.simulationCheck && (
              <details className="lv2-brief-check">
                <summary>生成前自检</summary>
                <p>{action.reasoningView.simulationCheck}</p>
              </details>
            )}
          </section>

          {/* Stale Source Warning */}
          {action.staleNeedsRefresh && (
            <div className="lv2-callout warn">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="lv2-callout-body">
                <strong>依据已变动，原授权摘要已失效</strong>
                <span>{action.staleReason || "关联的脉络文档或推演节点发生过修改，请重新复核内容后再确认或执行。"}</span>
              </div>
            </div>
          )}

          {/* Human-edit Soft Protection Conflict Transparency */}
          {action.reasoningView.humanEditConflictNotes && action.reasoningView.humanEditConflictNotes.length > 0 && (
            <div className="lv2-callout warn">
              <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="lv2-callout-body">
                <strong>注意：本条推演与你之前的文档改写存在冲突</strong>
                {action.reasoningView.humanEditConflictNotes.map((note, idx) => (
                  <span key={idx}>{note}</span>
                ))}
              </div>
            </div>
          )}

          {/* Unknown Dispatch Lock Reconciliation */}
          {action.status === "unknown" && (
            <div className="lv2-callout danger">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div className="lv2-callout-body">
                <strong>执行结果待核验（已锁定，防止重复发送）</strong>
                <span>
                  {unknownAttempt?.errorMessage ||
                    "上次授权执行因网络中断或通道超时未能收到明确回执。请先到目标位置确认是否已经生效，再选择下方核验结果："}
                </span>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
                  <input
                    className="lv2-input"
                    style={{ maxWidth: 240, height: 28, fontSize: 12 }}
                    placeholder="可选：填写核实后的回执编号/说明"
                    value={reconcileReceiptId}
                    onChange={(e) => setReconcileReceiptId(e.target.value)}
                  />
                  <button
                    type="button"
                    className="lv2-btn sm primary"
                    disabled={busy}
                    onClick={() => handleReconcile("dispatched")}
                  >
                    <Check size={13} />
                    核实已发出（标记闭环）
                  </button>
                  <button
                    type="button"
                    className="lv2-btn sm"
                    disabled={busy}
                    onClick={() => handleReconcile("failed")}
                  >
                    核实未发出（解锁重发）
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Interactive Work Surface by Action Kind */}
          {action.actionKind === "decision" && (
            <section className="lv2-card" aria-label="拍板选项">
              <div className="lv2-card-title">
                <span>选择或自定义最终拍板结论</span>
              </div>

              {action.decisionOptions.length > 0 && (
                <div className="lv2-options-grid">
                  {action.decisionOptions.map((opt) => {
                    const selected = !customSummary.trim() && chosenOptionId === opt.optionId;
                    return (
                      <button
                        key={opt.optionId}
                        type="button"
                        disabled={isClosed}
                        className={`lv2-option-card${selected ? " is-selected" : ""}`}
                        onClick={() => {
                          setChosenOptionId(opt.optionId);
                          setCustomSummary("");
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <strong style={{ fontSize: 13.5 }}>{opt.label}</strong>
                          {selected && <Check size={14} style={{ color: "var(--vl-accent-blue)" }} />}
                        </div>
                        <div className="lv2-option-quote">{opt.quote}</div>
                        <span style={{ fontSize: 11.5, color: "var(--vl-muted)" }}>依据：{opt.sourceLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <label className="lv2-field">
                <span>自定义拍板结论（若填写则优先采纳此处口径）</span>
                <input
                  className="lv2-input"
                  disabled={isClosed}
                  placeholder="例如：优先保 Q3 主线，边缘需求排入下一迭代…"
                  value={customSummary}
                  onChange={(e) => setCustomSummary(e.target.value)}
                />
              </label>

              <label className="lv2-field">
                <span>补充理由（可选，会随拍板记录沉淀进事项文档）</span>
                <input
                  className="lv2-input"
                  disabled={isClosed}
                  placeholder="可留空"
                  value={decisionRationale}
                  onChange={(e) => setDecisionRationale(e.target.value)}
                />
              </label>

              {!isClosed && (
                <div className="lv2-action-bar">
                  <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>
                    拍板后将自动解决关联冲突，并沉淀为权威决定。
                  </span>
                  <button type="button" className="lv2-btn primary" disabled={busy} onClick={handleDecide}>
                    <Check size={14} />
                    {busy ? "正在写入…" : "拍板采纳"}
                  </button>
                </div>
              )}
            </section>
          )}

          {action.actionKind === "draft" && (
            <section className="lv2-card" aria-label="预制草稿与授权执行">
              <div className="lv2-card-title">
                <span>{isLocalPatchDraft ? "局部修订对比（可直接微调修订后内容）" : "预制终稿（可直接编辑微调）"}</span>
                {draftDirty && <span className="lv2-badge tone-warn">有未暂存改动</span>}
              </div>

              {isLocalPatchDraft && patchOriginalText ? (
                <div className="lv2-diff-box" aria-label="局部修订对比编辑器">
                  <div className="lv2-diff-block is-old">
                    <span className="lv2-diff-tag">原文（将被替换）</span>
                    <div>{patchOriginalText}</div>
                  </div>
                  <label className="lv2-diff-block is-new">
                    <span className="lv2-diff-tag">修订为（可直接微调）</span>
                    <textarea
                      className="lv2-diff-textarea"
                      disabled={isClosed}
                      rows={3}
                      value={draftBuffer}
                      placeholder="留空表示删除该段原文"
                      onChange={(e) => {
                        setDraftBuffer(e.target.value);
                        setDraftDirty(true);
                      }}
                    />
                  </label>
                </div>
              ) : (
                <textarea
                  className="lv2-textarea"
                  disabled={isClosed}
                  value={draftBuffer}
                  onChange={(e) => {
                    setDraftBuffer(e.target.value);
                    setDraftDirty(true);
                  }}
                />
              )}

              {/* Generic Outbound Channel Preview — 100% driven by action.dispatchPreview, zero hardcoded vendors */}
              {action.dispatchPreview && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5 }}>
                    <strong>即将执行的通道预览：{action.dispatchPreview.channelLabel}</strong>
                    <span style={{ color: "var(--vl-muted)" }}>目标：{action.dispatchPreview.targetLabel}</span>
                  </div>
                  {action.dispatchPreview.readableFields.length > 0 && (
                    <div className="lv2-preview-table">
                      {action.dispatchPreview.readableFields.map((field, idx) => (
                        <React.Fragment key={idx}>
                          <span className="lv2-preview-key">{field.label}</span>
                          <span className="lv2-preview-val">{field.value}</span>
                        </React.Fragment>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="lv2-action-bar">
                <div className="lv2-action-group">
                  <button type="button" className="lv2-btn sm" onClick={() => void handleCopyDraft()}>
                    <ClipboardCopy size={13} />
                    一键复制终稿
                  </button>
                  {isLocalWorkspaceDraft && !isClosed && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      onClick={handleStageDraftRevision}
                    >
                      <FileDiff size={13} />
                      在空间查看修订
                    </button>
                  )}
                  <button
                    type="button"
                    className="lv2-btn sm"
                    onClick={() =>
                      onOpenQuickChatPrompt(
                        `请帮我继续润色下面这份草稿（事项：${action.title}）：\n\n${draftBuffer}`
                      )
                    }
                  >
                    <MessageSquare size={13} />
                    在右下角对话改稿
                  </button>
                  {!isClosed && (
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      title="若这项工作涉及多文件、代码、PPT/Word/Excel 或更复杂步骤，可升级为执行方案"
                      onClick={handleEscalateDraftToPlan}
                    >
                      <ListChecks size={13} />
                      转为执行方案
                    </button>
                  )}
                </div>

                {!isClosed && (
                  <div className="lv2-action-group">
                    <button
                      type="button"
                      className="lv2-btn"
                      disabled={busy || (!draftDirty && Boolean(action.approvalHash) && !action.staleNeedsRefresh)}
                      onClick={handleSaveDraft}
                    >
                      <Save size={14} />
                      {action.staleNeedsRefresh || !action.approvalHash ? "确认终稿并锁定授权" : "暂存修改"}
                    </button>

                    {action.dispatchPreview && action.dispatchPreview.adapterKind !== "manual_copy" && (
                      <button
                        type="button"
                        className="lv2-btn accent"
                        disabled={
                          busy ||
                          draftDirty ||
                          !action.approvalHash ||
                          action.staleNeedsRefresh ||
                          action.status === "unknown"
                        }
                        title={
                          draftDirty
                            ? "请先暂存修改以刷新授权校验摘要"
                            : !action.approvalHash || action.staleNeedsRefresh
                            ? "请先点击「确认终稿并锁定授权」"
                            : undefined
                        }
                        onClick={handleAuthorizeDispatch}
                      >
                        <Send size={14} />
                        {busy
                          ? "正在执行…"
                          : isLocalPatchDraft
                          ? "授权应用局部修订"
                          : `授权执行 · ${action.dispatchPreview.channelLabel}`}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {action.actionKind === "plan" && (() => {
            const artifactsCard = showPlanArtifactsCard ? (
              <section className="lv2-card" aria-label="产出物与验收">
                <div className="lv2-card-title">
                  <div className="lv2-title-cluster">
                    <span>产出物与验收</span>
                    <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
                  </div>
                  {action.linkedSessionId && (
                    <button
                      type="button"
                      className="lv2-btn sm subtle"
                      onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
                    >
                      <MessageSquare size={13} />
                      查看执行对话
                    </button>
                  )}
                </div>

                {action.executionSummary && (
                  <p className="lv2-exec-summary">{action.executionSummary}</p>
                )}

                {action.producedArtifacts.length > 0 ? (
                  <div className="lv2-field">
                    <span>空间内已生成 / 修改的文件（点击在空间中预览与审阅）</span>
                    <div className="lv2-artifact-list">
                      {action.producedArtifacts.map((art) => (
                        <div key={art.relativePath} className="lv2-artifact-row">
                          <div className="lv2-artifact-meta" title={art.relativePath}>
                            <FileText size={14} className="lv2-muted-icon" />
                            <span className="lv2-artifact-path">{art.relativePath}</span>
                            <span className="lv2-artifact-size">{formatBytes(art.sizeBytes)}</span>
                          </div>
                          <button
                            type="button"
                            className="lv2-btn sm"
                            onClick={() => onOpenSpaceFile(art.relativePath)}
                          >
                            <ArrowUpRight size={13} />
                            在空间打开预览
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="lv2-muted-note">
                    本次执行未检测到新的空间文件变更，你可以打开执行对话查看详细输出或直接验收。
                  </div>
                )}

                {isPlanAwaitingReview && (
                  <>
                    <label className="lv2-field">
                      <span>验收备注（可选，会随成果指针回写到关联事项文档）</span>
                      <input
                        className="lv2-input"
                        placeholder="例如：已核对全部数据与格式，可对外同步"
                        value={acceptNote}
                        onChange={(e) => setAcceptNote(e.target.value)}
                      />
                    </label>

                    <div className="lv2-action-bar">
                      <div className="lv2-action-group">
                        {action.linkedSessionId && (
                          <button
                            type="button"
                            className="lv2-btn"
                            disabled={busy}
                            onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
                          >
                            <RotateCcw size={14} />
                            继续返工
                          </button>
                        )}
                      </div>
                      <div className="lv2-action-group">
                        <button
                          type="button"
                          className="lv2-btn"
                          disabled={busy}
                          onClick={() => handleAcceptPlan(false)}
                        >
                          <CheckCircle2 size={14} />
                          验收通过
                        </button>
                        <button
                          type="button"
                          className="lv2-btn primary"
                          disabled={busy}
                          onClick={() => handleAcceptPlan(true)}
                        >
                          <Send size={14} />
                          验收通过并生成通知草稿
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </section>
            ) : null;

            const planEditorBody = (
              <>
                <label className="lv2-field">
                  <span>方案摘要</span>
                  <input
                    className="lv2-input"
                    disabled={isClosed || isPlanExecuting}
                    value={planSummary}
                    onChange={(e) => {
                      setPlanSummary(e.target.value);
                      setPlanDirty(true);
                    }}
                  />
                </label>

                <div className="lv2-field">
                  <div className="lv2-field-head">
                    <span>预计产出物（落盘至当前项目空间）</span>
                    {!isClosed && !isPlanExecuting && (
                      <button
                        type="button"
                        className="lv2-btn sm subtle"
                        onClick={() => {
                          setPlanDeliverables((prev) => [...prev, { path: "", description: "" }]);
                          setPlanDirty(true);
                        }}
                      >
                        <Plus size={12} />
                        添加产出物
                      </button>
                    )}
                  </div>
                  <div className="lv2-plan-deliverables">
                    {planDeliverables.map((item, idx) => (
                      <div key={idx} className="lv2-plan-deliverable-row">
                        <input
                          className="lv2-input lv2-mono-input"
                          disabled={isClosed || isPlanExecuting}
                          placeholder="相对路径，如 docs/report.pptx"
                          value={item.path}
                          onChange={(e) => {
                            const val = e.target.value;
                            setPlanDeliverables((prev) =>
                              prev.map((d, i) => (i === idx ? { ...d, path: val } : d))
                            );
                            setPlanDirty(true);
                          }}
                        />
                        <input
                          className="lv2-input"
                          disabled={isClosed || isPlanExecuting}
                          placeholder="产出说明"
                          value={item.description}
                          onChange={(e) => {
                            const val = e.target.value;
                            setPlanDeliverables((prev) =>
                              prev.map((d, i) => (i === idx ? { ...d, description: val } : d))
                            );
                            setPlanDirty(true);
                          }}
                        />
                        {!isClosed && !isPlanExecuting && planDeliverables.length > 1 && (
                          <button
                            type="button"
                            className="vl-icon-button"
                            title="移除该产出物"
                            aria-label="移除该产出物"
                            onClick={() => {
                              setPlanDeliverables((prev) => prev.filter((_, i) => i !== idx));
                              setPlanDirty(true);
                            }}
                          >
                            <X size={13} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <label className="lv2-field">
                  <span>执行步骤（每行一步，可直接增删改顺序）</span>
                  <textarea
                    className="lv2-textarea lv2-textarea-compact"
                    disabled={isClosed || isPlanExecuting}
                    value={planStepsText}
                    onChange={(e) => {
                      setPlanStepsText(e.target.value);
                      setPlanDirty(true);
                    }}
                  />
                </label>

                <label className="lv2-field">
                  <span>验收标准（可选，每行一条）</span>
                  <textarea
                    className="lv2-textarea lv2-textarea-mini"
                    disabled={isClosed || isPlanExecuting}
                    placeholder="例如：单测通过；图表数据与最新周报一致"
                    value={planAcceptanceText}
                    onChange={(e) => {
                      setPlanAcceptanceText(e.target.value);
                      setPlanDirty(true);
                    }}
                  />
                </label>

                {!isClosed && !isPlanExecuting && (
                  <div className="lv2-action-bar">
                    <div className="lv2-action-group">
                      {readyProviders.length > 0 && (
                        <label className="lv2-inline-select-label">
                          <span>执行引擎</span>
                          <select
                            className="lv2-select"
                            aria-label="执行引擎"
                            value={selectedPlanProvider}
                            onChange={(e) => setSelectedPlanProvider(e.target.value)}
                          >
                            {readyProviders.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <button
                        type="button"
                        className="lv2-btn"
                        disabled={busy || !planDirty}
                        onClick={handleSavePlanEdit}
                      >
                        <Save size={14} />
                        暂存方案修改
                      </button>
                    </div>

                    <button
                      type="button"
                      className="lv2-btn accent"
                      disabled={busy}
                      onClick={handleApproveAndRunPlan}
                    >
                      <Play size={14} />
                      {busy
                        ? "正在启动…"
                        : isPlanAwaitingReview
                        ? "按修订方案重新执行"
                        : "批准并后台执行"}
                    </button>
                  </div>
                )}
              </>
            );

            return (
              <>
                {isPlanExecuting && (
                  <div className="lv2-callout info" role="status">
                    <Sparkles size={16} className="lv2-callout-icon" />
                    <div className="lv2-callout-body">
                      <strong>正在后台执行本方案</strong>
                      <span>
                        你可以留在当前页面继续处理其他待办；如需实时查看执行过程、处理工具确认或中途追问，可随时打开右下角 AI 对话弹窗。
                      </span>
                      {action.linkedSessionId && (
                        <div className="lv2-action-group" style={{ marginTop: 4 }}>
                          <button
                            type="button"
                            className="lv2-btn sm primary"
                            onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, false)}
                          >
                            <MessageSquare size={13} />
                            打开右下角执行进度
                          </button>
                          <button
                            type="button"
                            className="lv2-btn sm"
                            onClick={() => onOpenPlanQuickPanel(action.linkedSessionId!, true)}
                          >
                            <Pin size={13} />
                            固定到右侧查看
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* When awaiting review or completed, promote Artifacts & Acceptance ABOVE the fold! */}
                {showPlanArtifactsCard ? (
                  <>
                    {artifactsCard}
                    <details className="lv2-card lv2-collapsible-card" aria-label="执行方案审核与配置">
                      <summary className="lv2-collapsible-summary">
                        <div className="lv2-title-cluster">
                          <span>执行方案详情</span>
                          <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
                          {planDirty && <span className="lv2-badge tone-warn">有未暂存修改</span>}
                        </div>
                        <span className="lv2-collapsible-hint">展开查看或修订后重新执行</span>
                      </summary>
                      <div className="lv2-collapsible-body">{planEditorBody}</div>
                    </details>
                  </>
                ) : (
                  <section className="lv2-card" aria-label="执行方案审核与配置">
                    <div className="lv2-card-title">
                      <div className="lv2-title-cluster">
                        <span>执行方案</span>
                        <span className="lv2-badge kind-plan">{PLAN_CATEGORY_LABEL[planCategory]}</span>
                      </div>
                      {planDirty && <span className="lv2-badge tone-warn">有未暂存修改</span>}
                    </div>
                    {planEditorBody}
                  </section>
                )}
              </>
            );
          })()}

          {action.actionKind === "todo" && (
            <section className="lv2-card" aria-label="人工待办完成">
              <div className="lv2-card-title">
                <span>人工跟进闭环</span>
              </div>
              <label className="lv2-field">
                <span>完成备注（可选，会作为事实记录解除下游阻塞）</span>
                <input
                  className="lv2-input"
                  disabled={isClosed}
                  placeholder="例如：已当面与负责人确认完毕"
                  value={completionNote}
                  onChange={(e) => setCompletionNote(e.target.value)}
                />
              </label>
              {!isClosed && (
                <div className="lv2-action-bar">
                  <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>
                    标记完成后将自动清理关联阻塞状态，防止重复提醒。
                  </span>
                  <button type="button" className="lv2-btn primary" disabled={busy} onClick={handleCompleteManual}>
                    <CheckCircle2 size={14} />
                    标记我已完成
                  </button>
                </div>
              )}
            </section>
          )}

          {/* Secondary Calibration Bar: Dismiss / Reject as Wrong / Delete */}
          <section className="lv2-secondary-bar">
            <div className="lv2-secondary-row">
              <span className="lv2-muted-note">其他操作</span>
              <div className="lv2-action-group">
                {!isClosed && (
                  <>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      onClick={() => {
                        setDismissOpen((v) => !v);
                        setRejectOpen(false);
                        setDeleteConfirmOpen(false);
                      }}
                    >
                      <EyeOff size={13} />
                      忽略
                    </button>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      onClick={() => {
                        setRejectOpen((v) => !v);
                        setDismissOpen(false);
                        setDeleteConfirmOpen(false);
                      }}
                    >
                      <XCircle size={13} />
                      推演有误 / 纠偏
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="lv2-btn sm danger"
                  disabled={busy}
                  onClick={() => {
                    setDeleteConfirmOpen((v) => !v);
                    setDismissOpen(false);
                    setRejectOpen(false);
                  }}
                >
                  <Trash2 size={13} />
                  删除
                </button>
              </div>
            </div>

            {deleteConfirmOpen && (
              <div className="lv2-inline-confirm">
                <span>确定删除此条待办吗？删除待办不会修改你的脉络文档或规则。</span>
                <div className="lv2-action-group">
                  <button type="button" className="lv2-btn sm" onClick={() => setDeleteConfirmOpen(false)}>
                    取消
                  </button>
                  <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={handleDelete}>
                    确认删除
                  </button>
                </div>
              </div>
            )}

            {dismissOpen && (
              <div className="lv2-thought-block" style={{ gap: 8 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={suppressCategory}
                    onChange={(e) => setSuppressCategory(e.target.checked)}
                  />
                  <span>以后此类提醒都不要再推送（写入一条亲定压制规则）</span>
                </label>
                {suppressCategory && (
                  <input
                    className="lv2-input"
                    value={suppressStatement}
                    onChange={(e) => setSuppressStatement(e.target.value)}
                  />
                )}
                <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
                  <button type="button" className="lv2-btn sm" onClick={() => setDismissOpen(false)}>
                    取消
                  </button>
                  <button type="button" className="lv2-btn sm primary" disabled={busy} onClick={handleDismiss}>
                    确认忽略
                  </button>
                </div>
              </div>
            )}

            {rejectOpen && (
              <div className="lv2-thought-block" style={{ gap: 8 }}>
                <label className="lv2-field">
                  <span>说明哪里推演错了（提交后可一键跳转根因脉络文档修订）</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：该里程碑上周已经延期，原文档内容过时"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                  />
                </label>
                <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
                  <button type="button" className="lv2-btn sm" onClick={() => setRejectOpen(false)}>
                    取消
                  </button>
                  <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={handleRejectAsWrong}>
                    <FilePenLine size={13} />
                    确认推演有误
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
