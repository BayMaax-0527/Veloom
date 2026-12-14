import type { FileMenuItem } from "./FileActionMenu.js";
import { Calendar, Check, Clock, Trash2, X } from "lucide-react";
import type { LoomActionItem } from "../../../shared/src/Types.js";
import {
  computeDuePresetDate,
  computeSnoozeUntilIso,
  resolveEditedTodoDueAt,
  todoDueParts,
  isActionSnoozed,
  isUserOrigin,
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

export function todoScheduleItems(
  item: LoomActionItem,
  nowMs: number,
  onSetDueDate: (dueAt: string | null) => void,
  onSnooze: (until: string | null) => void
): FileMenuItem[] {
  const due = (preset: "today" | "tomorrow" | "friday") => {
    const time = todoDueParts(item.dueAt).time;
    const date = computeDuePresetDate(preset);
    onSetDueDate(time ? resolveEditedTodoDueAt(item.dueAt, date, time) : date + "T23:59:59");
  };
  const items: FileMenuItem[] = [
    { label: "今天截止", icon: <Calendar size={14} />, run: () => due("today") },
    { label: "明天截止", icon: <Calendar size={14} />, run: () => due("tomorrow") },
  ];
  const now = new Date(nowMs);
  const day = now.getDay();
  if (day !== 4 && day !== 5)
    items.push({
      label: day === 0 || day === 6 ? "下周五截止" : "本周五截止",
      icon: <Calendar size={14} />,
      run: () => due("friday"),
    });
  if (item.dueAt) items.push({ label: "清除截止时间", icon: <X size={14} />, run: () => onSetDueDate(null) });
  items.push(null);
  if (isActionSnoozed(item, nowMs))
    items.push({
      label: "恢复到待处理",
      icon: <Clock size={14} />,
      run: () => onSnooze(null),
    });
  if (now.getHours() < 18) {
    const evening = new Date(nowMs);
    evening.setHours(18, 0, 0, 0);
    items.push({
      label: "延后到今天 18:00",
      icon: <Clock size={14} />,
      run: () => onSnooze(evening.toISOString()),
    });
  }
  items.push({
    label: "延后到明天 09:00",
    icon: <Clock size={14} />,
    run: () => onSnooze(computeSnoozeUntilIso("tomorrow_morning")),
  });
  if (day !== 0)
    items.push({
      label: "延后到下周一 09:00",
      icon: <Clock size={14} />,
      run: () => onSnooze(computeSnoozeUntilIso("next_week")),
    });
  return items;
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
    <div className="vl-catalog-toolbar vl-todo-batch-actions" role="toolbar" aria-label="批量管理待办">
      <span className="vl-capsule-count">已选 {selectedCount} 项</span>
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral"
        disabled={busy}
        onClick={onToggleSelectAll}
      >
        {allSelected ? "取消全选" : "全选"}
      </button>
      {canComplete && (
        <>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={busy || selectedCount === 0}
            onClick={onBatchComplete}
          >
            <Check size={14} />
            <span>批量完成</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            disabled={busy || selectedCount === 0}
            onClick={onBatchSnoozeTomorrow}
          >
            <Clock size={14} />
            <span>延后到明天</span>
          </button>
        </>
      )}
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-neutral vl-todo-delete-pill"
        disabled={busy || selectedCount === 0}
        onClick={onBatchDelete}
      >
        <Trash2 size={14} />
        <span>批量删除</span>
      </button>
      <button type="button" className="vl-capsule-pill vl-capsule-neutral" disabled={busy} onClick={onExit}>
        退出选择
      </button>
    </div>
  );
}
