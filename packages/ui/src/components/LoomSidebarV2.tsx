import { t as translate } from "@veloom/shared/I18n.js";
import { BookMarked, Briefcase, Layers, Lightbulb, Users, Wrench } from "lucide-react";
import type React from "react";
import { useMemo } from "react";
import type { LoomDocRole, ProjectRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { LOOM_ROLE_LABEL } from "./LoomRoleLabels.js";
import type { LoomSubView, LoomWorkspaceSnapshot } from "./LoomWorkbenchV2View.js";

export type LoomDocCategoryFilter = LoomDocRole | "all";
export { LOOM_ROLE_LABEL };

export const LOOM_DOC_CATEGORIES: Array<{
  id: LoomDocRole;
  label: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  {
    id: "entity",
    get label() {
      return translate("lc.role.entity");
    },
    icon: Users,
  },
  {
    id: "matter",
    get label() {
      return translate("lc.role.matter");
    },
    icon: Briefcase,
  },
  {
    id: "domain",
    get label() {
      return translate("lc.role.domain");
    },
    icon: Lightbulb,
  },
  {
    id: "case",
    get label() {
      return translate("lc.role.case");
    },
    icon: BookMarked,
  },
  {
    id: "playbook",
    get label() {
      return translate("lc.role.playbook");
    },
    icon: Wrench,
  },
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
  const { t } = useT();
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
    <aside className="vl-context" aria-label={t("lc.sidebar.navAria")}>
      <div className="vl-context-heading">{t("lc.sidebar.heading")}</div>

      <div className="vl-sidebar-group">{t("lc.sidebar.viewGroup")}</div>
      <nav className="vl-context-nav" aria-label={t("lc.sidebar.viewAria")}>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={inGraph ? "page" : undefined}
          onClick={onOpenStarMap}
        >
          <LoomGraphIcon size={15} />
          <span>{t("lc.sidebar.starMap")}</span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={inDocs && activeRoleFilter === "all" ? "page" : undefined}
          onClick={() => onSelectRoleFilter("all")}
        >
          <Layers size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("lc.sidebar.allDocs")}</span>
            <small>{counts.all}</small>
          </span>
        </button>
      </nav>

      <div className="vl-sidebar-group">{t("lc.sidebar.docCategories")}</div>
      <nav className="vl-context-nav" aria-label={t("lc.sidebar.docCategoriesAria")}>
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
