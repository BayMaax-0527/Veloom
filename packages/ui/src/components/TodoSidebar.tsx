import React, { useMemo, useState } from "react";
import { Clock, RefreshCw, Search, Sparkles, User } from "lucide-react";
import type { LoomActionItem, LoomDomainScope, ProjectRecord } from "../../../shared/src/Types.js";
import {
  formatShortTime,
  getOriginBadgeLabel,
  isActionSnoozed,
  isOpenStatus,
  isUserOrigin,
  STATUS_LABEL,
  type TodoFilterTab,
} from "./TodoReviewHubHelpers.js";

export type TodoDomainFilter = "all" | LoomDomainScope;

export interface TodoSidebarProps {
  project: ProjectRecord | null;
  actions: LoomActionItem[];
  selectedActionId: string | null;
  filter: TodoFilterTab;
  domainFilter?: TodoDomainFilter;
  loading: boolean;
  onFilterChange: (filter: TodoFilterTab) => void;
  onDomainFilterChange?: (domain: TodoDomainFilter) => void;
  onSelectAction: (actionId: string) => void;
  onRefresh: () => void;
}

export function TodoSidebar({
  actions,
  selectedActionId,
  filter,
  domainFilter,
  loading,
  onFilterChange,
  onDomainFilterChange,
  onSelectAction,
  onRefresh,
}: TodoSidebarProps) {
  const [query, setQuery] = useState("");
  const [localDomain, setLocalDomain] = useState<TodoDomainFilter>("all");

  const activeDomain = domainFilter ?? localDomain;
  const setDomain = (next: TodoDomainFilter) => {
    if (onDomainFilterChange) onDomainFilterChange(next);
    else setLocalDomain(next);
  };

  const nowMs = Date.now();
  const activeOpenActions = useMemo(
    () => actions.filter((a) => isOpenStatus(a.status) && !isActionSnoozed(a, nowMs)),
    [actions, nowMs]
  );
  const snoozedCount = useMemo(
    () => actions.filter((a) => isOpenStatus(a.status) && isActionSnoozed(a, nowMs)).length,
    [actions, nowMs]
  );
  const openCount = activeOpenActions.length;
  const workOpenCount = useMemo(
    () => activeOpenActions.filter((a) => (a.domainScope ?? "work") === "work").length,
    [activeOpenActions]
  );
  const personalOpenCount = useMemo(
    () => activeOpenActions.filter((a) => a.domainScope === "personal").length,
    [activeOpenActions]
  );

  const visibleActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return actions.filter((item) => {
      if (item.status === "deleted") return false;
      const itemDomain: LoomDomainScope = item.domainScope === "personal" ? "personal" : "work";
      if (activeDomain !== "all" && itemDomain !== activeDomain) return false;
      const snoozed = isActionSnoozed(item, nowMs);
      if (filter === "open" && (!isOpenStatus(item.status) || snoozed)) return false;
      if (filter === "snoozed" && (!isOpenStatus(item.status) || !snoozed)) return false;
      if (filter === "closed" && isOpenStatus(item.status)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.shortLabel.toLowerCase().includes(q) ||
        item.reasoningView.origin.toLowerCase().includes(q)
      );
    });
  }, [actions, activeDomain, filter, query, nowMs]);

  return (
    <div className="lv2-sidebar">
      <header className="lv2-sidebar-header">
        <div className="lv2-sidebar-title-group">
          <div className="lv2-sidebar-title">
            <span>决策待办</span>
            {openCount > 0 && <span className="lv2-pill-count">{openCount}</span>}
          </div>
          <span className="lv2-sidebar-sub">个人脉络 · 工作与个人隔离</span>
        </div>
        <button
          type="button"
          className="vl-icon-button"
          title="刷新待办列表"
          aria-label="刷新待办列表"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={14} className={loading ? "spin" : undefined} />
        </button>
      </header>

      {/* Single Clean Segmented Control: Work vs Personal Isolation */}
      <div className="lv2-segmented" role="tablist" aria-label="工作与个人隔离筛选">
        <button type="button" aria-pressed={activeDomain === "all"} onClick={() => setDomain("all")}>
          全部{openCount > 0 ? ` ${openCount}` : ""}
        </button>
        <button type="button" aria-pressed={activeDomain === "work"} onClick={() => setDomain("work")}>
          工作{workOpenCount > 0 ? ` ${workOpenCount}` : ""}
        </button>
        <button type="button" aria-pressed={activeDomain === "personal"} onClick={() => setDomain("personal")}>
          个人{personalOpenCount > 0 ? ` ${personalOpenCount}` : ""}
        </button>
      </div>

      {/* Single Compact Filter Row: Search + Inline Status Select */}
      <div className="vl-todo-filter-row">
        <label className="lv2-search-box" style={{ flex: 1, minWidth: 0 }}>
          <Search size={13} />
          <input
            type="search"
            placeholder="搜索待办…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          className="vl-todo-status-select"
          aria-label="待办状态筛选"
          value={filter}
          onChange={(e) => onFilterChange(e.target.value as TodoFilterTab)}
        >
          <option value="open">待处理{openCount > 0 ? ` (${openCount})` : ""}</option>
          <option value="snoozed">已延后{snoozedCount > 0 ? ` (${snoozedCount})` : ""}</option>
          <option value="closed">已闭环</option>
          <option value="all">全部状态</option>
        </select>
      </div>

      <div className="lv2-list" role="listbox" aria-label="待办列表">
        {visibleActions.length === 0 ? (
          <div className="vl-todo-list-empty">
            {filter === "open"
              ? activeDomain === "personal"
                ? "当前没有待处理的个人事务。"
                : activeDomain === "work"
                  ? "当前没有待处理的工作事项。"
                  : "当前没有待处理事项。"
              : filter === "snoozed"
                ? "暂无延后处理的事项。"
                : "暂无匹配的待办记录。"}
          </div>
        ) : (
          visibleActions.map((item) => {
            const selected = item.actionId === selectedActionId;
            const isPersonal = item.domainScope === "personal";
            const snoozed = isActionSnoozed(item, nowMs);
            const userOrig = isUserOrigin(item);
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
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span className={`lv2-badge ${userOrig ? "origin-user" : `kind-${item.actionKind}`}`}>
                      {userOrig ? <User size={10} /> : <Sparkles size={10} />}
                      {getOriginBadgeLabel(item)}
                    </span>
                    <span className={`vl-domain-badge ${isPersonal ? "is-personal" : "is-work"}`}>
                      {isPersonal ? "个人" : "工作"}
                    </span>
                  </div>
                  <span className="lv2-item-time">{formatShortTime(item.updatedAt)}</span>
                </div>
                <div className="lv2-list-item-title">{item.title}</div>
                <div className="lv2-list-item-meta">
                  {snoozed && item.snoozedUntil ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "var(--vl-muted)" }}>
                      <Clock size={11} />
                      延后至 {formatShortTime(item.snoozedUntil)}
                    </span>
                  ) : item.status === "executing" ? (
                    <span style={{ color: "var(--vl-accent-blue)", fontWeight: 500 }}>后台执行中…</span>
                  ) : item.status === "awaiting_review" ? (
                    <span style={{ color: "#15803d", fontWeight: 500 }}>
                      待验收（{item.producedArtifacts.length} 个产物）
                    </span>
                  ) : item.staleNeedsRefresh ? (
                    <span style={{ color: "#b45309" }}>上游有变动 · 建议复核</span>
                  ) : item.dueAt ? (
                    <span>截止 {item.dueAt.slice(0, 10)}</span>
                  ) : (
                    <span>{STATUS_LABEL[item.status]}</span>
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
