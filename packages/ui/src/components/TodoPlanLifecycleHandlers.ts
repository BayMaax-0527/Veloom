import type {
  LoomActionItem,
  LoomDomainScope,
  LoomExecutionPlanSpec,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { buildSnoozePreset, formatShortTime, resolveEditedTodoDueAt } from "./TodoReviewHubHelpers.js";
import type { TodoNoticeState } from "./TodoReviewHubPanels.js";

export interface TodoPlanAndLifecycleContext {
  action: LoomActionItem;
  targetProjectId: string;
  draftBuffer: string;
  acceptNote: string;
  selectedPlanProvider: string;
  defaultProviderId: ProviderId | null;
  readyProviders: ProviderInfo[];
  planDirty: boolean;
  isUserEditableTodo: boolean;
  editTitle: string;
  editDomain: LoomDomainScope;
  editDueDate: string;
  editNotes: string;
  getEditedPlanSpec: () => LoomExecutionPlanSpec;
  flushDraft: () => Promise<boolean>;
  flushPlan: () => Promise<boolean>;
  flushCurrent: () => Promise<boolean>;
  runAction: (fn: () => Promise<void>) => Promise<void>;
  setNotice: (next: TodoNoticeState | null) => void;
  setError: (err: string | null) => void;
  onApproveAndRunPlan: (actionId: string, providerId?: ProviderId) => Promise<void>;
  onStageDraftToRevision: (actionId: string) => Promise<void>;
  onDelegateTodoToQuickAi?: (action: LoomActionItem) => void;
}

export function createTodoPlanAndLifecycleHandlers(ctx: TodoPlanAndLifecycleContext) {
  const {
    action,
    targetProjectId,
    draftBuffer,
    acceptNote,
    selectedPlanProvider,
    defaultProviderId,
    readyProviders,
    planDirty,
    isUserEditableTodo,
    editTitle,
    editDomain,
    editDueDate,
    editNotes,
    getEditedPlanSpec,
    flushDraft,
    flushPlan,
    flushCurrent,
    runAction,
    setNotice,
    setError,
    onApproveAndRunPlan,
    onStageDraftToRevision,
    onDelegateTodoToQuickAi,
  } = ctx;

  const handleExportDeliverable = (format: "markdown" | "docx" | "pptx") => {
    void runAction(async () => {
      const res = await window.veloom.loom2.exportActionDeliverable(targetProjectId, {
        actionId: action.actionId,
        format,
      });
      if (!res.ok || !res.relativePath) {
        throw new Error(res.error || "导出方案文档失败");
      }
      setNotice({
        text: `已将方案文档落盘到空间：${res.relativePath}`,
        spaceFilePath: res.relativePath,
      });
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

  const handleApproveAndRunPlan = () => {
    void runAction(async () => {
      if (!(await flushPlan())) return;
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
      const res = await window.veloom.loom2.acceptPlanArtifacts(targetProjectId, {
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
      if (!(await flushDraft())) return;
      await window.veloom.loom2.escalateDraftToPlan(targetProjectId, { actionId: action.actionId });
      setNotice({
        text: "已将该草稿升级为执行方案，原有来龙去脉与文档依据已完整保留。你可以补充产出清单与步骤后启动后台执行。",
      });
    });
  };

  const handleStageDraftRevision = () => {
    void runAction(async () => {
      if (!(await flushDraft())) return;
      await onStageDraftToRevision(action.actionId);
    });
  };

  const handleDelegateWithLatestContext = () => {
    if (!onDelegateTodoToQuickAi) return;
    if (action.actionKind === "draft") {
      onDelegateTodoToQuickAi({ ...action, draftText: draftBuffer });
      return;
    }
    if (action.actionKind === "plan" && planDirty) {
      onDelegateTodoToQuickAi({ ...action, executionPlan: getEditedPlanSpec() });
      return;
    }
    if (!isUserEditableTodo) {
      onDelegateTodoToQuickAi(action);
      return;
    }
    const effectiveTitle = editTitle.trim() || action.title;
    onDelegateTodoToQuickAi({
      ...action,
      title: effectiveTitle,
      shortLabel: effectiveTitle.length > 24 ? `${effectiveTitle.slice(0, 23)}…` : effectiveTitle,
      domainScope: editDomain,
      dueAt: resolveEditedTodoDueAt(action.dueAt, editDueDate),
      reasoningView: { ...action.reasoningView, goal: editNotes.trim() },
    });
  };

  const handleToggleDomainScope = () => {
    const nextScope = action.domainScope === "personal" ? "work" : "personal";
    void runAction(async () => {
      if (!(await flushCurrent())) return;
      await window.veloom.loom2.updateActionDomain(action.actionId, nextScope);
      setNotice({ text: `已将此事项归属调整为「${nextScope === "personal" ? "个人事务" : "工作事项"}」。` });
    });
  };

  const handleSnooze = (preset: "tomorrow_morning" | "next_monday" | "clear") => {
    const until = preset === "clear" ? null : buildSnoozePreset(preset);
    void runAction(async () => {
      if (!(await flushCurrent())) return;
      await window.veloom.loom2.snoozeAction(action.actionId, until);
      setNotice({ text: until ? `已延后处理至 ${formatShortTime(until)}。` : "已解除延后，重新回到待处理列表。" });
    });
  };

  return {
    handleExportDeliverable,
    handleCopyDraft,
    handleApproveAndRunPlan,
    handleAcceptPlan,
    handleEscalateDraftToPlan,
    handleStageDraftRevision,
    handleDelegateWithLatestContext,
    handleToggleDomainScope,
    handleSnooze,
  };
}
