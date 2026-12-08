import React, { useMemo, useState } from "react";
import { RefreshCw, Search, Sparkles } from "lucide-react";
import type { LoomActionItem, LoomDomainScope, ProjectRecord } from "../../../shared/src/Types.js";
import {
  formatShortTime,
  isOpenStatus,
  KIND_LABEL,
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
  runningCycle: boolean;
  onFilterChange: (filter: TodoFilterTab) => void;
  onDomainFilterChange?: (domain: TodoDomainFilter) => void;
  onSelectAction: (actionId: string) => void;
  onRefresh: () => void;
  onRunFastCycle: () => void;
}

export function TodoSidebar({
  actions,
  selectedActionId,
  filter,
  domainFilter,
  loading,
  runningCycle,
  onFilterChange,
  onDomainFilterChange,
  onSelectAction,
  onRefresh,
  onRunFastCycle,
}: TodoSidebarProps) {
  const [query, setQuery] = useState("");
  const [localDomain, setLocalDomain] = useState<TodoDomainFilter>("all");
  const activeDomain = domainFilter ?? localDomain;
  const setDomain = (next: TodoDomainFilter) => {
    if (onDomainFilterChange) onDomainFilterChange(next);
    else setLocalDomain(next);
  };

  const openActions = useMemo(() => actions.filter((a) => isOpenStatus(a.status)), [actions]);
  const openCount = openActions.length;
  const workOpenCount = useMemo(
    () => openActions.filter((a) => (a.domainScope ?? "work") === "work").length,
    [openActions]
  );
  const personalOpenCount = useMemo(
    () => openActions.filter((a) => a.domainScope === "personal").length,
    [openActions]
  );

  const visibleActions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return actions.filter((item) => {
      if (item.status === "deleted") return false;
      const itemDomain: LoomDomainScope = item.domainScope === "personal" ? "personal" : "work";
      if (activeDomain !== "all" && itemDomain !== activeDomain) return false;
      if (filter === "open" && !isOpenStatus(item.status)) return false;
      if (filter === "closed" && isOpenStatus(item.status)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.shortLabel.toLowerCase().includes(q) ||
        item.reasoningView.origin.toLowerCase().includes(q)
      );
    });
  }, [actions, activeDomain, filter, query]);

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
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className="vl-icon-button"
            title="立即检查更新待办"
            disabled={runningCycle}
            onClick={onRunFastCycle}
          >
            <Sparkles size={15} />
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title="刷新待办"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={14} className={loading ? "spin" : undefined} />
          </button>
        </div>
      </header>

      {/* Work vs Personal Domain Isolation Filter */}
      <div className="lv2-segmented" role="tablist" aria-label="工作与个人隔离筛选">
        <button type="button" aria-pressed={activeDomain === "all"} onClick={() => setDomain("all")}>
          全部
        </button>
        <button type="button" aria-pressed={activeDomain === "work"} onClick={() => setDomain("work")}>
          工作{workOpenCount > 0 ? ` ${workOpenCount}` : ""}
        </button>
        <button type="button" aria-pressed={activeDomain === "personal"} onClick={() => setDomain("personal")}>
          个人{personalOpenCount > 0 ? ` ${personalOpenCount}` : ""}
        </button>
      </div>

      <div className="lv2-segmented" role="tablist" aria-label="待办状态筛选">
        <button type="button" aria-pressed={filter === "open"} onClick={() => onFilterChange("open")}>
          待处理{openCount > 0 ? ` ${openCount}` : ""}
        </button>
        <button type="button" aria-pressed={filter === "closed"} onClick={() => onFilterChange("closed")}>
          已闭环
        </button>
        <button type="button" aria-pressed={filter === "all"} onClick={() => onFilterChange("all")}>
          全部状态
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
            {filter === "open"
              ? activeDomain === "personal"
                ? "当前没有待处理的个人事务。"
                : activeDomain === "work"
                  ? "当前没有待处理的工作事项。"
                  : "当前没有待你拍板或授权的事项。"
              : "暂无匹配的待办记录。"}
          </div>
        ) : (
          visibleActions.map((item) => {
            const selected = item.actionId === selectedActionId;
            const isPersonal = item.domainScope === "personal";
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
                    <span className={`lv2-badge kind-${item.actionKind}`}>{KIND_LABEL[item.actionKind]}</span>
                    <span className={`vl-domain-badge ${isPersonal ? "is-personal" : "is-work"}`}>
                      {isPersonal ? "个人" : "工作"}
                    </span>
                  </div>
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
