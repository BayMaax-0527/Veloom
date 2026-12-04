import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  Paperclip,
  Search,
  X,
} from "lucide-react";
import { isImageMediaExt, isPreviewableMediaExt } from "../../../shared/src/media-portals.js";
import type { FileEntry } from "../../../shared/src/types.js";

export type WorkspaceFileCategory =
  | "all"
  | "markdown"
  | "mindmap"
  | "office"
  | "spreadsheet"
  | "media"
  | "other";

export interface PickedAttachmentItem {
  kind: "file" | "loom_note";
  label: string;
  /** Workspace-relative path for project files; absolute host path for external files */
  target: string;
  absPath?: string;
  isExternal: boolean;
  isImage?: boolean;
  size?: number;
}

interface WorkspaceAttachmentPickerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  mode: "manage" | "insert";
  projectRoot?: string | null;
  excludeFilePath?: string | null;
  /** Currently mounted items (used in `manage` mode for live chips & toggle checkmarks) */
  mountedItems?: PickedAttachmentItem[];
  onClose: () => void;
  /** Called in `manage` mode when toggling a project file or removing a mounted item */
  onToggleItem?: (item: PickedAttachmentItem) => void;
  /** Called when items are picked for addition (`manage` external files or `insert` confirmation) */
  onPickItems?: (items: PickedAttachmentItem[]) => void;
}

const OFFICE_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);
const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs",
  ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".json", ".yaml", ".yml",
  ".toml", ".html", ".htm", ".css", ".scss", ".sql", ".sh",
]);
const ARCHIVE_EXTS = new Set([".zip", ".tar", ".gz", ".tgz", ".rar", ".7z"]);

const CATEGORY_DEFS: ReadonlyArray<{ id: WorkspaceFileCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "markdown", label: "Markdown" },
  { id: "mindmap", label: "思维导图" },
  { id: "office", label: "PDF / Office" },
  { id: "spreadsheet", label: "表格数据" },
  { id: "media", label: "图片 / 视频" },
  { id: "other", label: "其他文件" },
];

