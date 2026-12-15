import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckSquare,
  ChevronDown,
  ListFilter,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared";
import type { LoomActionItem, LoomDomainScope } from "../../../shared/src/Types.js";
import { currentSuggestions } from "./CoreOverview.js";
import { confirmAction } from "./ConfirmDialog.js";
import { CoreBriefStrip } from "./CoreBriefPanel.js";
import { FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { useFloatingToast } from "./FloatingToast.js";
import type { LoomCatalog } from "./LoomCatalog.js";
import { TodoCatalogRow } from "./TodoCatalogRow.js";
import {
  sortTodoActions,
  TODO_SORT_LABELS,
  TodoBatchBar,
  todoScheduleItems,
  type TodoSortMode,
} from "./TodoCatalogControls.js";
import {
  computeSnoozeUntilIso,
  computeTodoCategoryCounts,
  extractUserTodoNotes,
  filterTodosByCategory,
  formatShortTime,
  isOpenStatus,
  isUserOrigin,
  todoDueLabel,
  TODO_CATEGORY_LABEL,
  type TodoSidebarCategory,
} from "./TodoReviewHubHelpers.js";

function TodoChecklistMark() {
  return (
    <span className="lv2-empty-constellation" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
        <rect
          x="14"
          y="13"
          width="36"
          height="38"
          rx="9"
          stroke="currentColor"
          strokeOpacity="0.24"
          strokeWidth="1.5"
        />
        <path
          d="M23 26.5L26 29.5L31.5 23.5"
          stroke="var(--vl-accent-blue)"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M35.5 26.5H42.5"
          stroke="currentColor"
          strokeOpacity="0.52"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="26.5" cy="37.5" r="2.5" stroke="currentColor" strokeOpacity="0.32" strokeWidth="1.5" />
        <path
          d="M35.5 37.5H42.5"
          stroke="currentColor"
          strokeOpacity="0.28"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

const domains = { open: "全部", work: "工作", personal: "个人" };
type DomainFilter = keyof typeof domains;
export type TodoListState = {
  sortMode: TodoSortMode;
  domain: DomainFilter;
  category: TodoSidebarCategory;
  scrollTop: number;
};

export interface TodoCatalogListProps {
  actions: LoomActionItem[];
  documents?: CoreDocument[];
  catalog?: LoomCatalog;
  listState?: React.MutableRefObject<TodoListState | null>;
  loadError?: string;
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
  catalog,
  listState,
  loadError,
  nowMs,
  activeCategory,
  searchQuery,
  loading = false,
  cycleFeedback,
  noticeText,
  onClearCycleFeedback,
  onClearNotice,
  onSearchQueryChange,
  onSelectCategory,
  onSelectAction,
  onStartCreate,
  onRefresh,
  onCompleteTodo,
  onReopenTodo,
  onDeleteTodo,
  onDelegateTodoToQuickAi,
}: TodoCatalogListProps) {
  const toast = useFloatingToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<TodoSortMode>(listState?.current?.sortMode ?? "default");
  const [secondaryDomain, setSecondaryDomain] = useState<DomainFilter>(listState?.current?.domain ?? "open");
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const category = activeCategory === "closed" || activeCategory === "snoozed" ? activeCategory : "open";
  const domain: DomainFilter =
    activeCategory === "work" || activeCategory === "personal" || activeCategory === "open"
      ? activeCategory
      : secondaryDomain;
  const categoryCounts = useMemo(() => computeTodoCategoryCounts(actions, nowMs), [actions, nowMs]);
  const proposals = useMemo(
    () => new Map(!catalog && documents ? documents.flatMap(currentSuggestions).map((p) => [p.id, p]) : []),
    [catalog, documents]
  );
  const visibleActions = useMemo(() => {
    const filtered = filterTodosByCategory(actions, activeCategory, searchQuery, nowMs);
    return sortTodoActions(
      domain === "open" ? filtered : filtered.filter((row) => row.domainScope === domain),
      sortMode
    );
  }, [actions, activeCategory, domain, searchQuery, nowMs, sortMode]);
  const selectable = useMemo(
    () => visibleActions.filter((a) => isUserOrigin(a) && a.actionKind === "todo"),
    [visibleActions]
  );
  const selectedItems = selectable.filter((a) => selectedIds.includes(a.actionId));
  const selecting = selectionMode && (selectable.length >= 2 || batchBusy);

  useEffect(() => {
    if (!selectionMode || batchBusy) return;
    if (selectable.length < 2) {
      setSelectionMode(false);
      setSelectedIds([]);
    } else {
      setSelectedIds((ids) => ids.filter((id) => selectable.some((a) => a.actionId === id)));
    }
  }, [selectionMode, selectable, batchBusy]);

  // Remember only view preferences and the scroll offset while visiting a detail.
  const lastQuery = useRef(searchQuery);
  useLayoutEffect(() => {
    const saved = listState?.current;
    const restore =
      saved?.category === activeCategory &&
      saved.domain === domain &&
      saved.sortMode === sortMode &&
      lastQuery.current === searchQuery;
    const top = restore ? saved.scrollTop : 0;
    lastQuery.current = searchQuery;
    if (scrollRef.current) scrollRef.current.scrollTop = top;
    if (listState) listState.current = { sortMode, domain, category: activeCategory, scrollTop: top };
  }, [activeCategory, domain, sortMode, searchQuery, listState, !!visibleActions.length]);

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

  const defaultDomain: LoomDomainScope = domain === "personal" ? "personal" : "work";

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

  const handleRowComplete = async (item: LoomActionItem) => {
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

  const handleRowReopen = async (item: LoomActionItem) => {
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

  const setDueDate = async (item: LoomActionItem, dueAt: string | null) => {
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

  const snooze = async (item: LoomActionItem, snoozedUntil: string | null) => {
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

  const handleDelete = async (target: LoomActionItem) => {
    if (
      busyId ||
      !(await confirmAction({
        title: "删除这条待办？",
        description: target.title,
        confirmLabel: "删除",
        tone: "danger",
      }))
    )
      return;
    setBusyId(target.actionId);
    try {
      await onDeleteTodo(target);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除待办失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleRowDismiss = async (item: LoomActionItem) => {
    if (busyId) return;
    setBusyId(item.actionId);
    try {
      await window.veloom.loom2.dismissAction(GLOBAL_LOOM_ID, { actionId: item.actionId });
      await onRefresh();
      toast.info(`已暂不处理「${item.shortLabel || item.title}」`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : "操作失败");
    } finally {
      setBusyId(null);
    }
  };

  const aiReminderMenu = (item: LoomActionItem): FileMenuItem[] => {
    const items: FileMenuItem[] = [];
    if (isOpenStatus(item.status)) {
      items.push(
        { label: "标记已完成", icon: <Check size={14} />, run: () => void handleRowComplete(item) },
        { label: "暂不处理", icon: <X size={14} />, run: () => void handleRowDismiss(item) }
      );
    } else if (item.status !== "dispatched") {
      items.push({ label: "重新打开", icon: <RotateCcw size={14} />, run: () => void handleRowReopen(item) });
    }
    return items;
  };

  const manualMenu = (item: LoomActionItem) => {
    const items: FileMenuItem[] = [];
    if (isOpenStatus(item.status)) {
      if (onDelegateTodoToQuickAi)
        items.push(
          {
            label: "询问 AI",
            icon: <Sparkles size={14} />,
            run: () => onDelegateTodoToQuickAi(item),
          },
          null
        );
      items.push(
        ...todoScheduleItems(
          item,
          nowMs,
          (due) => void setDueDate(item, due),
          (until) => void snooze(item, until)
        ),
        null
      );
    } else if (item.status !== "dispatched") {
      items.push(
        { label: "重新打开", icon: <RotateCcw size={14} />, run: () => void handleRowReopen(item) },
        null
      );
    }
    items.push({
      label: "删除待办",
      icon: <Trash2 size={14} />,
      danger: true,
      run: () => void handleDelete(item),
    });
    return items;
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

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
    if (!selectedItems.length || batchBusy || category === "closed") return;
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
    if (
      !selectedItems.length ||
      batchBusy ||
      !(await confirmAction({
        title: `删除选中的 ${selectedItems.length} 条待办？`,
        description: "删除后无法恢复。",
        confirmLabel: "删除",
        tone: "danger",
      }))
    )
      return;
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
    const title =
      names.length === 1 ? `处理文件：${names[0]}` : `处理 ${names.length} 个文件（${names[0]} 等）`;
    const notes = paths.length ? `关联文件：\n${paths.join("\n")}` : `关联文件：${names.join("、")}`;
    if (await handleQuickCreate({ title, domainScope: defaultDomain, dueAt: null, notes })) {
      toast.success(`已从拖入文件创建待办「${title}」`);
    }
  };

  const statusMenu: FileMenuItem[] = [
    ...(["open", "snoozed", "closed"] as const).map((key) => ({
      label: `${TODO_CATEGORY_LABEL[key]} ${categoryCounts[key]}`,
      checked: category === key,
      run: () => {
        setSecondaryDomain(domain);
        onSelectCategory?.(key === "open" ? domain : key);
      },
    })),
    null,
    {
      label: TODO_CATEGORY_LABEL.deliveries,
      checked: activeCategory === "deliveries",
      run: () => onSelectCategory?.("deliveries"),
    },
  ];
  const filters: FileMenuItem[] = [];
  if (onSelectCategory) {
    for (const key of Object.keys(domains) as DomainFilter[])
      filters.push({
        label: domains[key],
        checked: key === domain,
        run: () => (category === "open" ? onSelectCategory(key) : setSecondaryDomain(key)),
      });
    filters.push(null);
  }
  for (const key of Object.keys(TODO_SORT_LABELS) as TodoSortMode[])
    filters.push({
      label: TODO_SORT_LABELS[key],
      checked: key === sortMode,
      run: () => setSortMode(key),
    });
  if (selectable.length >= 2)
    filters.push(null, {
      label: "批量管理待办",
      icon: <CheckSquare size={14} />,
      disabled: !!busyId,
      run: () => {
        setSelectionMode(true);
        setSelectedIds([]);
      },
    });
  const statusLabel = TODO_CATEGORY_LABEL[category];
  const statusText = (
    <>
      <span className="vl-capsule-title">{statusLabel}</span>
      <span className="vl-capsule-count">{visibleActions.length}</span>
    </>
  );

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
      {selecting ? (
        <TodoBatchBar
          selectedCount={selectedItems.length}
          allSelected={selectedItems.length === selectable.length}
          busy={batchBusy}
          canComplete={category !== "closed"}
          onToggleSelectAll={() =>
            setSelectedIds(
              selectedItems.length === selectable.length ? [] : selectable.map((a) => a.actionId)
            )
          }
          onBatchComplete={() => void handleBatchComplete()}
          onBatchSnoozeTomorrow={() => void handleBatchSnoozeTomorrow()}
          onBatchDelete={() => void handleBatchDelete()}
          onExit={() => {
            setSelectionMode(false);
            setSelectedIds([]);
          }}
        />
      ) : (
        <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办列表操作">
          <div className="vl-catalog-start">
            {onSelectCategory ? (
              <FileMenuButton
                label="待办状态"
                className="vl-capsule-pill vl-capsule-identity"
                items={statusMenu}
              >
                {statusText}
                <ChevronDown size={14} />
              </FileMenuButton>
            ) : (
              <div className="vl-capsule-pill vl-capsule-identity">{statusText}</div>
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
            <FileMenuButton
              label="筛选与排序"
              title={`筛选与排序 · ${domains[domain]} · ${TODO_SORT_LABELS[sortMode]}`}
              className={`vl-capsule-pill vl-capsule-neutral${domain === "open" ? " vl-capsule-icon" : ""}${sortMode !== "default" || domain !== "open" ? " is-active" : ""}`}
              items={filters}
            >
              <ListFilter size={15} />
              {domain !== "open" && domains[domain]}
            </FileMenuButton>
            <button type="button" className="vl-capsule-pill vl-capsule-primary" onClick={onStartCreate}>
              <Plus size={15} />
              <span>新建待办</span>
            </button>
          </div>
        </div>
      )}

      {!selecting && !loadError && activeCategory === "open" && !searchQuery.trim() && <CoreBriefStrip />}
      {visibleActions.length === 0 ? (
        <div className="lv2-todo-stage-wrap">
          <div className="lv2-todo-stage-frame">
            <div className="lv2-empty-stage">
              <TodoChecklistMark />
              <h3>
                {loading
                  ? "正在读取待办…"
                  : loadError
                    ? "未能读取待办"
                    : searchQuery.trim() || domain !== "open"
                      ? "没有符合条件的待办"
                      : `暂无${statusLabel}的待办`}
              </h3>
              {loadError && !loading && (
                <>
                  <p role="alert">{loadError}</p>
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-neutral"
                    onClick={() => void onRefresh()}
                  >
                    重试
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div
          className="vl-todo-catalog-scroll"
          ref={scrollRef}
          onScroll={(event) => {
            if (listState?.current) listState.current.scrollTop = event.currentTarget.scrollTop;
          }}
        >
          <div className="vl-todo-table" role="list" aria-label={`${statusLabel}列表`}>
            {visibleActions.map((item) => {
              const task = catalog?.tasks.get(item.actionId);
              const fallback = proposals.get(item.actionId);
              const isPureAiReminder =
                !isUserOrigin(item) &&
                item.origin === "ai" &&
                item.actionKind === "todo" &&
                !(task && task.proposals.some((p) => p.kind !== "todo")) &&
                !(fallback && fallback.kind !== "todo");
              const rowMenu =
                !busyId && !selecting
                  ? isUserOrigin(item)
                    ? manualMenu(item)
                    : isPureAiReminder
                      ? aiReminderMenu(item)
                      : undefined
                  : undefined;
              return (
                <TodoCatalogRow
                  key={item.actionId}
                  item={item}
                  nowMs={nowMs}
                  selecting={selecting}
                  task={task}
                  fallback={fallback}
                  disabled={!!busyId || batchBusy}
                  selected={selectedIds.includes(item.actionId)}
                  menu={rowMenu}
                  select={() => toggleSelect(item.actionId)}
                  open={() => onSelectAction(item.actionId)}
                  complete={() => void handleRowComplete(item)}
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
