import React from "react";
import { Clock, History } from "lucide-react";
import type { ProjectRecord, ScheduledTaskRecord } from "../../../shared/src/Types.js";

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
  return (
    <aside className="vl-context" aria-label="定时任务导航">
      <div className="vl-context-heading">定时任务</div>

      <div className="vl-sidebar-group">任务管理</div>
      <nav className="vl-context-nav" aria-label="定时任务视图">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView !== "history" ? "page" : undefined}
          onClick={() => onSelectView("all")}
        >
          <Clock size={15} />
          <span className="vl-nav-label-flex">
            <span>任务列表</span>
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
          <span>运行记录</span>
        </button>
      </nav>
    </aside>
  );
}
