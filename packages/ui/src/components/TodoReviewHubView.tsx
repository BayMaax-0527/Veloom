import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Plus } from "lucide-react";
import { isNativeMailPreview } from "../../../shared/src/OfficeConnectorTypes.js";
import {
  GLOBAL_LOOM_ID,
  type LoomActionItem,
  type LoomDispatchAuditRecord,
  type LoomDomainScope,
  type LoomExecutionPlanCategory,
  type LoomExecutionPlanDeliverable,
  type ProviderId,
} from "../../../shared/src/Types.js";
import { useFloatingToast } from "./FloatingToast.js";
import { useTodoAutoSave, useTodoMailAccounts } from "./UseTodoAutoSave.js";
import { TodoCatalogList } from "./TodoCatalogList.js";
import { TodoDetailToolbar } from "./TodoDetailToolbar.js";
import { TodoReviewHubDraftCard } from "./TodoReviewHubDraftCard.js";
import {
  buildEditedPlanSpec,
  buildSnoozePreset,
  extractUserTodoNotes,
  formatShortTime,
  isActionSnoozed,
  isOpenStatus,
  isUserOrigin,
  type TodoReviewHubViewProps,
} from "./TodoReviewHubHelpers.js";
import {
  TodoActionBriefAndAlerts,
  TodoDecisionCard,
  TodoInlineActionPrompts,
  TodoManualCreateStage,
  type TodoNoticeState,
} from "./TodoReviewHubPanels.js";
import { TodoReviewHubPlanCard } from "./TodoReviewHubPlanCard.js";
import { TodoUserDetailEditor } from "./TodoUserDetailEditor.js";

export type { TodoFilterTab, TodoReviewHubViewProps, TodoSidebarCategory } from "./TodoReviewHubHelpers.js";
export { TodoSidebar, type TodoDomainFilter, type TodoSidebarProps } from "./TodoSidebar.js";

const TODO_WORKFLOW_LABELS = {
  stageDraftRevision: "在空间查看修订",
  escalateDraftToPlan: "转为执行方案",
  openPlanProgress: "打开右下角执行进度",
  pinPlanProgress: "固定到右侧查看",
  reworkPlan: "继续返工",
  acceptPlan: "验收通过",
  acceptPlanWithDraft: "验收通过并生成通知草稿",
  approveAndRunPlan: "批准并后台执行",
} as const;

