import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Plus,
  Presentation,
} from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/types.js";
import type { SpaceCategory } from "./SpaceView.js";

interface SpaceSidebarProps {
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  category: SpaceCategory;
  counts: Record<SpaceCategory, number>;
  onSelectProject: (projectId: string) => void;
  onPickProject: () => void;
  onSelectCategory: (category: SpaceCategory) => void;
}

const CATEGORIES: Array<{ id: SpaceCategory; label: string; icon: React.ComponentType<{ size?: number }> }> = [
  { id: "all", label: "全部文件", icon: Folder },
  { id: "markdown", label: "Markdown 文档", icon: FileText },
  { id: "mindmap", label: "思维导图", icon: GitBranch },
  { id: "office", label: "PDF / Word / PPT", icon: Presentation },
  { id: "spreadsheet", label: "表格与数据", icon: FileSpreadsheet },
  { id: "media", label: "图片与视频", icon: ImageIcon },
  { id: "other", label: "其他文件", icon: FolderOpen },
];

export function SpaceSidebar({
  projects,
  activeProject,
  category,
  counts,
  onSelectProject,
  onPickProject,
  onSelectCategory,
}: SpaceSidebarProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest("[data-space-project-switcher]")) return;
      setSwitcherOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSwitcherOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <aside className="vl-context" aria-label="空间导航">
      <div className="vl-context-project" data-space-project-switcher>
        <button
          type="button"
          className="vl-project-switcher"
          aria-expanded={switcherOpen}
          onClick={() => setSwitcherOpen((v) => !v)}
        >
          <FolderOpen size={17} />
          <span>
            <strong>{activeProject ? activeProject.name : "选择项目"}</strong>
          </span>
          <ChevronDown size={14} />
        </button>

        {switcherOpen && (
          <div className="vl-menu vl-menu-project">
            <div className="vl-menu-label">切换本地项目</div>
            {projects.map((p) => {
              const isActive = p.id === activeProject?.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`vl-menu-item ${isActive ? "selected" : ""}`}
                  onClick={() => {
                    setSwitcherOpen(false);
                    onSelectProject(p.id);
                  }}
                >
                  <Folder size={14} />
                  <span className="vl-menu-item-text">{p.name}</span>
                  {isActive && <Check size={13} />}
                </button>
              );
            })}
            <div className="vl-menu-sep" />
            <button
              type="button"
              className="vl-menu-item"
              onClick={() => {
                setSwitcherOpen(false);
                onPickProject();
              }}
            >
              <Plus size={14} />
              <span>打开其他本地文件夹…</span>
            </button>
          </div>
        )}
      </div>

      <div className="vl-sidebar-group">资产分类</div>
      <nav className="vl-context-nav">
        {CATEGORIES.map(({ id, label, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={category === id ? "page" : undefined}
            onClick={() => onSelectCategory(id)}
          >
            <IconComp size={15} />
            <span className="vl-nav-label-flex">
              <span>{label}</span>
              {activeProject && <small>{counts[id] ?? 0}</small>}
            </span>
          </button>
        ))}
      </nav>

      <p className="vl-sidebar-note" style={{ marginTop: "auto", paddingTop: 12 }}>
        {activeProject
          ? `目录：${activeProject.path}。支持排序、网格预览、复制、移动与批量整理。`
          : "先打开一个本地项目文件夹，即可在这里新建、预览与管理全部项目资产。"}
      </p>
    </aside>
  );
}
