import type React from "react";
import { useMemo } from "react";
import {
  BookMarked,
  Briefcase,
  Layers,
  Lightbulb,
  Users,
  Wrench,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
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
  onOpenStarMap: () => void;
  onSelectRoleFilter: (role: LoomDocCategoryFilter) => void;
}

export function LoomSidebarV2({
  snapshot,
  subView,
  activeRoleFilter,
  onOpenStarMap,
  onSelectRoleFilter,
}: LoomSidebarV2Props) {
  const docs = snapshot?.libraryCards ?? [];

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

      <div className="vl-sidebar-group">视图</div>
      <nav className="vl-context-nav" aria-label="脉络视图">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={inGraph ? "page" : undefined}
          onClick={onOpenStarMap}
        >
          <LoomGraphIcon size={15} />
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
