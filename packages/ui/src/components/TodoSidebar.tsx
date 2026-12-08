import React, { useMemo, useState } from "react";
import { Calendar, Clock, Plus, RefreshCw, Search, Sparkles, X } from "lucide-react";
import type { LoomActionItem, LoomDomainScope, ProjectRecord } from "../../../shared/src/Types.js";
import {
  formatShortTime,
  isActionSnoozed,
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
  onTodoCreated?: (action: LoomActionItem) => void;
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
  onTodoCreated,
}: TodoSidebarProps) {
  const [query, setQuery] = useState("");
  const [localDomain, setLocalDomain] = useState<TodoDomainFilter>("all");
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDomain, setNewDomain] = useState<LoomDomainScope>("work");
  const [newDueDate, setNewDueDate] = useState("");
  const [savingNew, setSavingNew] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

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

  async function handleCreateSubmit(event: React.FormEvent) {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title || savingNew) return;
    setSavingNew(true);
    setCreateErr(null);
    try {
      const created = await window.veloom.loom2.createManualTodo({
        title,
        domainScope: newDomain,
        dueAt: newDueDate ? `${newDueDate}T18:00:00` : null,
      });
      setNewTitle("");
      setNewDueDate("");
      setCreating(false);
      if (filter !== "open" && filter !== "all") onFilterChange("open");
      if (activeDomain !== "all" && activeDomain !== newDomain) setDomain("all");
      onTodoCreated?.(created);
      onSelectAction(created.actionId);
      onRefresh();
    } catch (err) {
      setCreateErr(err instanceof Error ? err.message : "创建待办失败");
    } finally {
      setSavingNew(false);
    }
  }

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
        <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
          <button
            type="button"
            className="vl-icon-button"
            title={creating ? "收起新建待办" : "手动新建待办"}
            aria-label="手动新建待办"
            aria-expanded={creating}
            onClick={() => {
              setCreateErr(null);
              if (!creating && activeDomain !== "all") setNewDomain(activeDomain);
              setCreating((v) => !v);
            }}
          >
            {creating ? <X size={15} /> : <Plus size={15} />}
          </button>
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

      {/* Inline Quick Manual Todo Creator */}
      {creating && (
        <form className="vl-todo-create-card" onSubmit={(e) => void handleCreateSubmit(e)}>
          <input
            type="text"
            className="text-input"
            placeholder="输入待办事项标题…"
            aria-label="待办标题"
            autoFocus
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
          />
          <div className="vl-todo-create-row">
            <div className="vl-domain-toggle sm" role="group" aria-label="待办归属域">
              <button
                type="button"
                className={newDomain === "work" ? "is-active" : undefined}
                onClick={() => setNewDomain("work")}
              >
                工作
              </button>
              <button
                type="button"
                className={newDomain === "personal" ? "is-active" : undefined}
                onClick={() => setNewDomain("personal")}
              >
                个人
              </button>
            </div>
            <label className="vl-todo-due-input" title="可选截止日期">
              <Calendar size={12} />
              <input
                type="date"
                aria-label="截止日期"
                value={newDueDate}
                onChange={(e) => setNewDueDate(e.target.value)}
              />
            </label>
          </div>
          {createErr && <div className="vl-todo-create-err">{createErr}</div>}
          <div className="vl-todo-create-actions">
            <button type="button" className="btn-ghost btn-sm" onClick={() => setCreating(false)}>
              取消
            </button>
            <button type="submit" className="btn-primary btn-sm" disabled={savingNew || !newTitle.trim()}>
              {savingNew ? "创建中…" : "新建"}
            </button>
          </div>
        </form>
      )}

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
          <div style={{ padding: "24px 10px", textAlign: "center", fontSize: 12.5, color: "var(--vl-muted)" }}>
            {filter === "open"
              ? activeDomain === "personal"
                ? "当前没有待处理的个人事务。"
                : activeDomain === "work"
                  ? "当前没有待处理的工作事项。"
                  : "当前没有待你拍板或授权的事项。"
              : filter === "snoozed"
                ? "暂无延后处理的事项。"
                : "暂无匹配的待办记录。"}
          </div>
        ) : (
          visibleActions.map((item) => {
            const selected = item.actionId === selectedActionId;
            const isPersonal = item.domainScope === "personal";
            const snoozed = isActionSnoozed(item, nowMs);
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
