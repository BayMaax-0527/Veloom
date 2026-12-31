import type React from "react";
import {
  BarChart3,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Mail,
  Presentation,
  X,
} from "lucide-react";
import { isChartFileName, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import type { FileEntry } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";

const IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".heic",
  ".heif",
]);
const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".json",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".sql",
  ".sh",
  ".py",
  ".toml",
  ".xml",
]);
const OFFICE_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function isMindMapName(name: string): boolean {
  return isMindMapFileName(name);
}

export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort(
    (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || naturalCollator.compare(a.name, b.name)
  );
}

export function getParentDir(targetPath: string): string {
  const normalized = targetPath.replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : normalized;
}

export function getAncestorDirs(filePath: string, rootPath: string): string[] {
  const normRoot = rootPath.replace(/\/+$/, "");
  if (!filePath.startsWith(`${normRoot}/`)) return [];
  const rel = filePath.slice(normRoot.length + 1);
  const parts = rel.split("/");
  if (parts.length <= 1) return [];
  const dirs: string[] = [];
  let cur = normRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = `${cur}/${parts[i]}`;
    dirs.push(cur);
  }
  return dirs;
}

export function FileTreeIcon({ entry, expanded }: { entry: FileEntry; expanded?: boolean }) {
  if (entry.isDirectory) {
    return expanded ? <FolderOpen size={14} /> : <Folder size={14} />;
  }
  if (isMindMapName(entry.name)) return <GitBranch size={14} />;
  if (isChartFileName(entry.name)) return <BarChart3 size={14} />;
  const ext = entry.ext.toLowerCase();
  if (ext === ".xlsx" || ext === ".xlsm" || ext === ".xls" || ext === ".csv" || ext === ".tsv")
    return <FileSpreadsheet size={14} />;
  if (ext === ".pptx" || ext === ".ppt") return <Presentation size={14} />;
  if (ext === ".zip") return <FileArchive size={14} />;
  if (ext === ".eml") return <Mail size={14} />;
  if (IMAGE_EXTS.has(ext)) return <FileImage size={14} />;
  if (CODE_EXTS.has(ext)) return <FileCode2 size={14} />;
  if (OFFICE_EXTS.has(ext)) return <FileText size={14} />;
  return <FileText size={14} />;
}

export function highlightFileMatch(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rft-mark">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export interface FileTreeCreatingState {
  kind: "markdown" | "mindmap" | "folder";
  parentDir: string;
  parentLabel: string;
}

export function FileTreeCreateBox({
  creatingState,
  newItemName,
  onNameChange,
  onSubmit,
  onCancel,
}: {
  creatingState: FileTreeCreatingState;
  newItemName: string;
  onNameChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const targetTemplate = t(
    creatingState.kind === "markdown"
      ? "sf.tree.createMarkdownIn"
      : creatingState.kind === "mindmap"
        ? "sf.tree.createMindmapIn"
        : "sf.tree.createFolderIn",
    { parent: "\0" }
  );
  const [beforeParent, afterParent] = targetTemplate.split("\0");
  return (
    <div className="rft-create-box">
      <div className="rft-create-target">
        <span>
          {beforeParent}
          <code>{creatingState.parentLabel}</code>
          {afterParent}
        </span>
        <button
          type="button"
          className="icon-btn-xs"
          title={t("sf.tree.cancelCreate")}
          aria-label={t("sf.tree.cancelCreate")}
          onClick={onCancel}
        >
          <X size={11} />
        </button>
      </div>
      <div className="create-map-bar" style={{ padding: 0, borderBottom: "none" }}>
        <input
          className="text-input"
          style={{ height: "var(--vl-control-md)", fontSize: "var(--vl-text-xs)" }}
          placeholder={
            creatingState.kind === "markdown"
              ? t("sf.tree.createMarkdownPlaceholder")
              : creatingState.kind === "mindmap"
                ? t("sf.tree.createMindmapPlaceholder")
                : t("sf.tree.createFolderPlaceholder")
          }
          value={newItemName}
          onChange={(e) => onNameChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) onSubmit();
            if (e.key === "Escape") onCancel();
          }}
          autoFocus
        />
        <button
          type="button"
          className="btn-primary mm-tool-btn"
          style={{ flexShrink: 0 }}
          onClick={onSubmit}
        >
          {t("sf.common.create")}
        </button>
      </div>
    </div>
  );
}

export function FileTreeSearchResults({
  loadingSearch,
  searchQuery,
  searchHits,
  searchFocusIdx,
  activeFilePath,
  renamingEntry,
  onHoverIdx,
  onOpenFile,
  onContextMenu,
  renderRenameInput,
  renderMoreButton,
}: {
  loadingSearch: boolean;
  searchQuery: string;
  searchHits: FileEntry[];
  searchFocusIdx: number;
  activeFilePath?: string | null;
  renamingEntry: FileEntry | null;
  onHoverIdx: (idx: number) => void;
  onOpenFile: (entry: FileEntry) => void;
  onContextMenu: (entry: FileEntry, event: React.MouseEvent<HTMLElement>) => void;
  renderRenameInput: (entry: FileEntry) => React.ReactNode;
  renderMoreButton: (entry: FileEntry) => React.ReactNode;
}) {
  const { t } = useT();
  const trimmed = searchQuery.trim();
  if (loadingSearch) {
    return <div className="rft-sub-note">{t("sf.tree.searchingWorkspace")}</div>;
  }
  if (searchHits.length === 0) {
    return <div className="rft-sub-note">{t("sf.tree.noSearchMatches", { query: trimmed })}</div>;
  }
  return (
    <>
      <div className="rft-search-count">{t("sf.tree.searchMatchesCount", { count: searchHits.length })}</div>
      {searchHits.map((entry, idx) => (
        <div key={entry.path} className="rft-row-wrap" onContextMenu={(event) => onContextMenu(entry, event)}>
          {renamingEntry?.path === entry.path ? (
            renderRenameInput(entry)
          ) : (
            <>
              <button
                type="button"
                className={`rft-search-row ${activeFilePath === entry.path || idx === searchFocusIdx ? "active" : ""}`}
                title={entry.relativePath}
                onMouseEnter={() => onHoverIdx(idx)}
                onClick={() => onOpenFile(entry)}
              >
                <span className="rft-icon">
                  <FileTreeIcon entry={entry} />
                </span>
                <span className="rft-search-texts">
                  <span className="rft-name">{highlightFileMatch(entry.name, trimmed)}</span>
                  <span className="rft-rel">{highlightFileMatch(entry.relativePath, trimmed)}</span>
                </span>
              </button>
              {renderMoreButton(entry)}
            </>
          )}
        </div>
      ))}
    </>
  );
}
