import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpDown,
  Briefcase,
  Check,
  CheckCircle2,
  CheckSquare,
  Clock,
  FileText,
  Inbox,
  ListChecks,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Trash2,
  User,
  X,
} from "lucide-react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { currentSuggestions, priorityLabel } from "./CoreOverview.js";
import type { LoomActionItem, LoomDomainScope } from "../../../shared/src/Types.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  sortTodoActions,
  TODO_SORT_LABELS,
  TodoBatchBar,
  TodoInlineScheduleMenu,
  type TodoSortMode,
} from "./TodoCatalogControls.js";
import {
  computeSnoozeUntilIso,
  computeTodoCategoryCounts,
  extractUserTodoNotes,
  filterTodosByCategory,
  formatShortTime,
  getOriginBadgeLabel,
  isActionSnoozed,
  isOpenStatus,
  isUserOrigin,
  todoDueLabel,
  todoOverdue,
  STATUS_LABEL,
  TODO_CATEGORY_LABEL,
  type TodoSidebarCategory,
} from "./TodoReviewHubHelpers.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";

function TodoChecklistMark() {
  return (
    <span className="lv2-empty-constellation" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
        <rect x="14" y="13" width="36" height="38" rx="9" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.5" />
        <path d="M23 26.5L26 29.5L31.5 23.5" stroke="var(--vl-accent-blue)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M35.5 26.5H42.5" stroke="currentColor" strokeOpacity="0.52" strokeWidth="2" strokeLinecap="round" />
        <circle cx="26.5" cy="37.5" r="2.5" stroke="currentColor" strokeOpacity="0.32" strokeWidth="1.5" />
        <path d="M35.5 37.5H42.5" stroke="currentColor" strokeOpacity="0.28" strokeWidth="2" strokeLinecap="round" />
      </svg>
    </span>
  );
}

const CATEGORY_ICON: Record<TodoSidebarCategory, React.ComponentType<{ size?: number }>> = {
  open: Inbox,
  work: Briefcase,
  personal: User,
  snoozed: Clock,
  closed: CheckCircle2,
};

import { TodoCorrection } from "./MatterCorrection.js";
import { CoreBriefStrip } from "./CoreBriefPanel.js";

export interface TodoCatalogListProps {
  actions: LoomActionItem[];
  documents?: CoreDocument[];
  nowMs: number;
  activeCategory: TodoSidebarCategory;
  searchQuery: string;
  loading?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  noticeText?: string | null;
  onClearCycleFeedback?: () => void;
  onClearNotice?: () => void;
  onSearchQueryChange: (query: string) => void;
  onSelectCategory?: (category: TodoSidebarCategory) => void;
  onSelectAction: (actionId: string) => void;
  onStartCreate: () => void;
  onRefresh: () => Promise<void> | void;
  onRunFastCycle: () => Promise<void>;
  onOpenLoomPanorama: () => void;
  onCompleteTodo: (action: LoomActionItem) => Promise<void>;
  onReopenTodo?: (action: LoomActionItem) => Promise<void>;
  onDeleteTodo: (action: LoomActionItem) => Promise<void>;
  onDelegateTodoToQuickAi?: (action: LoomActionItem) => void;
}

