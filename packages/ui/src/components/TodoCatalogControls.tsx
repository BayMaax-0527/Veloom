import React, { useEffect, useRef, useState } from "react";
import { Calendar, Check, Clock, Plus, Trash2, X } from "lucide-react";
import type { LoomActionItem, LoomDomainScope } from "../../../shared/src/Types.js";
import {
  computeDuePresetDate,
  computeSnoozeUntilIso,
  isActionSnoozed,
  isUserOrigin,
  type SnoozePreset,
} from "./TodoReviewHubHelpers.js";

export type TodoSortMode = "default" | "due" | "updated" | "ai";

export const TODO_SORT_LABELS: Record<TodoSortMode, string> = {
  default: "默认排序",
  due: "截止时间优先",
  updated: "最近更新",
  ai: "AI 建议优先",
};

export function sortTodoActions(actions: LoomActionItem[], sortMode: TodoSortMode): LoomActionItem[] {
  if (sortMode === "default") return actions;
  const list = actions.slice();
  if (sortMode === "updated") {
    return list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }
  if (sortMode === "ai") {
    return list.sort((a, b) => {
      const aAi = isUserOrigin(a) ? 1 : 0;
      const bAi = isUserOrigin(b) ? 1 : 0;
      if (aAi !== bAi) return aAi - bAi;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }
  // sortMode === "due": items with dueAt sorted earliest/overdue first, then undated by updatedAt desc
  return list.sort((a, b) => {
    const aDue = a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
    const bDue = b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

export interface TodoQuickAddBarProps {
  defaultDomain: LoomDomainScope;
  onCreate: (input: {
    title: string;
    domainScope: LoomDomainScope;
    dueAt: string | null;
    notes?: string;
  }) => Promise<void>;
}

export function TodoQuickAddBar({ defaultDomain, onCreate }: TodoQuickAddBarProps) {
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState<LoomDomainScope>(defaultDomain);
  const [duePreset, setDuePreset] = useState<"none" | "today" | "tomorrow">("none");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDomain(defaultDomain);
  }, [defaultDomain]);

  const submit = async () => {
    const clean = title.trim();
    if (!clean || saving) return;
    setSaving(true);
    try {
      const dueDate =
        duePreset === "today"
          ? computeDuePresetDate("today")
          : duePreset === "tomorrow"
          ? computeDuePresetDate("tomorrow")
          : null;
      await onCreate({
        title: clean,
        domainScope: domain,
        dueAt: dueDate ? `${dueDate}T23:59:59` : null,
      });
      setTitle("");
      setDuePreset("none");
      requestAnimationFrame(() => inputRef.current?.focus());
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="vl-todo-quick-add"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Plus size={15} className="vl-todo-quick-add-icon" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className="vl-todo-quick-add-input"
        placeholder="快速记录一条待办，回车即建…"
        aria-label="快速新建待办"
        disabled={saving}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <div className="vl-todo-quick-add-controls">
        <div className="vl-domain-toggle" role="group" aria-label="快捷归属域">
          <button
            type="button"
            className={domain === "work" ? "is-active" : undefined}
            onClick={() => setDomain("work")}
          >
            工作
          </button>
          <button
            type="button"
            className={domain === "personal" ? "is-active" : undefined}
            onClick={() => setDomain("personal")}
          >
            个人
          </button>
        </div>
        <button
          type="button"
          className={`vl-todo-preset-chip${duePreset === "today" ? " is-active" : ""}`}
          onClick={() => setDuePreset((p) => (p === "today" ? "none" : "today"))}
        >
          今天
        </button>
        <button
          type="button"
          className={`vl-todo-preset-chip${duePreset === "tomorrow" ? " is-active" : ""}`}
          onClick={() => setDuePreset((p) => (p === "tomorrow" ? "none" : "tomorrow"))}
        >
          明天
        </button>
        {title.trim() && (
          <button type="submit" className="lv2-btn sm primary" disabled={saving}>
            {saving ? "添加中…" : "添加"}
          </button>
        )}
      </div>
    </form>
  );
}

export interface TodoInlineScheduleMenuProps {
  item: LoomActionItem;
  nowMs: number;
  onClose: () => void;
  onSetDueDate: (dueAt: string | null) => Promise<void>;
  onSnooze: (snoozedUntil: string | null) => Promise<void>;
}

export function TodoInlineScheduleMenu({
  item,
  nowMs,
  onClose,
  onSetDueDate,
  onSnooze,
}: TodoInlineScheduleMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const isManual = isUserOrigin(item);
  const snoozed = isActionSnoozed(item, nowMs);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const runDue = (preset: "today" | "tomorrow" | "friday" | null) => {
    onClose();
    const iso = preset ? `${computeDuePresetDate(preset)}T23:59:59` : null;
    void onSetDueDate(iso);
  };

  const runSnooze = (preset: SnoozePreset | null) => {
    onClose();
    void onSnooze(preset ? computeSnoozeUntilIso(preset) : null);
  };

  return (
    <div
      ref={menuRef}
      className="vl-dropdown-menu vl-todo-schedule-popover"
      role="menu"
      onClick={(e) => e.stopPropagation()}
    >
      {isManual && (
        <>
          <div className="vl-menu-label">设置截止时间</div>
          <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runDue("today")}>
            <Calendar size={13} />
            <span>今天截止</span>
          </button>
          <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runDue("tomorrow")}>
            <Calendar size={13} />
            <span>明天截止</span>
          </button>
          <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runDue("friday")}>
            <Calendar size={13} />
            <span>本周五截止</span>
          </button>
          {item.dueAt && (
            <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runDue(null)}>
              <X size={13} />
              <span>清除截止时间</span>
            </button>
          )}
          <div className="vl-menu-sep" />
        </>
      )}
      <div className="vl-menu-label">延后提醒</div>
      <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runSnooze("today_evening")}>
        <Clock size={13} />
        <span>延后到今天 18:00</span>
      </button>
      <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runSnooze("tomorrow_morning")}>
        <Clock size={13} />
        <span>延后到明天 09:00</span>
      </button>
      <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runSnooze("next_week")}>
        <Clock size={13} />
        <span>延后到下周一 09:00</span>
      </button>
      {snoozed && (
        <button type="button" className="vl-dropdown-item" role="menuitem" onClick={() => runSnooze(null)}>
          <X size={13} />
          <span>立即恢复到待处理</span>
        </button>
      )}
    </div>
  );
}

