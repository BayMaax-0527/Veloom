import React from "react";
import {
  CheckCircle2,
  Clock,
  History,
  PauseCircle,
  Plus,
} from "lucide-react";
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

export function SchedulesSidebar({
  project,
  tasks,
  activeView,
  selectedTaskId,
  onSelectView,
  onSelectTask,
  onNewTask,
}: Props) {
  const enabledCount = tasks.filter((t) => t.enabled).length;
  const pausedCount = tasks.length - enabledCount;

  return (
    <aside className="vl-context" aria-label="定时任务导航">
      <div className="vl-context-heading">定时任务</div>

      <div className="vl-home-actions" style={{ marginBottom: 14 }}>
        <button
          type="button"
          className="vl-nav-row"
          disabled={!project}
          onClick={onNewTask}
        >
          <Plus size={16} />
          <span>新建定时任务</span>
        </button>
      </div>

      <div className="vl-sidebar-group">任务视图</div>
      <nav className="vl-context-nav">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView === "all" && !selectedTaskId ? "page" : undefined}
          onClick={() => onSelectView("all")}
        >
          <Clock size={15} />
          <span className="vl-nav-label-flex">
            <span>全部任务</span>
            <small>{tasks.length}</small>
          </span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView === "enabled" && !selectedTaskId ? "page" : undefined}
          onClick={() => onSelectView("enabled")}
        >
          <CheckCircle2 size={15} />
          <span className="vl-nav-label-flex">
            <span>已启用</span>
            <small>{enabledCount}</small>
          </span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView === "paused" && !selectedTaskId ? "page" : undefined}
          onClick={() => onSelectView("paused")}
        >
          <PauseCircle size={15} />
          <span className="vl-nav-label-flex">
            <span>已暂停</span>
            <small>{pausedCount}</small>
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

      <div className="vl-sidebar-group" style={{ marginTop: 14 }}>
        任务清单
      </div>
      <div className="vl-session-list">
        {!project ? (
          <p className="vl-sidebar-empty">先打开一个本地项目文件夹</p>
        ) : tasks.length === 0 ? (
          <p className="vl-sidebar-empty">暂无定时任务</p>
        ) : (
          tasks.map((task) => {
            const isSelected = selectedTaskId === task.id && activeView !== "history";
            const isRunning = task.lastRunStatus === "running";
            return (
              <div
                key={task.id}
                className="vl-session-row"
                data-selected={isSelected ? "true" : undefined}
              >
                <button
                  type="button"
                  className="vl-session-open"
                  title={`${task.name} (${task.cron})`}
                  onClick={() => onSelectTask(task.id)}
                >
                  <span
                    className={`sched-side-dot ${isRunning ? "running" : task.enabled ? "enabled" : "paused"}`}
                  />
                  <span className="sched-side-name">{task.name}</span>
                </button>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