export function TodoReviewHubView({
  project,
  actions,
  action,
  activeCategory,
  nowMs,
  creatingTodo,
  searchQuery,
  createSignal = 0,
  loading = false,
  providers,
  defaultProviderId,
  runningCycle,
  cycleFeedback,
  onClearCycleFeedback,
  onSearchQueryChange,
  onBackToList,
  onCreatingChange: setCreatingTodo,
  onPickProject: _onPickProject,
  onRefresh,
  onRunFastCycle,
  onSelectAction,
  onTodoCreated,
  onInspectStarMap,
  onOpenLoomDoc,
  onOpenLoomPanorama,
  onOpenSpaceFile,
  onApproveAndRunPlan,
  onOpenPlanQuickPanel,
  onStageDraftToRevision,
  onOpenQuickChatPrompt,
  onDelegateTodoToQuickAi,
}: TodoReviewHubViewProps) {
  const [busy, setBusy] = useState(false);
  const lastLoadedAction = useRef<LoomActionItem | null>(null);
  const toast = useFloatingToast();
  const notice: TodoNoticeState | null = null;
  const setNotice = useCallback(
    (next: TodoNoticeState | null) => {
      if (!next?.text) return;
      const actionBtn =
        next.spaceFilePath && onOpenSpaceFile
          ? { label: "在空间打开预览", onClick: () => onOpenSpaceFile(next.spaceFilePath!) }
          : next.actionLinkId && onSelectAction
            ? { label: "去查看通知草稿", onClick: () => onSelectAction(next.actionLinkId!) }
            : next.docLink
              ? {
                  label: "打开相关脉络文档",
                  onClick: () => onOpenLoomDoc(next.docLink!.docId, next.docLink!.anchorId),
                }
              : undefined;
      toast.show(next.text, { action: actionBtn });
    },
    [toast, onOpenSpaceFile, onSelectAction, onOpenLoomDoc]
  );
  const [error, setError] = useState<string | null>(null);

  // Decision inputs
  const [chosenOptionId, setChosenOptionId] = useState<string>("");
  const [customSummary, setCustomSummary] = useState<string>("");
  const [decisionRationale, setDecisionRationale] = useState<string>("");

  // Draft inputs
  const [draftBuffer, setDraftBuffer] = useState(action?.draftText ?? action?.aiDraftText ?? "");
  const [draftDirty, setDraftDirty] = useState(false);
  const isMailDraft = action?.actionKind === "draft" && isNativeMailPreview(action.dispatchPreview);
  const reviewedMailId = action?.dispatchPreview?.payload.accountId;
  const reviewedSender = action?.dispatchPreview?.payload.from;
  const { mailAccounts, mailAccountId, setMailAccountId } = useTodoMailAccounts(
    isMailDraft,
    action?.actionId,
    action?.domainScope ?? "work",
    reviewedMailId,
    reviewedSender,
    setError
  );

  // Execution Plan inputs
  const [planCategory, setPlanCategory] = useState<LoomExecutionPlanCategory>("document");
  const [planSummary, setPlanSummary] = useState<string>("");
  const [planDeliverables, setPlanDeliverables] = useState<LoomExecutionPlanDeliverable[]>([]);
  const [planStepsText, setPlanStepsText] = useState<string>("");
  const [planAcceptanceText, setPlanAcceptanceText] = useState<string>("");
  const [planDirty, setPlanDirty] = useState(false);
  const [selectedPlanProvider, setSelectedPlanProvider] = useState<string>("");
  const [acceptNote, setAcceptNote] = useState<string>("");

  // User-created todo editable fields
  const [editTitle, setEditTitle] = useState(action?.title ?? "");
  const [editDomain, setEditDomain] = useState<LoomDomainScope>(action?.domainScope ?? "work");
  const [editDueDate, setEditDueDate] = useState(action?.dueAt?.slice(0, 10) ?? "");
  const [editNotes, setEditNotes] = useState(action ? extractUserTodoNotes(action) : "");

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
  const targetProjectId = project?.id ?? GLOBAL_LOOM_ID;
  const isClosed = action ? !isOpenStatus(action.status) : false;
  const selectedSender = mailAccounts.find((a) => a.id === mailAccountId);
  const senderChanged = Boolean(
    isMailDraft && (mailAccountId !== reviewedMailId || selectedSender?.email !== reviewedSender)
  );
  const isUserCreated = action ? isUserOrigin(action) : false;
  const isUserEditableTodo = Boolean(action && isUserCreated && action.actionKind === "todo");
  const initialDueDate = action?.dueAt ? action.dueAt.slice(0, 10) : "";
  const initialNotes = action ? extractUserTodoNotes(action) : "";
  const userEditDirty = Boolean(
    action &&
      isUserEditableTodo &&
      (editTitle.trim() !== action.title.trim() ||
        editDomain !== (action.domainScope === "personal" ? "personal" : "work") ||
        editDueDate !== initialDueDate ||
        editNotes.trim() !== initialNotes.trim())
  );

  const autoSave = useTodoAutoSave({
    targetProjectId,
    action,
    isClosed,
    isUserEditableTodo,
    userEditDirty,
    editTitle,
    editDomain,
    editDueDate,
    editNotes,
    isDraftAction: action?.actionKind === "draft",
    draftDirty,
    senderChanged,
    draftBuffer,
    isMailDraft,
    mailAccountId,
    onClearDraftDirty: () => setDraftDirty(false),
    isPlanAction: action?.actionKind === "plan",
    planDirty,
    planChangeKey: JSON.stringify([planCategory, planSummary, planDeliverables, planStepsText, planAcceptanceText]),
    buildPlanSpec: () =>
      action
        ? buildEditedPlanSpec({
            action,
            planCategory,
            planSummary,
            planDeliverables,
            planStepsText,
            planAcceptanceText,
          })
        : null,
    onClearPlanDirty: () => setPlanDirty(false),
    onRefresh,
    onError: (msg) => toast.error(msg),
  });

  useEffect(() => {
    const previous = lastLoadedAction.current;
    lastLoadedAction.current = action;
    if (!action) return;
    const saved = autoSave.savedRevision.current;
    if (saved?.actionId === action.actionId && saved.updatedAt === action.updatedAt) return;
    const sameOpenAction = previous?.actionId === action.actionId && !isClosed;
    setError(null);
    setDismissOpen(false);
    setSuppressCategory(false);
    setRejectOpen(false);
    setRejectReason("");
    setDeleteConfirmOpen(false);
    setAcceptNote("");
    setReconcileReceiptId("");
    setUnknownAttempt(null);

    const manualWasEdited = sameOpenAction && isUserEditableTodo && (
      editTitle.trim() !== previous.title.trim() || editDomain !== (previous.domainScope ?? "work") ||
      editDueDate !== (previous.dueAt?.slice(0, 10) ?? "") || editNotes.trim() !== extractUserTodoNotes(previous)
    );
    if (!manualWasEdited) {
      setEditTitle(action.title);
      setEditDomain(action.domainScope ?? "work");
      setEditDueDate(action.dueAt?.slice(0, 10) ?? "");
      setEditNotes(extractUserTodoNotes(action));
    }
    setChosenOptionId(action.chosenOptionId ?? action.decisionOptions[0]?.optionId ?? "");
    setCustomSummary(action.chosenSummary ?? "");
    setDecisionRationale("");
    if (!sameOpenAction || !draftDirty) {
      setDraftBuffer(action.draftText ?? action.aiDraftText ?? "");
      setDraftDirty(false);
    }

    const activePlan = action.executionPlan ?? action.aiExecutionPlan;
    if (!sameOpenAction || !planDirty) {
      setPlanCategory(activePlan?.category ?? "document");
      setPlanSummary(activePlan?.summary ?? (action.reasoningView.goal || action.title));
      setPlanDeliverables(activePlan?.deliverables.map((d) => ({ ...d })) ?? []);
      setPlanStepsText(activePlan?.steps.join("\n") ?? "");
      setPlanAcceptanceText(activePlan?.acceptanceCriteria?.join("\n") ?? "");
      setPlanDirty(false);
    }
    setSuppressStatement(`不再自动推送类似「${action.shortLabel || action.title}」的提醒`);

    if (action.status === "unknown") {
      void window.veloom.loom2
        .getActiveUnknownAttempt(project?.id ?? GLOBAL_LOOM_ID, action.actionId)
        .then((attempt) => setUnknownAttempt(attempt))
        .catch(() => setUnknownAttempt(null));
    }
  }, [project?.id, action?.actionId, action?.updatedAt, action?.status]);

  useEffect(() => {
    setSelectedPlanProvider((prev) => prev || defaultProviderId || readyProviders[0]?.id || "");
  }, [defaultProviderId, readyProviders]);

  useEffect(() => {
    if (action?.actionId) setCreatingTodo(false);
    setNotice(null);
  }, [action?.actionId]);

  useEffect(() => {
    if (createSignal > 0) setCreatingTodo(true);
  }, [createSignal]);

  useEffect(() => {
    setCreatingTodo(false);
  }, [activeCategory, searchQuery]);

  const defaultCreateDomain: LoomDomainScope =
    activeCategory === "personal" ? "personal" : "work";

  if (creatingTodo) {
    return (
      <div className="lv2-page">
        <div className="vl-catalog-toolbar" role="toolbar" aria-label="新建待办">
          <div className="vl-catalog-start">
            <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon" title="返回待办列表" aria-label="返回待办列表" onClick={() => setCreatingTodo(false)}>
              <ArrowLeft size={15} />
            </button>
            <div className="vl-capsule-pill vl-capsule-identity">
              <Plus size={15} />
              <span className="vl-capsule-title">新建待办</span>
            </div>
          </div>
        </div>
        <TodoManualCreateStage
          defaultDomain={defaultCreateDomain}
          onCancel={() => setCreatingTodo(false)}
          onCreated={(created) => {
            setCreatingTodo(false);
            onTodoCreated?.(created);
            setNotice({ text: `已创建待办「${created.shortLabel || created.title}」。` });
            void onRefresh();
          }}
        />
      </div>
    );
  }

  if (!action) {
    return (
      <TodoCatalogList
        actions={actions}
        nowMs={nowMs}
        activeCategory={activeCategory}
        searchQuery={searchQuery}
        loading={loading}
        runningCycle={runningCycle}
        cycleFeedback={cycleFeedback}
        noticeText={null}
        onClearCycleFeedback={onClearCycleFeedback}
        onClearNotice={() => setNotice(null)}
        onSearchQueryChange={onSearchQueryChange}
        onSelectAction={onSelectAction}
        onStartCreate={() => setCreatingTodo(true)}
        onRefresh={() => void onRefresh()}
        onRunFastCycle={onRunFastCycle}
        onOpenLoomPanorama={onOpenLoomPanorama}
        onCompleteTodo={async (item) => {
          await window.veloom.loom2.completeActionManually(targetProjectId, item.actionId, undefined);
          await onRefresh();
        }}
        onReopenTodo={async (item) => {
          await window.veloom.loom2.reopenAction(item.actionId);
          await onRefresh();
        }}
        onDeleteTodo={async (item) => {
          await window.veloom.loom2.deleteAction(targetProjectId, item.actionId);
          await onRefresh();
        }}
        onDelegateTodoToQuickAi={onDelegateTodoToQuickAi}
      />
    );
  }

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
      const res = await window.veloom.loom2.decideAction(targetProjectId, {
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
      if (draftDirty || senderChanged) {
        if (!(await autoSave.flushDraft())) return;
      } else {
        await window.veloom.loom2.saveDraftEdit(targetProjectId, action.actionId, draftBuffer, isMailDraft ? mailAccountId : undefined);
      }
      setNotice({ text: "已确认终稿并锁定授权校验摘要。" });
    });
  };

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

  const handleAuthorizeDispatch = () => {
    if (isMailDraft && !selectedSender) {
      setError("请先选择可用的发件账号后再授权执行。");
      return;
    }
    void runAction(async () => {
      let latestHash: string | null = action.approvalHash;
      if (draftDirty || senderChanged) {
        if (!(await autoSave.flushDraft())) return;
        if (autoSave.savedRevision.current?.actionId === action.actionId && autoSave.savedRevision.current.approvalHash) {
          latestHash = autoSave.savedRevision.current.approvalHash;
        }
      } else if (!action.approvalHash || action.staleNeedsRefresh) {
        const saved = await window.veloom.loom2.saveDraftEdit(
          targetProjectId,
          action.actionId,
          draftBuffer,
          isMailDraft ? mailAccountId : undefined
        );
        latestHash = saved.approvalHash ?? latestHash;
      }
      if (!latestHash) {
        await onRefresh();
        setNotice({ text: "终稿已自动保存并刷新授权摘要，请再次点击「授权执行」确认发出。" });
        return;
      }
      const res = await window.veloom.loom2.authorizeAndDispatch(
        targetProjectId,
        action.actionId,
        latestHash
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
      await window.veloom.loom2.reconcileDispatch(targetProjectId, {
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

  const handleSaveUserTodo = () => {
    void autoSave.flushUserTodo();
  };

  const handleResetUserTodo = () => {
    setEditTitle(action.title);
    setEditDomain(action.domainScope === "personal" ? "personal" : "work");
    setEditDueDate(initialDueDate);
    setEditNotes(initialNotes);
    setError(null);
  };

  const handleCompleteManual = () => {
    void runAction(async () => {
      if (!(await autoSave.flushCurrent())) return;
      const res = await window.veloom.loom2.completeActionManually(
        targetProjectId,
        action.actionId,
        undefined
      );
      setNotice({
        text: isUserCreated
          ? "已标记完成。"
          : `已标记完成${
              res.clearedBlockingEdgeIds.length ? `，并解除 ${res.clearedBlockingEdgeIds.length} 条阻塞关联` : ""
            }。`,
      });
    });
  };

  const handleDismiss = () => {
    void runAction(async () => {
      const res = await window.veloom.loom2.dismissAction(targetProjectId, {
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
      const res = await window.veloom.loom2.rejectActionAsWrong(targetProjectId, {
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
      await window.veloom.loom2.deleteAction(targetProjectId, action.actionId);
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

  const getEditedPlanSpec = () =>
    buildEditedPlanSpec({
      action,
      planCategory,
      planSummary,
      planDeliverables,
      planStepsText,
      planAcceptanceText,
    });

  const handleSavePlanEdit = () => {
    void autoSave.flushPlan();
  };

  const handleApproveAndRunPlan = () => {
    void runAction(async () => {
      if (!(await autoSave.flushPlan())) return;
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
      if (!(await autoSave.flushDraft())) return;
      await window.veloom.loom2.escalateDraftToPlan(targetProjectId, { actionId: action.actionId });
      setNotice({
        text: "已将该草稿升级为执行方案，原有来龙去脉与文档依据已完整保留。你可以补充产出清单与步骤后启动后台执行。",
      });
    });
  };

  const handleStageDraftRevision = () => {
    void runAction(async () => {
      if (!(await autoSave.flushDraft())) return;
      await onStageDraftToRevision(action.actionId);
    });
  };

  const isLocalWorkspaceDraft =
    action.actionKind === "draft" && action.dispatchPreview?.adapterKind === "local_workspace";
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

  const isSnoozed = isActionSnoozed(action, nowMs);
  const hasStarMapLineage =
    !isUserCreated || action.compiledAnchorIds.length > 0 || action.compiledInferenceIds.length > 0;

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
      dueAt: editDueDate ? `${editDueDate}T18:00:00` : null,
      reasoningView: { ...action.reasoningView, goal: editNotes.trim() },
    });
  };

  const handleToggleDomainScope = () => {
    const nextScope = action.domainScope === "personal" ? "work" : "personal";
    void runAction(async () => {
      if (!(await autoSave.flushCurrent())) return;
      await window.veloom.loom2.updateActionDomain(action.actionId, nextScope);
      setNotice({ text: `已将此事项归属调整为「${nextScope === "personal" ? "个人事务" : "工作事项"}」。` });
    });
  };

  const handleSnooze = (preset: "tomorrow_morning" | "next_monday" | "clear") => {
    const until = preset === "clear" ? null : buildSnoozePreset(preset);
    void runAction(async () => {
      if (!(await autoSave.flushCurrent())) return;
      await window.veloom.loom2.snoozeAction(action.actionId, until);
      setNotice({ text: until ? `已延后处理至 ${formatShortTime(until)}。` : "已解除延后，重新回到待处理列表。" });
    });
  };

  return (
    <div className="lv2-page">
      <TodoDetailToolbar
        action={action}
        isUserCreated={isUserCreated}
        isUserEditableTodo={isUserEditableTodo}
        userEditDirty={userEditDirty}
        canSaveEdit={Boolean(editTitle.trim())}
        isClosed={isClosed}
        isSnoozed={isSnoozed}
        hasStarMapLineage={hasStarMapLineage}
        busy={busy}
        onToggleDomainScope={handleToggleDomainScope}
        onResetUserTodo={handleResetUserTodo}
        onSaveUserTodo={handleSaveUserTodo}
        onCompleteManual={handleCompleteManual}
        onReopen={() =>
          void runAction(async () => {
            await window.veloom.loom2.reopenAction(action.actionId);
            setNotice({ text: "已重新打开该待办。" });
          })
        }
        onSnooze={handleSnooze}
        onDelegateToQuickAi={onDelegateTodoToQuickAi ? handleDelegateWithLatestContext : undefined}
        onInspectStarMap={() => onInspectStarMap(action.actionId)}
        onBackToList={() => {
          void autoSave.flushCurrent().then((saved) => {
            if (saved) onBackToList();
          });
        }}
        onToggleDelete={() => {
          setDeleteConfirmOpen((v) => !v);
          setDismissOpen(false);
          setRejectOpen(false);
        }}
        onToggleDismiss={() => {
          setDismissOpen((v) => !v);
          setRejectOpen(false);
          setDeleteConfirmOpen(false);
        }}
        onToggleReject={() => {
          setRejectOpen((v) => !v);
          setDismissOpen(false);
          setDeleteConfirmOpen(false);
        }}
      />

      <div className="lv2-scroll-body">
        <div className="lv2-center-column">
          <TodoInlineActionPrompts
            isUserCreated={isUserCreated}
            busy={busy}
            dismissOpen={dismissOpen}
            suppressCategory={suppressCategory}
            suppressStatement={suppressStatement}
            rejectOpen={rejectOpen}
            rejectReason={rejectReason}
            deleteConfirmOpen={deleteConfirmOpen}
            onCloseDelete={() => setDeleteConfirmOpen(false)}
            onCloseDismiss={() => setDismissOpen(false)}
            onCloseReject={() => setRejectOpen(false)}
            onChangeSuppressCategory={setSuppressCategory}
            onChangeSuppressStatement={setSuppressStatement}
            onChangeRejectReason={setRejectReason}
            onConfirmDelete={handleDelete}
            onConfirmDismiss={handleDismiss}
            onConfirmReject={handleRejectAsWrong}
          />

          <TodoActionBriefAndAlerts
            action={action}
            busy={busy}
            hideHeadingAndBrief={isUserEditableTodo}
            cycleFeedback={cycleFeedback}
            onClearCycleFeedback={onClearCycleFeedback}
            notice={notice}
            onClearNotice={() => setNotice(null)}
            error={error}
            unknownAttempt={unknownAttempt}
            reconcileReceiptId={reconcileReceiptId}
            onChangeReconcileReceiptId={setReconcileReceiptId}
            onReconcile={handleReconcile}
            onSelectAction={onSelectAction}
            onOpenLoomDoc={onOpenLoomDoc}
            onOpenSpaceFile={onOpenSpaceFile}
          />

          {isUserEditableTodo && (
            <TodoUserDetailEditor
              title={editTitle}
              domain={editDomain}
              dueDate={editDueDate}
              notes={editNotes}
              dirty={userEditDirty}
              saving={autoSave.savingUserTodo}
              busy={busy}
              isClosed={isClosed}
              onChangeTitle={setEditTitle}
              onChangeDomain={setEditDomain}
              onChangeDueDate={setEditDueDate}
              onChangeNotes={setEditNotes}
              onSaveShortcut={handleSaveUserTodo}
            />
          )}

          {/* Interactive Work Surface by Action Kind */}
          {action.actionKind === "decision" && (
            <TodoDecisionCard
              action={action}
              isClosed={isClosed}
              busy={busy}
              chosenOptionId={chosenOptionId}
              customSummary={customSummary}
              decisionRationale={decisionRationale}
              onSelectOption={(optionId) => {
                setChosenOptionId(optionId);
                setCustomSummary("");
              }}
              onChangeCustomSummary={setCustomSummary}
              onChangeRationale={setDecisionRationale}
              onDecide={handleDecide}
            />
          )}

          {action.actionKind === "draft" && (
            <TodoReviewHubDraftCard
              action={action}
              isClosed={isClosed}
              busy={busy}
              draftBuffer={draftBuffer}
              draftDirty={draftDirty || senderChanged}
              mail={isMailDraft ? { accounts: mailAccounts, selectedId: mailAccountId, onSelect: setMailAccountId } : undefined}
              isLocalWorkspaceDraft={isLocalWorkspaceDraft}
              isLocalPatchDraft={isLocalPatchDraft}
              patchOriginalText={patchOriginalText}
              labels={TODO_WORKFLOW_LABELS}
              onChangeDraft={(value) => {
                setDraftBuffer(value);
                setDraftDirty(true);
              }}
              onCopyDraft={() => void handleCopyDraft()}
              onStageDraftRevision={handleStageDraftRevision}
              onOpenQuickChatPrompt={onOpenQuickChatPrompt}
              onEscalateDraftToPlan={handleEscalateDraftToPlan}
              onSaveDraft={handleSaveDraft}
              onAuthorizeDispatch={handleAuthorizeDispatch}
              onExportDeliverable={handleExportDeliverable}
            />
          )}

          {action.actionKind === "plan" && (
            <TodoReviewHubPlanCard
              action={action}
              isClosed={isClosed}
              busy={busy}
              planCategory={planCategory}
              planSummary={planSummary}
              planDeliverables={planDeliverables}
              planStepsText={planStepsText}
              planAcceptanceText={planAcceptanceText}
              planDirty={planDirty}
              readyProviders={readyProviders}
              selectedPlanProvider={selectedPlanProvider}
              acceptNote={acceptNote}
              isPlanExecuting={isPlanExecuting}
              isPlanAwaitingReview={isPlanAwaitingReview}
              showPlanArtifactsCard={showPlanArtifactsCard}
              labels={TODO_WORKFLOW_LABELS}
              onChangeSummary={(val) => {
                setPlanSummary(val);
                setPlanDirty(true);
              }}
              onAddDeliverable={() => {
                setPlanDeliverables((prev) => [...prev, { path: "", description: "" }]);
                setPlanDirty(true);
              }}
              onUpdateDeliverable={(idx, field, val) => {
                setPlanDeliverables((prev) =>
                  prev.map((d, i) => (i === idx ? { ...d, [field]: val } : d))
                );
                setPlanDirty(true);
              }}
              onRemoveDeliverable={(idx) => {
                setPlanDeliverables((prev) => prev.filter((_, i) => i !== idx));
                setPlanDirty(true);
              }}
              onChangeSteps={(val) => {
                setPlanStepsText(val);
                setPlanDirty(true);
              }}
              onChangeAcceptance={(val) => {
                setPlanAcceptanceText(val);
                setPlanDirty(true);
              }}
              onChangeProvider={setSelectedPlanProvider}
              onChangeAcceptNote={setAcceptNote}
              onSavePlanEdit={handleSavePlanEdit}
              onApproveAndRunPlan={handleApproveAndRunPlan}
              onAcceptPlan={handleAcceptPlan}
              onOpenPlanQuickPanel={onOpenPlanQuickPanel}
              onOpenSpaceFile={onOpenSpaceFile}
              onExportDeliverable={handleExportDeliverable}
            />
          )}

        </div>
      </div>
    </div>
  );
}