export interface TodoBatchBarProps {
  selectedCount: number;
  allSelected: boolean;
  busy: boolean;
  canComplete: boolean;
  onToggleSelectAll: () => void;
  onBatchComplete: () => void;
  onBatchSnoozeTomorrow: () => void;
  onBatchDelete: () => void;
  onExit: () => void;
}

export function TodoBatchBar({
  selectedCount,
  allSelected,
  busy,
  canComplete,
  onToggleSelectAll,
  onBatchComplete,
  onBatchSnoozeTomorrow,
  onBatchDelete,
  onExit,
}: TodoBatchBarProps) {
  return (
    <div className="space-batch-bar vl-todo-batch-bar" role="group" aria-label="批量管理待办">
      <span className="vl-capsule-count">已选 {selectedCount} 项</span>
      <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onToggleSelectAll}>
        {allSelected ? "取消全选" : "全选"}
      </button>
      {canComplete && (
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral"
          disabled={busy || selectedCount === 0}
          onClick={onBatchComplete}
        >
          <Check size={14} />
          <span>批量完成</span>
        </button>
      )}
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral"
        disabled={busy || selectedCount === 0}
        onClick={onBatchSnoozeTomorrow}
      >
        <Clock size={14} />
        <span>延后明天</span>
      </button>
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral vl-todo-delete-pill"
        disabled={busy || selectedCount === 0}
        onClick={onBatchDelete}
      >
        <Trash2 size={14} />
        <span>批量删除</span>
      </button>
      <span className="space-batch-divider" aria-hidden="true" />
      <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onExit}>
        退出选择
      </button>
    </div>
  );
}
