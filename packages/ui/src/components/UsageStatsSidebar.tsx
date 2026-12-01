import React from "react";
import {
  BarChart3,
  Cpu,
  FolderOpen,
  Globe,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/types.js";

export type UsageSidebarTab = "overview" | "clis" | "breakdown";
export type UsageScopeMode = "all" | "project";

interface UsageStatsSidebarProps {
  activeTab: UsageSidebarTab;
  onSelectTab: (tab: UsageSidebarTab) => void;
  scope: UsageScopeMode;
  onSelectScope: (scope: UsageScopeMode) => void;
  activeProject: ProjectRecord | null;
  readyCliCount: number;
  totalCliCount: number;
  totalTurns: number;
}

export function UsageStatsSidebar({
  activeTab,
  onSelectTab,
  scope,
  onSelectScope,
  activeProject,
  readyCliCount,
  totalCliCount,
  totalTurns,
}: UsageStatsSidebarProps) {
  return (
    <aside className="vl-context" aria-label="用量与统计导航">
      <div className="vl-usage-side-head">
        <span className="vl-usage-side-title">用量与统计</span>
        <span className="pill-tag">{readyCliCount}/{totalCliCount} CLI</span>
      </div>

      <div className="vl-sidebar-group">统计视图</div>
      <nav className="vl-context-nav">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeTab === "overview" ? "page" : undefined}
          onClick={() => onSelectTab("overview")}
        >
          <BarChart3 size={15} />
          <span className="vl-nav-label-flex">
            <span>总览与趋势</span>
            <small>{totalTurns}</small>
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
            <span>官方 CLI 状态</span>
            <small>{readyCliCount}</small>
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
            <span>引擎与模型明细</span>
          </span>
        </button>
      </nav>

      <div className="vl-sidebar-group" style={{ marginTop: 14 }}>
        本地账本范围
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
            <span>全部项目</span>
          </span>
        </button>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={scope === "project" ? "page" : undefined}
          disabled={!activeProject}
          title={activeProject ? activeProject.path : "请先打开一个本地项目"}
          onClick={() => onSelectScope("project")}
        >
          <FolderOpen size={15} />
          <span className="vl-nav-label-flex">
            <span className="usage-scope-name">
              {activeProject ? activeProject.name : "未打开项目"}
            </span>
          </span>
        </button>
      </nav>

      <div className="vl-usage-side-compliance">
        <div className="vl-usage-side-compliance-head">
          <ShieldCheck size={13} />
          <span>100% 官方 CLI 合规</span>
        </div>
        <p>
          仅调用本机官方 CLI 原生命令与标准 ACP 协议回传字段，不读取凭证，不设反代，不请求非官方配额接口。
        </p>
      </div>
    </aside>
  );
}