export function classifyWorkspaceFile(entry: FileEntry): Exclude<WorkspaceFileCategory, "all"> {
  const lower = entry.name.toLowerCase();
  if (lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json") || lower.endsWith(".vmap")) {
    return "mindmap";
  }
  if (entry.ext === ".md" || entry.ext === ".markdown") return "markdown";
  if (OFFICE_EXTS.has(entry.ext)) return "office";
  if (entry.ext === ".xlsx" || entry.ext === ".xls" || entry.ext === ".csv" || entry.ext === ".tsv") {
    return "spreadsheet";
  }
  if (isPreviewableMediaExt(entry.ext)) return "media";
  return "other";
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileKindIcon({ entry }: { entry: FileEntry }) {
  const cat = classifyWorkspaceFile(entry);
  if (cat === "mindmap") return <GitBranch size={13} />;
  if (cat === "spreadsheet") return <FileSpreadsheet size={13} />;
  if (cat === "media") return <FileImage size={13} />;
  if (CODE_EXTS.has(entry.ext)) return <FileCode2 size={13} />;
  if (ARCHIVE_EXTS.has(entry.ext)) return <FileArchive size={13} />;
  return <FileText size={13} />;
}

function entryToPickedItem(file: FileEntry): PickedAttachmentItem {
  return {
    kind: "file",
    label: file.name,
    target: file.relativePath,
    absPath: file.path,
    isExternal: false,
    isImage: isImageMediaExt(file.ext),
    size: file.size,
  };
}

export function WorkspaceAttachmentPicker({
  open,
  title,
  subtitle,
  mode,
  projectRoot,
  excludeFilePath,
  mountedItems = [],
  onClose,
  onToggleItem,
  onPickItems,
}: WorkspaceAttachmentPickerProps) {
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState<WorkspaceFileCategory>("all");
  const [query, setQuery] = useState("");
  const [draftSelection, setDraftSelection] = useState<PickedAttachmentItem[]>([]);
  const [pickingExternal, setPickingExternal] = useState(false);
  const [errorText, setErrorText] = useState("");

  useEffect(() => {
    if (!open) return;
    setCategory("all");
    setQuery("");
    setDraftSelection([]);
    setErrorText("");
    if (!projectRoot || typeof window.veloom?.files?.listProjectFiles !== "function") {
      setFiles([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void window.veloom.files
      .listProjectFiles(projectRoot)
      .then((list) => {
        if (!alive) return;
        const filtered = list
          .filter((f) => !f.isDirectory && f.path !== excludeFilePath)
          .sort((a, b) => a.relativePath.localeCompare(b.relativePath, "zh-CN", { numeric: true }));
        setFiles(filtered);
      })
      .catch(() => {
        if (alive) setFiles([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, projectRoot, excludeFilePath]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const countsByCategory = useMemo(() => {
    const counts: Record<WorkspaceFileCategory, number> = {
      all: files.length,
      markdown: 0,
      mindmap: 0,
      office: 0,
      spreadsheet: 0,
      media: 0,
      other: 0,
    };
    for (const f of files) {
      counts[classifyWorkspaceFile(f)] += 1;
    }
    return counts;
  }, [files]);

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files
      .filter((f) => {
        if (category !== "all" && classifyWorkspaceFile(f) !== category) return false;
        if (!q) return true;
        return (
          f.name.toLowerCase().includes(q) ||
          f.relativePath.toLowerCase().includes(q)
        );
      })
      .slice(0, 120);
  }, [files, category, query]);

  if (!open) return null;

  const isSelected = (file: FileEntry): boolean => {
    if (mode === "manage") {
      return mountedItems.some(
        (m) => m.target === file.relativePath || (m.absPath && m.absPath === file.path) || m.target === file.path
      );
    }
    return draftSelection.some((s) => s.target === file.relativePath || s.absPath === file.path);
  };

  function handleRowClick(file: FileEntry) {
    const item = entryToPickedItem(file);
    if (mode === "manage") {
      onToggleItem?.(item);
      return;
    }
    setDraftSelection((prev) => {
      const exists = prev.some((s) => s.target === item.target);
      return exists ? prev.filter((s) => s.target !== item.target) : [...prev, item];
    });
  }

  function handleRowDoubleClick(file: FileEntry) {
    if (mode !== "insert") return;
    onPickItems?.([entryToPickedItem(file)]);
    onClose();
  }

  async function handlePickExternalFiles() {
    if (typeof window.veloom?.files?.pickLocalAttachments !== "function") return;
    setPickingExternal(true);
    setErrorText("");
    try {
      const res = await window.veloom.files.pickLocalAttachments(projectRoot ?? null);
      if (!res.attachments.length) return;
      const picked: PickedAttachmentItem[] = res.attachments
        .filter((a) => Boolean(a.path || a.relativePath))
        .map((a) => {
          const isExternal = Boolean(a.isExternal);
          const target = !isExternal && a.relativePath ? a.relativePath : a.path || a.relativePath || a.name;
          const dotIdx = a.name.lastIndexOf(".");
          const ext = dotIdx >= 0 ? a.name.slice(dotIdx).toLowerCase() : "";
          return {
            kind: "file" as const,
            label: a.name,
            target,
            absPath: a.path,
            isExternal,
            isImage: a.kind === "image" || isImageMediaExt(ext),
            size: a.size,
          };
        });
      if (picked.length === 0) return;
      onPickItems?.(picked);
      if (mode === "insert") {
        onClose();
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "无法打开系统文件浏览器");
    } finally {
      setPickingExternal(false);
    }
  }

  function handleConfirmInsert() {
    if (draftSelection.length === 0) return;
    onPickItems?.(draftSelection);
    onClose();
  }

  const canPickExternal = typeof window.veloom?.files?.pickLocalAttachments === "function";

  return (
    <div className="mm-modal-backdrop" onMouseDown={onClose}>
      <div
        className="mm-modal-box is-wide vl-att-picker"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mm-modal-head">
          <div className="vl-att-picker-title-group">
            <Paperclip size={14} />
            <strong>{title}</strong>
          </div>
          <button type="button" className="icon-btn-sm" title="关闭" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        <div className="mm-modal-body">
          {/* Top bar: project vs external entry */}
          <div className="vl-att-picker-top-bar">
            <span className="vl-att-picker-subtitle">
              {subtitle || "从当前项目分类中挑选或搜索；项目外文件可直接打开系统文件浏览器选择"}
            </span>
            {canPickExternal && (
              <button
                type="button"
                className="btn-ghost mm-tool-btn vl-att-picker-ext-btn"
                disabled={pickingExternal}
                onClick={() => void handlePickExternalFiles()}
              >
                <FolderOpen size={13} />
                <span>{pickingExternal ? "正在打开…" : "从电脑选择项目外文件…"}</span>
              </button>
            )}
          </div>

          {/* Mounted chips (manage mode) */}
          {mode === "manage" && (
            <div className="mm-ref-section">
              <div className="mm-ref-section-head">
                <span>已挂载附件（{mountedItems.length}）</span>
              </div>
              {mountedItems.length > 0 ? (
                <div className="mm-ref-chips">
                  {mountedItems.map((item) => (
                    <div key={`${item.kind}:${item.target}`} className="mm-ref-chip">
                      {item.kind === "loom_note" ? <Layers size={12} /> : <FileText size={12} />}
                      <span className="mm-ref-chip-label" title={item.target}>
                        {item.label}
                      </span>
                      <span className="mm-ref-chip-path" title={item.target}>
                        {item.target}
                      </span>
                      {item.isExternal && <span className="vl-att-ext-tag">外部</span>}
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="移除挂载"
                        onClick={() => onToggleItem?.(item)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mm-ref-empty">
                  暂未挂载文件；在下方分类列表点选项目文件，或点击右上角从电脑选择本地文件。
                </div>
              )}
            </div>
          )}

          {/* Project files browser: instant search + category tabs + scrollable list */}
          {projectRoot ? (
            <div className="mm-ref-section">
              <div className="mm-ref-search">
                <Search size={13} />
                <input
                  className="mm-ref-search-input"
                  autoFocus
                  placeholder="搜索项目内的文档、导图、表格、PDF 或图片…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && mode === "insert") {
                      if (draftSelection.length > 0) {
                        e.preventDefault();
                        handleConfirmInsert();
                      } else if (filteredFiles.length === 1) {
                        e.preventDefault();
                        handleRowDoubleClick(filteredFiles[0]);
                      }
                    }
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="icon-btn-sm"
                    title="清空搜索"
                    onClick={() => setQuery("")}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <div className="vl-att-cat-tabs" role="tablist" aria-label="项目文件分类">
                {CATEGORY_DEFS.map((cat) => {
                  const count = countsByCategory[cat.id];
                  if (cat.id !== "all" && count === 0) return null;
                  const active = category === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`vl-att-cat-pill${active ? " is-active" : ""}`}
                      onClick={() => setCategory(cat.id)}
                    >
                      <span>{cat.label}</span>
                      <span className="vl-att-cat-count">{count}</span>
                    </button>
                  );
                })}
              </div>

              <div className="mm-ref-picker-list vl-att-picker-list">
                {loading ? (
                  <div className="mm-ref-empty">正在扫描当前项目文件…</div>
                ) : filteredFiles.length === 0 ? (
                  <div className="mm-ref-empty">
                    {query.trim()
                      ? `未找到包含「${query.trim()}」的项目文件；如需项目外文件请点击上方「从电脑选择项目外文件…」。`
                      : "当前分类下暂无项目文件"}
                  </div>
                ) : (
                  filteredFiles.map((file) => {
                    const selected = isSelected(file);
                    const folderPart = file.relativePath.includes("/")
                      ? file.relativePath.slice(0, file.relativePath.lastIndexOf("/"))
                      : "项目根目录";
                    const sizeText = formatSize(file.size);
                    return (
                      <button
                        key={file.path}
                        type="button"
                        className={`mm-ref-picker-row${selected ? " is-selected" : ""}`}
                        onClick={() => handleRowClick(file)}
                        onDoubleClick={() => handleRowDoubleClick(file)}
                        title={
                          mode === "insert"
                            ? `${file.relativePath}（单击勾选，双击直接插入）`
                            : `${file.relativePath}（点击切换挂载）`
                        }
                      >
                        <FileKindIcon entry={file} />
                        <span className="mm-ref-picker-name">{file.name}</span>
                        <span className="mm-ref-picker-rel">{folderPart}</span>
                        {sizeText && <span className="vl-att-picker-size">{sizeText}</span>}
                        {selected && <Check size={13} className="mm-ref-picker-check" />}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <div className="mm-ref-empty">
              当前未绑定本地项目目录，可直接点击上方「从电脑选择项目外文件…」。
            </div>
          )}

          {errorText && <div className="mm-modal-error">{errorText}</div>}
        </div>

        <div className="mm-modal-foot vl-att-picker-foot">
          {mode === "insert" ? (
            <>
              <span className="vl-att-picker-foot-hint">
                {draftSelection.length > 0
                  ? `已选择 ${draftSelection.length} 份项目文件`
                  : "单击可多选，双击文件可直接插入"}
              </span>
              <div className="vl-att-picker-foot-actions">
                <button type="button" className="btn-ghost" onClick={onClose}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={draftSelection.length === 0}
                  onClick={handleConfirmInsert}
                >
                  {draftSelection.length > 0 ? `插入附件 (${draftSelection.length})` : "插入附件"}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="vl-att-picker-foot-hint">
                以此创作时会自动带入已挂载附件与链接
              </span>
              <button type="button" className="btn-primary" onClick={onClose}>
                完成
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
