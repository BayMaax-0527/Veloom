import type { FileEntry } from "@veloom/shared";
import {
  ATTACHMENT_PICKER_CATEGORIES,
  type AttachmentPickerCategory,
  classifyAttachmentKind,
  classifyAttachmentPickerCategory,
  formatAttachmentKindLabel,
} from "@veloom/shared/AttachmentTypes.js";
import { getActiveLocale, type I18nKey } from "@veloom/shared/I18n.js";
import { isImageMediaExt } from "@veloom/shared/MediaPortals.js";
import { sameWorkspacePath, toPosixSlashes } from "@veloom/shared/WorkspacePath.js";
import {
  BarChart3,
  Check,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  GitBranch,
  Globe,
  Paperclip,
  Presentation,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";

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

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentKindIcon({
  nameOrPath,
  size = 13,
  className,
}: {
  nameOrPath: string;
  size?: number;
  className?: string;
}) {
  const kind = classifyAttachmentKind(nameOrPath);
  switch (kind) {
    case "mindmap":
      return <GitBranch size={size} className={className} aria-hidden="true" />;
    case "chart":
      return <BarChart3 size={size} className={className} aria-hidden="true" />;
    case "ppt":
      return <Presentation size={size} className={className} aria-hidden="true" />;
    case "spreadsheet":
      return <FileSpreadsheet size={size} className={className} aria-hidden="true" />;
    case "html":
      return <Globe size={size} className={className} aria-hidden="true" />;
    case "code":
      return <FileCode2 size={size} className={className} aria-hidden="true" />;
    case "image":
      return <FileImage size={size} className={className} aria-hidden="true" />;
    case "video":
      return <Film size={size} className={className} aria-hidden="true" />;
    case "archive":
      return <FileArchive size={size} className={className} aria-hidden="true" />;
    case "audio":
      return <FileAudio size={size} className={className} aria-hidden="true" />;
    default:
      return <FileText size={size} className={className} aria-hidden="true" />;
  }
}

function entryToPickedItem(file: FileEntry): PickedAttachmentItem {
  const isSvg = file.ext.toLowerCase() === ".svg";
  return {
    kind: "file",
    label: file.name,
    target: file.relativePath,
    absPath: file.path,
    isExternal: false,
    isImage: !isSvg && isImageMediaExt(file.ext),
    size: file.size,
  };
}

const PICKER_CATEGORY_KEYS: Record<AttachmentPickerCategory, I18nKey> = {
  all: "sf.picker.cat.all",
  markdown: "sf.picker.cat.markdown",
  mindmap: "sf.picker.cat.mindmap",
  office: "sf.picker.cat.office",
  spreadsheet: "sf.picker.cat.spreadsheet",
  code: "sf.picker.cat.code",
  media: "sf.picker.cat.media",
  other: "sf.picker.cat.other",
};

function localizeAttachmentKindLabel(
  nameOrPath: string,
  t: (key: I18nKey, params?: Record<string, string | number>) => string
): string {
  const kind = classifyAttachmentKind(nameOrPath);
  const raw = formatAttachmentKindLabel(nameOrPath);
  switch (kind) {
    case "mindmap":
      return t("sf.common.mindmap");
    case "chart":
      return t("sf.picker.kind.chart");
    case "image":
      return t("sf.common.image");
    case "video":
      return t("sf.common.video");
    case "text":
      return t("sf.picker.kind.text");
    case "archive":
      return t("sf.picker.kind.archive");
    case "audio":
      return t("sf.picker.kind.audio");
    case "code":
      return /^[A-Z0-9+#.-]+$/i.test(raw) ? raw : t("sf.picker.kind.code");
    case "other":
      return /^[A-Z0-9]+$/i.test(raw) ? raw : t("sf.common.file");
    default:
      return raw;
  }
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
  const { t } = useT();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState<AttachmentPickerCategory>("all");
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
    const listProjectFiles = tryGetVeloomClient()?.files?.listProjectFiles;
    if (!projectRoot || typeof listProjectFiles !== "function") {
      setFiles([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void listProjectFiles(projectRoot)
      .then((list) => {
        if (!alive) return;
        const filtered = list
          .filter((f) => !f.isDirectory && f.path !== excludeFilePath)
          .sort((a, b) => a.relativePath.localeCompare(b.relativePath, getActiveLocale(), { numeric: true }));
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

  const countsByCategory = useMemo(() => {
    const counts: Record<AttachmentPickerCategory, number> = {
      all: files.length,
      markdown: 0,
      mindmap: 0,
      office: 0,
      spreadsheet: 0,
      code: 0,
      media: 0,
      other: 0,
    };
    for (const f of files) {
      counts[classifyAttachmentPickerCategory(f.name)] += 1;
    }
    return counts;
  }, [files]);

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files
      .filter((f) => {
        if (category !== "all" && classifyAttachmentPickerCategory(f.name) !== category) return false;
        if (!q) return true;
        const rawKindLabel = formatAttachmentKindLabel(f.name).toLowerCase();
        const kindLabel = localizeAttachmentKindLabel(f.name, t).toLowerCase();
        return (
          f.name.toLowerCase().includes(q) ||
          f.relativePath.toLowerCase().includes(q) ||
          kindLabel.includes(q) ||
          rawKindLabel.includes(q)
        );
      })
      .slice(0, 150);
  }, [files, category, query, t]);

  const isSelected = (file: FileEntry): boolean => {
    const relPosix = toPosixSlashes(file.relativePath);
    if (mode === "manage") {
      return mountedItems.some(
        (m) =>
          toPosixSlashes(m.target) === relPosix ||
          (m.absPath && sameWorkspacePath(m.absPath, file.path)) ||
          sameWorkspacePath(m.target, file.path)
      );
    }
    return draftSelection.some(
      (s) => toPosixSlashes(s.target) === relPosix || sameWorkspacePath(s.absPath, file.path)
    );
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
    const pickLocalAttachments = tryGetVeloomClient()?.files?.pickLocalAttachments;
    if (typeof pickLocalAttachments !== "function") return;
    setPickingExternal(true);
    setErrorText("");
    try {
      const res = await pickLocalAttachments(projectRoot ?? null);
      if (!res.attachments.length) return;
      const picked: PickedAttachmentItem[] = res.attachments
        .filter((a) => Boolean(a.path || a.relativePath))
        .map((a) => {
          const isExternal = Boolean(a.isExternal);
          const target = !isExternal && a.relativePath ? a.relativePath : a.path || a.relativePath || a.name;
          const dotIdx = a.name.lastIndexOf(".");
          const ext = dotIdx >= 0 ? a.name.slice(dotIdx).toLowerCase() : "";
          const isSvg = ext === ".svg";
          return {
            kind: "file" as const,
            label: a.name,
            target,
            absPath: a.path,
            isExternal,
            isImage: !isSvg && (a.kind === "image" || isImageMediaExt(ext)),
            size: a.size,
          };
        });
      if (picked.length === 0) return;
      onPickItems?.(picked);
      if (mode === "insert") {
        onClose();
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t("sf.picker.openSystemBrowserFailed"));
    } finally {
      setPickingExternal(false);
    }
  }

  function handleConfirmInsert() {
    if (draftSelection.length === 0) return;
    onPickItems?.(draftSelection);
    onClose();
  }

  const canPickExternal = typeof tryGetVeloomClient()?.files?.pickLocalAttachments === "function";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      {open && (
        <DialogContent
          size="lg"
          className="vl-att-picker"
          aria-modal="true"
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (isImeComposing(e)) e.preventDefault();
          }}
        >
          <DialogHeader closeLabel={t("sf.common.close")}>
            <DialogTitle className="vl-att-picker-title-group">
              <Paperclip size={14} aria-hidden="true" />
              <span>{title}</span>
            </DialogTitle>
          </DialogHeader>

          <DialogBody>
            <div className="mm-modal-body" style={{ padding: 0 }}>
              {/* Top bar: project vs external entry */}
              <div className="vl-att-picker-top-bar">
                <span className="vl-att-picker-subtitle">{subtitle || t("sf.picker.defaultSubtitle")}</span>
                {canPickExternal && (
                  <button
                    type="button"
                    className="btn-ghost mm-tool-btn vl-att-picker-ext-btn"
                    disabled={pickingExternal}
                    onClick={() => void handlePickExternalFiles()}
                  >
                    <FolderOpen size={13} />
                    <span>{pickingExternal ? t("sf.picker.opening") : t("sf.picker.pickExternal")}</span>
                  </button>
                )}
              </div>

              {/* Mounted chips (manage mode) */}
              {mode === "manage" && (
                <div className="mm-ref-section">
                  <div className="mm-ref-section-head">
                    <span>{t("sf.picker.mountedCount", { count: mountedItems.length })}</span>
                  </div>
                  {mountedItems.length > 0 ? (
                    <div className="mm-ref-chips">
                      {mountedItems.map((item) => {
                        const kindBadge =
                          item.kind === "loom_note"
                            ? t("sf.picker.loomNoteBadge")
                            : localizeAttachmentKindLabel(item.target || item.label, t);
                        return (
                          <div key={`${item.kind}:${item.target}`} className="mm-ref-chip">
                            {item.kind === "loom_note" ? (
                              <LoomGraphIcon size={12} />
                            ) : (
                              <AttachmentKindIcon nameOrPath={item.target || item.label} size={12} />
                            )}
                            <span className="mm-ref-chip-label" title={item.target}>
                              {item.label}
                            </span>
                            <span className="vl-att-kind-tag">{kindBadge}</span>
                            <span className="mm-ref-chip-path" title={item.target}>
                              {item.target}
                            </span>
                            {item.isExternal && (
                              <span className="vl-att-ext-tag">{t("sf.picker.externalBadge")}</span>
                            )}
                            <button
                              type="button"
                              className="icon-btn-sm"
                              title={t("sf.picker.removeMounted")}
                              aria-label={t("sf.picker.removeMounted")}
                              onClick={() => onToggleItem?.(item)}
                            >
                              <X size={11} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="mm-ref-empty">{t("sf.picker.noMounted")}</div>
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
                      placeholder={t("sf.picker.searchPlaceholder")}
                      aria-label={t("sf.picker.searchPlaceholder")}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === "Enter" && mode === "insert") {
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
                        title={t("sf.common.clearSearch")}
                        aria-label={t("sf.common.clearSearch")}
                        onClick={() => setQuery("")}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>

                  <div
                    className="vl-att-cat-tabs"
                    role="tablist"
                    aria-label={t("sf.picker.categoryTabsAria")}
                  >
                    {ATTACHMENT_PICKER_CATEGORIES.map((cat) => {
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
                          <span>{t(PICKER_CATEGORY_KEYS[cat.id])}</span>
                          <span className="vl-att-cat-count">{count}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="mm-ref-picker-list vl-att-picker-list">
                    {loading ? (
                      <div className="mm-ref-empty">{t("sf.picker.scanning")}</div>
                    ) : filteredFiles.length === 0 ? (
                      <div className="mm-ref-empty">
                        {query.trim()
                          ? t("sf.picker.noSearchMatches", { query: query.trim() })
                          : t("sf.picker.emptyCategory")}
                      </div>
                    ) : (
                      filteredFiles.map((file) => {
                        const selected = isSelected(file);
                        const relPosix = toPosixSlashes(file.relativePath);
                        const folderPart = relPosix.includes("/")
                          ? relPosix.slice(0, relPosix.lastIndexOf("/"))
                          : t("sf.picker.projectRoot");
                        const sizeText = formatSize(file.size);
                        const kindBadge = localizeAttachmentKindLabel(file.name, t);
                        return (
                          <button
                            key={file.path}
                            type="button"
                            className={`mm-ref-picker-row${selected ? " is-selected" : ""}`}
                            onClick={() => handleRowClick(file)}
                            onDoubleClick={() => handleRowDoubleClick(file)}
                            title={
                              mode === "insert"
                                ? t("sf.picker.rowInsertTitle", { path: file.relativePath })
                                : t("sf.picker.rowManageTitle", { path: file.relativePath })
                            }
                          >
                            <AttachmentKindIcon nameOrPath={file.name} size={13} />
                            <span className="mm-ref-picker-name">{file.name}</span>
                            <span className="vl-att-kind-tag">{kindBadge}</span>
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
                <div className="mm-ref-empty">{t("sf.picker.noProjectBound")}</div>
              )}

              {errorText && (
                <div className="mm-modal-error" role="alert">
                  {errorText}
                </div>
              )}
            </div>
          </DialogBody>

          <DialogFooter className="vl-att-picker-foot">
            {mode === "insert" ? (
              <>
                <span className="vl-att-picker-foot-hint">
                  {draftSelection.length > 0
                    ? t("sf.picker.selectedCount", { count: draftSelection.length })
                    : t("sf.picker.insertHint")}
                </span>
                <div className="vl-att-picker-foot-actions">
                  <button type="button" className="btn-ghost" onClick={onClose}>
                    {t("sf.common.cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={draftSelection.length === 0}
                    onClick={handleConfirmInsert}
                  >
                    {draftSelection.length > 0
                      ? t("sf.picker.insertWithCount", { count: draftSelection.length })
                      : t("sf.picker.insertBtn")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <span className="vl-att-picker-foot-hint">{t("sf.picker.manageHint")}</span>
                <button type="button" className="btn-primary" onClick={onClose}>
                  {t("sf.common.done")}
                </button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