export function TodoCatalogList({
  actions,
  documents,
  nowMs,
  activeCategory,
  searchQuery,
  loading = false,
  runningCycle,
  cycleFeedback,
  noticeText,
  onClearCycleFeedback,
  onClearNotice,
  onSearchQueryChange,
  onSelectCategory,
  onSelectAction,
  onStartCreate,
  onRefresh,
  onRunFastCycle,
  onOpenLoomPanorama,
  onCompleteTodo,
  onReopenTodo,
  onDeleteTodo,
  onDelegateTodoToQuickAi,
}: TodoCatalogListProps) {
  const toast = useFloatingToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LoomActionItem | null>(null);
  const [sortMode, setSortMode] = useState<TodoSortMode>("default");
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [scheduleMenuRowId, setScheduleMenuRowId] = useState<string | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const sortMenuRef = useRef<HTMLDivElement | null>(null);

  // Route residual cycleFeedback & noticeText props cleanly into unified floating toasts
  useEffect(() => {
    if (!cycleFeedback?.text) return;
    if (cycleFeedback.tone === "error") toast.error(cycleFeedback.text);
    else toast.info(cycleFeedback.text);
    onClearCycleFeedback?.();
  }, [cycleFeedback, onClearCycleFeedback, toast]);

  useEffect(() => {
    if (!noticeText) return;
    toast.info(noticeText);
    onClearNotice?.();
  }, [noticeText, onClearNotice, toast]);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(e.target as Node)) setSortMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSortMenuOpen(false);
    };
    const onBlur = () => setSortMenuOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [sortMenuOpen]);

  const categoryCounts = useMemo(() => computeTodoCategoryCounts(actions, nowMs), [actions, nowMs]);
  const categoryFilterItems = useMemo<ViewFilterItem[]>(
    () => [
      { id: "open", label: "待处理", title: "待处理事项", count: categoryCounts.open, active: activeCategory === "open", onSelect: () => onSelectCategory?.("open") },
      { id: "work", label: "工作", title: "工作相关待办", count: categoryCounts.work, active: activeCategory === "work", onSelect: () => onSelectCategory?.("work") },
      { id: "personal", label: "个人", title: "个人事务待办", count: categoryCounts.personal, active: activeCategory === "personal", onSelect: () => onSelectCategory?.("personal") },
      { id: "snoozed", label: "已延后", title: "已延后处理的事项", count: categoryCounts.snoozed, active: activeCategory === "snoozed", separatorBefore: true, onSelect: () => onSelectCategory?.("snoozed") },
      { id: "closed", label: "已闭环", title: "已完成或已闭环记录", count: categoryCounts.closed, active: activeCategory === "closed", onSelect: () => onSelectCategory?.("closed") },
    ],
    [activeCategory, categoryCounts, onSelectCategory]
  );

  const proposals = useMemo(() => new Map(documents?.flatMap(currentSuggestions).map(p => [p.id, p])), [documents]);
  const visibleActions = useMemo(() => {
    const filtered = filterTodosByCategory(actions, activeCategory, searchQuery, nowMs);
    return sortTodoActions(filtered, sortMode);
  }, [actions, activeCategory, searchQuery, nowMs, sortMode]);

  useEffect(() => {
    setSelectedIds((prev) => prev.filter((id) => visibleActions.some((a) => a.actionId === id)));
  }, [visibleActions]);

  const CategoryIcon = CATEGORY_ICON[activeCategory];
  const categoryTitle = TODO_CATEGORY_LABEL[activeCategory];
  const defaultDomain: LoomDomainScope = activeCategory === "personal" ? "personal" : "work";

  const handleQuickCreate = async (input: {
    title: string;
    domainScope: LoomDomainScope;
    dueAt: string | null;
    notes?: string;
  }): Promise<boolean> => {
    try {
      await window.veloom.loom2.createManualTodo(input);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "创建待办失败");
      return false;
    }
    try {
      await onRefresh();
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "刷新待办列表失败");
    }
    return true;
  };

  const handleRowComplete = async (event: React.MouseEvent, item: LoomActionItem) => {
    event.stopPropagation();
    if (busyId) return;
    setBusyId(item.actionId);
    try {
      await onCompleteTodo(item);
      toast.show(`已完成「${item.shortLabel || item.title}」`, {
        tone: "success",
        durationMs: 5200,
        action: {
          label: "撤销",
          onClick: () => {
            void (async () => {
              try {
                if (onReopenTodo) await onReopenTodo(item);
                else {
                  await window.veloom.loom2.reopenAction(item.actionId);
                  await onRefresh();
                }
              } catch (err) {
                toast.error(err instanceof Error ? err.message : "撤销失败");
              }
            })();
          },
        },
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "标记完成失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleRowReopen = async (event: React.MouseEvent, item: LoomActionItem) => {
    event.stopPropagation();
    if (busyId) return;
    setBusyId(item.actionId);
    try {
      if (onReopenTodo) await onReopenTodo(item);
      else {
        await window.veloom.loom2.reopenAction(item.actionId);
        await onRefresh();
      }
      toast.info(`已重新打开「${item.shortLabel || item.title}」`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "重新打开失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleInlineDueDate = async (item: LoomActionItem, dueAt: string | null) => {
    setBusyId(item.actionId);
    try {
      await window.veloom.loom2.updateManualTodo({
        actionId: item.actionId,
        title: item.title,
        domainScope: item.domainScope,
        notes: extractUserTodoNotes(item),
        dueAt,
      });
      await onRefresh();
      toast.info(dueAt ? `已设置截止日期 ${todoDueLabel(dueAt)}` : "已清除截止日期");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "更新截止日期失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleInlineSnooze = async (item: LoomActionItem, snoozedUntil: string | null) => {
    setBusyId(item.actionId);
    try {
      await window.veloom.loom2.snoozeAction(item.actionId, snoozedUntil);
      await onRefresh();
      toast.info(snoozedUntil ? `已延后至 ${formatShortTime(snoozedUntil)}` : "已恢复到待处理列表");
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "更新延后状态失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete || busyId) return;
    const target = confirmDelete;
    setBusyId(target.actionId);
    try {
      await onDeleteTodo(target);
      setConfirmDelete(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除待办失败");
    } finally {
      setBusyId(null);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const selectedItems = useMemo(
    () => visibleActions.filter((a) => isUserOrigin(a) && selectedIds.includes(a.actionId)),
    [visibleActions, selectedIds]
  );

  const handleBatchComplete = async () => {
    const targets = selectedItems.filter((a) => isOpenStatus(a.status) && a.actionKind === "todo");
    if (!targets.length || batchBusy) return;
    setBatchBusy(true);
    try {
      for (const item of targets) await onCompleteTodo(item);
      setSelectedIds([]);
      setSelectionMode(false);
      toast.success(`已批量完成 ${targets.length} 项待办`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "部分待办未更新");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchSnoozeTomorrow = async () => {
    if (!selectedItems.length || batchBusy) return;
    setBatchBusy(true);
    try {
      const until = computeSnoozeUntilIso("tomorrow_morning");
      for (const item of selectedItems) {
        await window.veloom.loom2.snoozeAction(item.actionId, until);
      }
      await onRefresh();
      setSelectedIds([]);
      setSelectionMode(false);
      toast.info(`已将 ${selectedItems.length} 项待办延后到明天 09:00`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "部分待办未更新");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchDelete = async () => {
    if (!selectedItems.length || batchBusy) return;
    setBatchBusy(true);
    try {
      const count = selectedItems.length;
      for (const item of selectedItems) await onDeleteTodo(item);
      setSelectedIds([]);
      setSelectionMode(false);
      toast.info(`已批量删除 ${count} 项待办`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "部分待办未更新");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleDropFiles = async (event: React.DragEvent) => {
    event.preventDefault();
    setDropActive(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (!files.length) return;
    const paths = window.veloom?.quickInbox?.getDroppedFilePaths?.(files) ?? [];
    const names = files.map((f) => f.name).filter(Boolean);
    if (!names.length) return;
    const title = names.length === 1 ? `处理文件：${names[0]}` : `处理 ${names.length} 个文件（${names[0]} 等）`;
    const notes = paths.length ? `关联文件：\n${paths.join("\n")}` : `关联文件：${names.join("、")}`;
    if (await handleQuickCreate({ title, domainScope: defaultDomain, dueAt: null, notes })) {
      toast.success(`已从拖入文件创建待办「${title}」`);
    }
  };

  const getRowSummary = (item: LoomActionItem): string => {
    if (isUserOrigin(item)) return extractUserTodoNotes(item);
    return (item.reasoningView.origin || item.reasoningView.considerations || "").trim();
  };

  const getRowTimeOrStatus = (item: LoomActionItem): { text: string; tone?: "blue" | "success" | "warn" | "muted" } => {
    if (!isOpenStatus(item.status)) {
      return { text: `${STATUS_LABEL[item.status]} · ${formatShortTime(item.updatedAt)}`, tone: "muted" };
    }
    if (isActionSnoozed(item, nowMs) && item.snoozedUntil) {
      return { text: `延后至 ${formatShortTime(item.snoozedUntil)}`, tone: "muted" };
    }
    if (item.status === "executing") return { text: "后台执行中…", tone: "blue" };
    if (item.status === "awaiting_review") {
      return { text: `待验收（${item.producedArtifacts.length} 个产物）`, tone: "success" };
    }
    const proposal = proposals.get(item.actionId);
    if (proposal?.due) return { text: proposal.due, tone: proposal.priority === "critical" ? "warn" : undefined };
    if (item.staleNeedsRefresh) return { text: "上游有变动", tone: "warn" };
    if (item.dueAt) {
      const overdue = todoOverdue(item.dueAt, nowMs);
      return { text: `${overdue ? "已逾期 · " : "截止 "}${todoDueLabel(item.dueAt)}`, tone: overdue ? "warn" : undefined };
    }
    if (proposal) return {text: proposal.kind === "decision" ? "待拍板" :
      proposal.state === "preview" ? "待审阅" : "待处理", tone:"muted"};
    return { text: formatShortTime(item.updatedAt), tone: "muted" };
  };

  const emptyCopy = searchQuery.trim()
    ? `没有与「${searchQuery.trim()}」匹配的待办。`
    : activeCategory === "work"
    ? "当前没有待处理的工作事项，可以点击右上角「新建」或手动更新脉络。"
    : activeCategory === "personal"
    ? "当前没有待处理的个人事务，可以点击右上角「新建」记录一条待办。"
    : activeCategory === "snoozed"
    ? "当前没有延后中的待办事项。"
    : activeCategory === "closed"
    ? "还没有已完成或已闭环的待办记录。"
    : "脉络更新后，需要你拍板、审阅或跟进的事项会汇总到这里。也可以点击「新建」手动添加。";

  return (
    <div
      className={`lv2-page vl-management-page vl-todo-catalog-page${dropActive ? " is-drop-active" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          if (!dropActive) setDropActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(e) => void handleDropFiles(e)}
    >
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办列表操作">
        <div className="vl-catalog-start">
          {onSelectCategory ? (
            <ViewFilterStrip ariaLabel="待办分类" items={categoryFilterItems} />
          ) : (
            <div className="vl-capsule-pill vl-capsule-identity">
              <CategoryIcon size={15} />
              <span className="vl-capsule-title">{categoryTitle}</span>
              <span className="vl-capsule-count">{visibleActions.length} 项</span>
            </div>
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              placeholder="搜索待办"
              aria-label="搜索待办"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => onSearchQueryChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <div className="vl-loom-more-wrap" ref={sortMenuRef}>
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon${sortMode !== "default" ? " is-active" : ""}`}
              title={`排序：${TODO_SORT_LABELS[sortMode]}`}
              aria-label={`排序：${TODO_SORT_LABELS[sortMode]}`}
              aria-haspopup="menu"
              aria-expanded={sortMenuOpen}
              onClick={() => setSortMenuOpen((v) => !v)}
            >
              <ArrowUpDown size={15} />
            </button>
            {sortMenuOpen && (
              <div className="vl-dropdown-menu vl-loom-more-menu" role="menu">
                {(Object.entries(TODO_SORT_LABELS) as Array<[TodoSortMode, string]>).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`vl-dropdown-item${sortMode === key ? " is-active" : ""}`}
                    role="menuitemradio"
                    aria-checked={sortMode === key}
                    onClick={() => {
                      setSortMode(key);
                      setSortMenuOpen(false);
                    }}
                  >
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {visibleActions.length > 0 && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon${selectionMode ? " is-active" : ""}`}
              title={selectionMode ? "退出批量选择" : "批量管理待办"}
              aria-label={selectionMode ? "退出批量选择" : "批量管理待办"}
              aria-pressed={selectionMode}
              onClick={() => {
                setSelectionMode((v) => !v);
                setSelectedIds([]);
              }}
            >
              <CheckSquare size={15} />
            </button>
          )}
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="前往脉络"
            aria-label="前往脉络"
            onClick={onOpenLoomPanorama}
          >
            <LoomGraphIcon size={16} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={runningCycle}
            onClick={() => void onRunFastCycle()}
          >
            <Sparkles size={15} />
            <span>{runningCycle ? "检查中…" : "检查更新"}</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新待办列表"
            aria-label="刷新待办列表"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={15} className={loading ? "spin" : undefined} />
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            onClick={onStartCreate}
          >
            <Plus size={15} />
            <span>新建待办</span>
          </button>
        </div>
      </div>

      {selectionMode && (
        <TodoBatchBar
          selectedCount={selectedIds.length}
          allSelected={visibleActions.some(isUserOrigin) && selectedIds.length === visibleActions.filter(isUserOrigin).length}
          busy={batchBusy}
          canComplete={selectedItems.some((a) => isOpenStatus(a.status) && a.actionKind === "todo")}
          onToggleSelectAll={() =>
            setSelectedIds(selectedIds.length === visibleActions.filter(isUserOrigin).length ? [] : visibleActions.filter(isUserOrigin).map((a) => a.actionId))
          }
          onBatchComplete={() => void handleBatchComplete()}
          onBatchSnoozeTomorrow={() => void handleBatchSnoozeTomorrow()}
          onBatchDelete={() => void handleBatchDelete()}
          onExit={() => {
            setSelectionMode(false);
            setSelectedIds([]);
          }}
        />
      )}

      {confirmDelete && (
        <div className="vl-todo-catalog-banners">
          <div className="lv2-inline-confirm">
            <span>确定删除「{confirmDelete.title}」吗？删除后将无法恢复。</span>
            <div className="lv2-action-group">
              <button type="button" className="lv2-btn sm" onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button
                type="button"
                className="lv2-btn sm danger"
                disabled={Boolean(busyId)}
                onClick={() => void handleConfirmDelete()}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}

      {activeCategory==="open" && !searchQuery.trim() && <CoreBriefStrip/>}
      {visibleActions.length === 0 ? (
        <div className="lv2-todo-stage-wrap">
          <div className="lv2-todo-stage-frame">
            <div className="lv2-empty-stage">
              <TodoChecklistMark />
              <h3>
                {searchQuery.trim()
                  ? "没有匹配的待办"
                  : activeCategory === "closed"
                  ? "暂无已闭环事项"
                  : activeCategory === "snoozed"
                  ? "暂无延后事项"
                  : `当前没有${categoryTitle}`}
              </h3>
              <p>{emptyCopy}</p>
              <div className="lv2-empty-actions">
                {searchQuery.trim() ? (
                  <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={() => onSearchQueryChange("")}>
                    <X size={14} />
                    <span>清空搜索</span>
                  </button>
                ) : (
                  <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onStartCreate}>
                    <Plus size={14} />
                    <span>详细表单新建</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="vl-todo-catalog-scroll">
          <div className="vl-todo-table" role="list" aria-label={`${categoryTitle}列表`}>
            <div className="vl-todo-table-columns" aria-hidden="true">
              <span>待办事项</span>
              <span>来源</span>
              <span className="vl-todo-col-domain">归属</span>
              <span>截止 / 状态</span>
              <span className="space-col-actions">操作</span>
            </div>
            {visibleActions.map((item) => {
              const userOrig = isUserOrigin(item);
              const isPersonal = item.domainScope === "personal";
              const open = isOpenStatus(item.status);
              const summary = getRowSummary(item);
              const proposal = proposals.get(item.actionId);
              const priority = proposal && priorityLabel[proposal.priority];
              const risk = !userOrig && item.reasoningView.risks.filter(Boolean).join("。");
              const timeMeta = getRowTimeOrStatus(item);
              const isBusy = busyId === item.actionId;
              const isSelected = selectedIds.includes(item.actionId);
              const canReopen = !open && item.status !== "dispatched";

              return (
                <div
                  key={item.actionId}
                  role="listitem"
                  className={`vl-todo-row${!open ? " is-closed" : ""}${isSelected ? " is-selected" : ""}`}
                >
                  <div className="vl-todo-row-main">
                    {selectionMode && userOrig ? (
                      <button
                        type="button"
                        className="icon-btn-sm"
                        data-tooltip={isSelected ? "取消选择" : "选择此项"}
                        aria-label={isSelected ? `取消选择 ${item.title}` : `选择 ${item.title}`}
                        onClick={() => toggleSelect(item.actionId)}
                      >
                        {isSelected ? <CheckSquare size={15} /> : <Square size={15} />}
                      </button>
                    ) : userOrig && open && item.actionKind === "todo" ? (
                      <button
                        type="button"
                        className="vl-todo-row-check"
                        title="标记完成"
                        aria-label={`标记「${item.title}」为已完成`}
                        disabled={isBusy}
                        onClick={(e) => void handleRowComplete(e, item)}
                      >
                        <Check size={12} />
                      </button>
                    ) : (
                      <span className={`vl-todo-row-glyph${!open ? " is-closed" : ""}`} aria-hidden="true">
                        {!open ? (
                          <CheckCircle2 size={16} />
                        ) : item.actionKind === "plan" ? (
                          <ListChecks size={16} />
                        ) : item.actionKind === "draft" ? (
                          <FileText size={16} />
                        ) : (
                          <Sparkles size={15} />
                        )}
                      </span>
                    )}

                    <button
                      type="button"
                      className="vl-todo-row-open"
                      onClick={() => (selectionMode && userOrig ? toggleSelect(item.actionId) : onSelectAction(item.actionId))}
                    >
                      <strong className="vl-todo-row-title">{priority && <b className="vl-todo-emphasis">{priority} · </b>}{item.title}</strong>
                      {(summary || risk) && <small className="vl-todo-row-summary">
                        {risk && <b className="vl-todo-emphasis" title={risk}>可能含敏感信息 · </b>}{summary}
                      </small>}
                    </button>
                  </div>

                  <div className="vl-todo-row-cell">
                    <span className={`lv2-badge ${userOrig ? "origin-user" : `kind-${item.actionKind}`}`}>
                      {userOrig ? <User size={10} /> : <Sparkles size={10} />}
                      {proposal?.kind === "patch" ? "修改预览" : getOriginBadgeLabel(item)}
                    </span>
                  </div>

                  <div className="vl-todo-row-cell vl-todo-row-domain">
                    <span className={`vl-domain-badge ${isPersonal ? "is-personal" : "is-work"}`}>
                      {isPersonal ? "个人" : "工作"}
                    </span>
                  </div>

                  <div className="vl-todo-row-time-wrap">
                    {open && userOrig ? (
                      <button
                        type="button"
                        className={`vl-todo-row-time is-clickable${timeMeta.tone ? ` is-${timeMeta.tone}` : ""}`}
                        title="点击快捷修改截止时间或延后提醒"
                        disabled={isBusy}
                        onClick={(e) => {
                          e.stopPropagation();
                          setScheduleMenuRowId((cur) => (cur === item.actionId ? null : item.actionId));
                        }}
                      >
                        {timeMeta.text}
                      </button>
                    ) : (
                      <div className={`vl-todo-row-time${timeMeta.tone ? ` is-${timeMeta.tone}` : ""}`}>
                        {timeMeta.text}
                      </div>
                    )}
                    {scheduleMenuRowId === item.actionId && (
                      <TodoInlineScheduleMenu
                        item={item}
                        nowMs={nowMs}
                        onClose={() => setScheduleMenuRowId(null)}
                        onSetDueDate={(dueAt) => handleInlineDueDate(item, dueAt)}
                        onSnooze={(until) => handleInlineSnooze(item, until)}
                      />
                    )}
                  </div>

                  <div className="vl-todo-row-actions">
                    {!userOrig && open && <TodoCorrection item={item}/>}
                    {userOrig && canReopen && (
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="重新打开为待处理"
                        aria-label={`重新打开「${item.title}」`}
                        disabled={isBusy}
                        onClick={(e) => void handleRowReopen(e, item)}
                      >
                        <RotateCcw size={14} />
                      </button>
                    )}
                    {userOrig && open && onDelegateTodoToQuickAi && (
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="交给 AI 处理"
                        aria-label={`把「${item.title}」交给 AI 处理`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDelegateTodoToQuickAi(item);
                        }}
                      >
                        <Sparkles size={14} />
                      </button>
                    )}
                    {userOrig ? <button
                      type="button"
                      className="icon-btn-sm vl-todo-row-delete"
                      title="删除待办"
                      aria-label={`删除「${item.title}」`}
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDelete(item);
                      }}
                    >
                      <Trash2 size={14} />
                    </button> : <button className="icon-btn-sm" title="查看判断依据" onClick={() => onSelectAction(item.actionId)}>
                      <LoomGraphIcon size={15}/>
                    </button>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
