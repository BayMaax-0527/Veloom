import type React from "react";
import { useMemo } from "react";
import {
  Briefcase,
  CheckCircle2,
  Clock,
  Inbox,
  User,
} from "lucide-react";
import type { LoomActionItem, LoomDomainScope, ProjectRecord } from "../../../shared/src/Types.js";
import {
  computeTodoCategoryCounts,
  type TodoSidebarCategory,
} from "./TodoReviewHubHelpers.js";

export type TodoDomainFilter = "all" | LoomDomainScope;

export interface TodoSidebarProps {
  project: ProjectRecord | null;
  actions: LoomActionItem[];
  nowMs: number;
  activeCategory: TodoSidebarCategory;
  isCreating?: boolean;
  onSelectCategory: (category: TodoSidebarCategory) => void;
}

const PRIMARY_CATEGORIES: Array<{
  id: TodoSidebarCategory;
  label: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "open", label: "待处理", icon: Inbox },
  { id: "work", label: "工作事项", icon: Briefcase },
  { id: "personal", label: "个人事务", icon: User },
];

const STATUS_CATEGORIES: Array<{
  id: TodoSidebarCategory;
  label: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "snoozed", label: "已延后", icon: Clock },
  { id: "closed", label: "已闭环", icon: CheckCircle2 },
];

export function TodoSidebar({
  actions,
  nowMs,
  activeCategory,
  isCreating = false,
  onSelectCategory,
}: TodoSidebarProps) {
  const counts = useMemo(() => computeTodoCategoryCounts(actions, nowMs), [actions, nowMs]);

  return (
    <aside className="vl-context" aria-label="待办导航">
      <div className="vl-context-heading">待办</div>

      <div className="vl-sidebar-group">待办分类</div>
      <nav className="vl-context-nav" aria-label="待办分类">
        {PRIMARY_CATEGORIES.map(({ id, label, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={!isCreating && activeCategory === id ? "page" : undefined}
            onClick={() => onSelectCategory(id)}
          >
            <IconComp size={15} />
            <span className="vl-nav-label-flex">
              <span>{label}</span>
              <small>{counts[id]}</small>
            </span>
          </button>
        ))}
      </nav>

      <div className="vl-sidebar-group">状态</div>
      <nav className="vl-context-nav" aria-label="待办状态">
        {STATUS_CATEGORIES.map(({ id, label, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={!isCreating && activeCategory === id ? "page" : undefined}
            onClick={() => onSelectCategory(id)}
          >
            <IconComp size={15} />
            <span className="vl-nav-label-flex">
              <span>{label}</span>
              <small>{counts[id]}</small>
            </span>
          </button>
        ))}
      </nav>
    </aside>
  );
}
