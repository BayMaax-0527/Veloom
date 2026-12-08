import React from "react";
import {
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Presentation,
} from "lucide-react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { SpaceCategory } from "./SpaceView.js";

interface SpaceSidebarProps {
  activeProject: ProjectRecord | null;
  category: SpaceCategory;
  counts: Record<SpaceCategory, number>;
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
  activeProject,
  category,
  counts,
  onSelectCategory,
}: SpaceSidebarProps) {
  return (
    <aside className="vl-context" aria-label="空间导航">
      <div className="vl-context-heading">空间</div>

      <div className="vl-sidebar-group">资产分类</div>
      <nav className="vl-context-nav" aria-label="空间资产分类">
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
    </aside>
  );
}
