import React from "react";
import { Clock, History, Plus } from "lucide-react";
import type { ProjectRecord, ScheduledTaskRecord } from "../../../shared/src/types.js";

export type ScheduleSidebarView = "all" | "enabled" | "paused" | "history";

interface Props {
  project: ProjectRecord | null;
  tasks: ScheduledTaskRecord[];
  activeView: ScheduleSidebarView;
  selectedTaskId: string | null;
  onSelectView: (view: ScheduleSidebarView) => void;
  onSelectTask: (taskId: string) => void;
  onNewTask: () => void;
}

export function SchedulesSidebar({ project, tasks, activeView, onSelectView, onNewTask }: Props) {
  return (
    <aside className="vl-context" aria-label="定时任务导航">
      <div className="vl-context-heading">定时任务</div>
      <div className="vl-sidebar-group">任务管理</div>
      <nav className="vl-context-nav">
        <button type="button" className="vl-nav-row" aria-current={activeView !== "history" ? "page" : undefined}
          onClick={() => onSelectView("all")}>
          <Clock size={16} /><span className="vl-nav-label-flex"><span>任务列表</span><small>{tasks.length}</small></span>
        </button>
        <button type="button" className="vl-nav-row" aria-current={activeView === "history" ? "page" : undefined}
          onClick={() => onSelectView("history")}>
          <History size={16} /><span>运行记录</span>
        </button>
        <button type="button" className="vl-nav-row" disabled={!project} onClick={onNewTask}>
          <Plus size={16} /><span>新建定时任务</span>
        </button>
      </nav>
    </aside>
  );
}
