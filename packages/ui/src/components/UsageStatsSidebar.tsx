import { BarChart3, Cpu, FolderOpen, Globe, Terminal } from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";

export type UsageSidebarTab = "overview" | "clis" | "breakdown";
export type UsageScopeMode = "all" | "project";

interface UsageStatsSidebarProps {
  activeTab: UsageSidebarTab;
  onSelectTab: (tab: UsageSidebarTab) => void;
  scope: UsageScopeMode;
  onSelectScope: (scope: UsageScopeMode) => void;
  activeProject: ProjectRecord | null;
}

export function UsageStatsSidebar({
  activeTab,
  onSelectTab,
  scope,
  onSelectScope,
  activeProject,
}: UsageStatsSidebarProps) {
  const { t } = useT();
  return (
    <aside className="vl-context" aria-label={t("sp.usage.navAria")}>
      <div className="vl-usage-side-head">
        <span className="vl-usage-side-title">{t("sp.usage.navTitle")}</span>
      </div>

      <div className="vl-sidebar-group">{t("sp.usage.navViewsGroup")}</div>
      <nav className="vl-context-nav">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeTab === "overview" ? "page" : undefined}
          onClick={() => onSelectTab("overview")}
        >
          <BarChart3 size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("sp.usage.navOverview")}</span>
          </span>
        </button>

        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeTab === "clis" ? "page" : undefined}
          onClick={() => onSelectTab("clis")}
        >
          <Terminal size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("sp.usage.navClis")}</span>
          </span>
        </button>

        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeTab === "breakdown" ? "page" : undefined}
          onClick={() => onSelectTab("breakdown")}
        >
          <Cpu size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("sp.usage.navBreakdown")}</span>
          </span>
        </button>
      </nav>

      {activeTab !== "clis" && (
        <>
          <div className="vl-sidebar-group" style={{ marginTop: 14 }}>
            {t("sp.usage.navScopeGroup")}
          </div>
          <nav className="vl-context-nav">
            <button
              type="button"
              className="vl-nav-row"
              aria-current={scope === "all" ? "page" : undefined}
              onClick={() => onSelectScope("all")}
            >
              <Globe size={15} />
              <span className="vl-nav-label-flex">
                <span>{t("sp.usage.allProjects")}</span>
              </span>
            </button>
            <button
              type="button"
              className="vl-nav-row"
              aria-current={scope === "project" ? "page" : undefined}
              disabled={!activeProject}
              title={activeProject ? activeProject.path : t("sp.usage.openProjectHint")}
              onClick={() => onSelectScope("project")}
            >
              <FolderOpen size={15} />
              <span className="vl-nav-label-flex">
                <span className="usage-scope-name">
                  {activeProject ? activeProject.name : t("sp.usage.noProject")}
                </span>
              </span>
            </button>
          </nav>
        </>
      )}
    </aside>
  );
}
