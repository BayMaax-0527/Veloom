import { Clock, History } from "lucide-react";
import type { ProjectRecord, ScheduledTaskRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";

export type ScheduleSidebarView = "all" | "enabled" | "paused" | "history";

interface Props {
  project: ProjectRecord | null;
  tasks: ScheduledTaskRecord[];
  activeView: ScheduleSidebarView;
  selectedTaskId: string | null;
  onSelectView: (view: ScheduleSidebarView) => void;
  onSelectTask: (taskId: string) => void;
}

export function SchedulesSidebar({ tasks, activeView, onSelectView }: Props) {
  const { t } = useT();
  return (
    <aside className="vl-context" aria-label={t("sk.sidebarNavAria")}>
      <div className="vl-context-heading">{t("sk.title")}</div>

      <div className="vl-sidebar-group">{t("sk.taskManagement")}</div>
      <nav className="vl-context-nav" aria-label={t("sk.viewsAria")}>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView !== "history" ? "page" : undefined}
          onClick={() => onSelectView("all")}
        >
          <Clock size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("sk.taskList")}</span>
            <small>{tasks.length}</small>
          </span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView === "history" ? "page" : undefined}
          onClick={() => onSelectView("history")}
        >
          <History size={15} />
          <span>{t("sk.runHistory")}</span>
        </button>
      </nav>
    </aside>
  );
}
