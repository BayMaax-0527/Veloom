import React, { useMemo } from "react";
import {
  BookMarked,
  Briefcase,
  Compass,
  Layers,
  Lightbulb,
  Search,
  Users,
  Wrench,
  X,
} from "lucide-react";
import type { LoomDocRole, ProjectRecord } from "../../../shared/src/Types.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "./LoomWorkbenchV2View.js";

export type LoomDocCategoryFilter = LoomDocRole | "all";

export const LOOM_ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};

export const LOOM_DOC_CATEGORIES: Array<{
  id: LoomDocRole;
  label: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "entity", label: "人物与组织", icon: Users },
  { id: "matter", label: "事项与项目", icon: Briefcase },
  { id: "domain", label: "领域与知识", icon: Lightbulb },
  { id: "case", label: "案例与复盘", icon: BookMarked },
  { id: "playbook", label: "方法与套路", icon: Wrench },
];

export interface LoomSidebarV2Props {
  project: ProjectRecord | null;
  snapshot: LoomWorkspaceSnapshot | null;
  subView: LoomSubView;
  activeRoleFilter: LoomDocCategoryFilter;
  searchQuery: string;
  onOpenStarMap: () => void;
  onSelectRoleFilter: (role: LoomDocCategoryFilter) => void;
  onSearchQueryChange: (query: string) => void;
}

export function LoomSidebarV2({
  snapshot,
  subView,
  activeRoleFilter,
  searchQuery,
  onOpenStarMap,
  onSelectRoleFilter,
  onSearchQueryChange,
}: LoomSidebarV2Props) {
  const docs = snapshot?.docs ?? [];

  const counts = useMemo(() => {
    const map: Record<LoomDocCategoryFilter, number> = {
      all: docs.length,
      entity: 0,
      matter: 0,
      domain: 0,
      case: 0,
      playbook: 0,
    };
    for (const doc of docs) {
      if (doc.role in map) {
        map[doc.role] += 1;
      }
    }
    return map;
  }, [docs]);

  const inGraph = subView === "graph";
  const inDocs = subView === "docs";

  return (
    <aside className="vl-context" aria-label="脉络导航">
      <div className="vl-context-heading">脉络</div>

      <div className="vl-todo-side-controls">
        <label className="lv2-search-box vl-todo-side-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="搜索脉络文档"
            placeholder="搜索脉络文档…"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="vl-todo-side-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => onSearchQueryChange("")}
            >
              <X size={12} />
            </button>
          )}
        </label>
      </div>

      <div className="vl-sidebar-group">视图</div>
      <nav className="vl-context-nav" aria-label="脉络视图">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={inGraph ? "page" : undefined}
          onClick={onOpenStarMap}
        >
          <Compass size={15} />
          <span>脉络星图</span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={inDocs && activeRoleFilter === "all" ? "page" : undefined}
          onClick={() => onSelectRoleFilter("all")}
        >
          <Layers size={15} />
          <span className="vl-nav-label-flex">
            <span>全部文档</span>
            <small>{counts.all}</small>
          </span>
        </button>
      </nav>

      <div className="vl-sidebar-group">文档分类</div>
      <nav className="vl-context-nav" aria-label="脉络文档分类">
        {LOOM_DOC_CATEGORIES.map(({ id, label, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={inDocs && activeRoleFilter === id ? "page" : undefined}
            onClick={() => onSelectRoleFilter(id)}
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
