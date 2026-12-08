import React, { useMemo, useState } from "react";
import {
  Briefcase,
  Check,
  CheckCircle2,
  Clock,
  Compass,
  FileText,
  Inbox,
  ListChecks,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  User,
  X,
} from "lucide-react";
import type { LoomActionItem } from "../../../shared/src/Types.js";
import {
  extractUserTodoNotes,
  filterTodosByCategory,
  formatShortTime,
  getOriginBadgeLabel,
  isActionSnoozed,
  isOpenStatus,
  isUserOrigin,
  STATUS_LABEL,
  TODO_CATEGORY_LABEL,
  type TodoSidebarCategory,
} from "./TodoReviewHubHelpers.js";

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

export interface TodoCatalogListProps {
  actions: LoomActionItem[];
  activeCategory: TodoSidebarCategory;
  searchQuery: string;
  loading?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  noticeText?: string | null;
  onClearCycleFeedback?: () => void;
  onClearNotice?: () => void;
  onSearchQueryChange: (query: string) => void;
  onSelectAction: (actionId: string) => void;
  onStartCreate: () => void;
  onRefresh: () => void;
  onRunFastCycle: () => Promise<void>;
  onOpenLoomPanorama: () => void;
  onCompleteTodo: (action: LoomActionItem) => Promise<void>;
  onDeleteTodo: (action: LoomActionItem) => Promise<void>;
  onDelegateTodoToQuickAi?: (action: LoomActionItem) => void;
}

export function TodoCatalogList({
  actions,
  activeCategory,
  searchQuery,
  loading = false,
  runningCycle,
  cycleFeedback,
  noticeText,
  onClearCycleFeedback,
  onClearNotice,
  onSearchQueryChange,
  onSelectAction,
  onStartCreate,
  onRefresh,
  onRunFastCycle,
  onOpenLoomPanorama,
  onCompleteTodo,
  onDeleteTodo,
  onDelegateTodoToQuickAi,
}: TodoCatalogListProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LoomActionItem | null>(null);

  const nowMs = Date.now();
  const visibleActions = useMemo(
    () => filterTodosByCategory(actions, activeCategory, searchQuery, nowMs),
    [actions, activeCategory, searchQuery, nowMs]
  );

  const CategoryIcon = CATEGORY_ICON[activeCategory];
  const categoryTitle = TODO_CATEGORY_LABEL[activeCategory];

  const handleRowComplete = async (event: React.MouseEvent, item: LoomActionItem) => {
    event.stopPropagation();
    if (busyId) return;
    setBusyId(item.actionId);
    try {
      await onCompleteTodo(item);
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
    } finally {
      setBusyId(null);
    }
  };

  const getRowSummary = (item: LoomActionItem): string => {
    if (isUserOrigin(item)) return extractUserTodoNotes(item);
    return (item.reasoningView.goal || item.reasoningView.origin || "").trim();
  };

  const getRowTimeOrStatus = (item: LoomActionItem): { text: string; tone?: "blue" | "success" | "warn" | "muted" } => {
    if (isActionSnoozed(item, nowMs) && item.snoozedUntil) {
      return { text: `延后至 ${formatShortTime(item.snoozedUntil)}`, tone: "muted" };
    }
    if (item.status === "executing") return { text: "后台执行中…", tone: "blue" };
    if (item.status === "awaiting_review") {
      return { text: `待验收（${item.producedArtifacts.length} 个产物）`, tone: "success" };
    }
    if (item.staleNeedsRefresh) return { text: "上游有变动", tone: "warn" };
    if (!isOpenStatus(item.status)) {
      return { text: `${STATUS_LABEL[item.status]} · ${formatShortTime(item.updatedAt)}`, tone: "muted" };
    }
    if (item.dueAt) return { text: `截止 ${item.dueAt.slice(0, 10)}` };
    return { text: formatShortTime(item.updatedAt), tone: "muted" };
  };

  const emptyCopy = searchQuery.trim()
    ? `没有与「${searchQuery.trim()}」匹配的待办。`
    : activeCategory === "work"
    ? "当前没有待处理的工作事项，可以直接新建或等待脉络自动整理。"
    : activeCategory === "personal"
    ? "当前没有待处理的个人事务，可以随时手动记录一条待办。"
    : activeCategory === "snoozed"
    ? "当前没有延后中的待办事项。"
    : activeCategory === "closed"
    ? "还没有已完成或已闭环的待办记录。"
    : "对话结束或定时整理后，需要你拍板、确认发送或跟进的事项会自动汇总到这里；也可以随时手动记录一条待办。";

  return (
    <div className="lv2-page vl-management-page vl-todo-catalog-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办列表操作">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity">
            <CategoryIcon size={15} />
            <span className="vl-capsule-title">{categoryTitle}</span>
            <span className="vl-capsule-count">{visibleActions.length} 项</span>
          </div>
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
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="前往脉络"
            aria-label="前往脉络"
            onClick={onOpenLoomPanorama}
          >
            <Compass size={16} strokeWidth={1.85} />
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
            onClick={onRefresh}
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

      {(cycleFeedback || noticeText || confirmDelete) && (
        <div className="vl-todo-catalog-banners">
          {confirmDelete && (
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
          )}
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
          {noticeText && (
            <div className="lv2-toast" role="status">
              <span>{noticeText}</span>
              {onClearNotice && (
                <button type="button" className="lv2-btn sm subtle" onClick={onClearNotice}>
                  知道了
                </button>
              )}
            </div>
          )}
        </div>
      )}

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
                    <span>手动新建待办</span>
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
              const timeMeta = getRowTimeOrStatus(item);
              const isBusy = busyId === item.actionId;

              return (
                <div
                  key={item.actionId}
                  role="listitem"
                  className={`vl-todo-row${!open ? " is-closed" : ""}`}
                >
                  <div className="vl-todo-row-main">
                    {open && item.actionKind === "todo" ? (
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
                      onClick={() => onSelectAction(item.actionId)}
                    >
                      <strong className="vl-todo-row-title">{item.title}</strong>
                      {summary && <small className="vl-todo-row-summary">{summary}</small>}
                    </button>
                  </div>

                  <div className="vl-todo-row-cell">
                    <span className={`lv2-badge ${userOrig ? "origin-user" : `kind-${item.actionKind}`}`}>
                      {userOrig ? <User size={10} /> : <Sparkles size={10} />}
                      {getOriginBadgeLabel(item)}
                    </span>
                  </div>

                  <div className="vl-todo-row-cell vl-todo-row-domain">
                    <span className={`vl-domain-badge ${isPersonal ? "is-personal" : "is-work"}`}>
                      {isPersonal ? "个人" : "工作"}
                    </span>
                  </div>

                  <div className={`vl-todo-row-time${timeMeta.tone ? ` is-${timeMeta.tone}` : ""}`}>
                    {timeMeta.text}
                  </div>

                  <div className="vl-todo-row-actions">
                    {open && onDelegateTodoToQuickAi && (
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
                    <button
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
                    </button>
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
