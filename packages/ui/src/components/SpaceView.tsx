import React, { useCallback, useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  ExternalLink,
  Eye,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Pencil,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { createDefaultMindMap } from "../../../shared/src/mindmap.js";
import type {
  CanvasDraftRecord,
  FileEntry,
  OfficePreviewData,
  ProjectRecord,
  SpreadsheetPreviewData,
} from "../../../shared/src/types.js";
import { MarkdownEditor, type MarkdownEditorMode } from "./MarkdownEditor.js";
import { MindMapCanvas } from "./MindMapCanvas.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

export type SpaceCategory = "all" | "markdown" | "mindmap" | "office" | "spreadsheet" | "other";

interface Props {
  project: ProjectRecord | null;
  category: SpaceCategory;
  requestedFilePath?: string | null;
  onConsumeRequestedFile?: () => void;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  drafts?: CanvasDraftRecord[];
  onRefreshDrafts?: () => Promise<void>;
  onPickProject: () => void;
  onAskAiInChat: (promptText: string, filePath?: string) => void;
}

const TEXT_EDITABLE_EXTS = new Set([
  ".md",
  ".txt",
  ".json",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".html",
  ".yml",
  ".yaml",
  ".sql",
]);

const OFFICE_DOC_EXTS = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt"]);

export function classifyFileEntry(entry: FileEntry): Exclude<SpaceCategory, "all"> {
  const lower = entry.name.toLowerCase();
  if (lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json")) {
    return "mindmap";
  }
  if (entry.ext === ".md") return "markdown";
  if (OFFICE_DOC_EXTS.has(entry.ext)) return "office";
  if (entry.ext === ".xlsx" || entry.ext === ".csv") return "spreadsheet";
  return "other";
}

function formatBytes(size: number): string {
  if (size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function SpaceView({
  project,
  category,
  requestedFilePath,
  onConsumeRequestedFile,
  fileChangedSignal,
  drafts = [],
  onRefreshDrafts,
  onPickProject,
  onAskAiInChat,
}: Props) {
  const [currentDir, setCurrentDir] = useState<string | null>(project?.path ?? null);
  const [dirEntries, setDirEntries] = useState<FileEntry[]>([]);
  const [allProjectFiles, setAllProjectFiles] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(false);

  // Opened file state
  const [openFile, setOpenFile] = useState<FileEntry | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [initialEditorMode, setInitialEditorMode] = useState<MarkdownEditorMode>("preview");
  const [spreadsheetData, setSpreadsheetData] = useState<SpreadsheetPreviewData | null>(null);
  const [officeData, setOfficeData] = useState<OfficePreviewData | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [externalConflict, setExternalConflict] = useState(false);

  // Create / Rename modal
  const [createModal, setCreateModal] = useState<"markdown" | "mindmap" | "folder" | null>(null);
  const [createName, setCreateName] = useState("");
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const projectRoot = project?.path ?? null;

  useEffect(() => {
    setCurrentDir(projectRoot);
    setOpenFile(null);
    setFileContent("");
    setSpreadsheetData(null);
    setOfficeData(null);
    setSearchQuery("");
    setStatusMessage(null);
  }, [projectRoot]);

  const refreshFiles = useCallback(async () => {
    if (!projectRoot) {
      setDirEntries([]);
      setAllProjectFiles([]);
      return;
    }
    setLoading(true);
    try {
      const targetDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;
      const [dirList, recursiveList] = await Promise.all([
        window.veloom.files.list(targetDir, projectRoot),
        window.veloom.files.listProjectFiles(projectRoot),
      ]);
      setDirEntries(dirList);
      setAllProjectFiles(recursiveList);
    } finally {
      setLoading(false);
    }
  }, [projectRoot, currentDir]);

  useEffect(() => {
    void refreshFiles();
  }, [refreshFiles]);

  // If switching category while inspecting a file, return to list so the category change is obvious
  useEffect(() => {
    setOpenFile(null);
    setSpreadsheetData(null);
    setOfficeData(null);
  }, [category]);

  const visibleEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let base: FileEntry[];
    if (category === "all" && !q) {
      base = dirEntries;
    } else if (category === "all" && q) {
      base = allProjectFiles.filter(
        (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
      );
    } else {
      base = allProjectFiles.filter((f) => classifyFileEntry(f) === category);
      if (q) {
        base = base.filter(
          (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
        );
      }
    }
    return base;
  }, [category, searchQuery, dirEntries, allProjectFiles]);

  const openEntry = useCallback(
    async (entry: FileEntry, mode?: MarkdownEditorMode, forceReload = false) => {
      if (!projectRoot) return;
      if (entry.isDirectory) {
        setCurrentDir(entry.path);
        return;
      }
      const resolvedMode: MarkdownEditorMode =
        mode ?? (entry.ext === ".md" ? "rich" : "preview");
      if (
        !forceReload &&
        openFile &&
        openFile.path !== entry.path &&
        editorDirty &&
        !window.confirm(`文件「${openFile.name}」有未保存的修改，确定放弃并切换吗？`)
      ) {
        return;
      }

      setStatusMessage(null);
      setExternalConflict(false);
      setEditorDirty(false);
      setSpreadsheetData(null);
      setOfficeData(null);

      const kind = classifyFileEntry(entry);

      if (kind === "mindmap") {
        const res = await window.veloom.files.readText(entry.path, projectRoot);
        setOpenFile(entry);
        setFileContent(res.content);
        await window.veloom.files.setActiveCanvas({
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: "mindmap",
        });
        return;
      }

      if (kind === "office") {
        const data = await window.veloom.files.readOfficePreview(entry.path, projectRoot);
        setOpenFile(entry);
        setOfficeData(data);
        await window.veloom.files.setActiveCanvas({
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: data.kind,
        });
        return;
      }

      if (kind === "spreadsheet") {
        const data = await window.veloom.files.readSpreadsheet(entry.path, projectRoot);
        setOpenFile(entry);
        setSpreadsheetData(data);
        await window.veloom.files.setActiveCanvas({
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: "spreadsheet",
        });
        return;
      }

      if (TEXT_EDITABLE_EXTS.has(entry.ext)) {
        const res = await window.veloom.files.readText(entry.path, projectRoot);
        setOpenFile(entry);
        setFileContent(res.content);
        setInitialEditorMode(resolvedMode);
        await window.veloom.files.setActiveCanvas({
          filePath: entry.path,
          targetId: entry.relativePath,
          title: entry.name,
          kind: entry.ext === ".md" ? "markdown" : "text",
        });
        return;
      }

      setOpenFile(entry);
      setFileContent("");
      await window.veloom.files.setActiveCanvas({
        filePath: entry.path,
        targetId: entry.relativePath,
        title: entry.name,
        kind: "other",
      });
    },
    [projectRoot, openFile, editorDirty]
  );

  // Watch currently open file on disk for external changes
  useEffect(() => {
    if (!openFile || !projectRoot) return;
    void window.veloom.files.watchFile(openFile.path, projectRoot);
    return () => {
      void window.veloom.files.unwatchFile();
    };
  }, [openFile?.path, projectRoot]);

  // React to live disk change notifications
  useEffect(() => {
    if (!fileChangedSignal || !openFile || !projectRoot) return;
    if (fileChangedSignal.filePath !== openFile.path) return;
    if (editorDirty) {
      setExternalConflict(true);
      return;
    }
    void openEntry(openFile, initialEditorMode, true).then(() => {
      setStatusMessage("磁盘文件已由外部更新，已自动刷新内容");
    });
  }, [fileChangedSignal?.seq]);

  // Open file requested externally (e.g. "Maximize to Space" from chat right pane)
  useEffect(() => {
    if (!requestedFilePath || !projectRoot) return;
    if (!requestedFilePath.startsWith(projectRoot)) {
      onConsumeRequestedFile?.();
      return;
    }
    const rel = requestedFilePath.slice(projectRoot.length).replace(/^\/+/, "");
    const name = rel.split("/").pop() || rel;
    const dotIdx = name.lastIndexOf(".");
    const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
    void openEntry(
      { name, path: requestedFilePath, relativePath: rel, isDirectory: false, size: 0, ext },
      ext === ".md" ? "rich" : "edit"
    ).finally(() => {
      onConsumeRequestedFile?.();
    });
  }, [requestedFilePath, projectRoot, openEntry, onConsumeRequestedFile]);

  async function handleCreateSubmit() {
    if (!projectRoot || !createModal) return;
    const raw = createName.trim();
    if (!raw) return;
    const safe = raw.replace(/[\\/:*?"<>|]/g, "-");
    const baseDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;

    if (createModal === "folder") {
      const target = `${baseDir.replace(/\/$/, "")}/${safe}`;
      await window.veloom.files.createDir(target, projectRoot);
      setCreateModal(null);
      setCreateName("");
      await refreshFiles();
      return;
    }

    if (createModal === "markdown") {
      const fileName = safe.endsWith(".md") ? safe : `${safe}.md`;
      const fullPath = `${baseDir.replace(/\/$/, "")}/${fileName}`;
      const title = fileName.replace(/\.md$/i, "");
      const starter = `# ${title}\n\n`;
      await window.veloom.files.writeText(fullPath, projectRoot, starter);
      setCreateModal(null);
      setCreateName("");
      await refreshFiles();
      const rel = fullPath.slice(projectRoot.length).replace(/^\/+/, "");
      await openEntry(
        { name: fileName, path: fullPath, relativePath: rel, isDirectory: false, size: starter.length, ext: ".md" },
        "rich"
      );
      return;
    }

    if (createModal === "mindmap") {
      const fileName = safe.endsWith(".mindmap.json") ? safe : `${safe}.mindmap.json`;
      const fullPath = `${baseDir.replace(/\/$/, "")}/${fileName}`;
      const title = fileName.replace(/\.mindmap\.json$/i, "");
      const doc = createDefaultMindMap(title);
      const rawJson = JSON.stringify(doc, null, 2);
      await window.veloom.files.writeText(fullPath, projectRoot, rawJson);
      setCreateModal(null);
      setCreateName("");
      await refreshFiles();
      const rel = fullPath.slice(projectRoot.length).replace(/^\/+/, "");
      await openEntry({
        name: fileName,
        path: fullPath,
        relativePath: rel,
        isDirectory: false,
        size: rawJson.length,
        ext: ".json",
      });
    }
  }

  async function handleRenameSubmit() {
    if (!projectRoot || !renameTarget || !renameValue.trim()) return;
    await window.veloom.files.renameItem(renameTarget.path, renameValue.trim(), projectRoot);
    setRenameTarget(null);
    setRenameValue("");
    await refreshFiles();
  }

  async function handleDelete(entry: FileEntry) {
    if (!projectRoot) return;
    await window.veloom.files.deleteItem(entry.path, projectRoot);
    if (openFile?.path === entry.path) {
      setOpenFile(null);
    }
    setStatusMessage(`已移至废纸篓：${entry.name}`);
    await refreshFiles();
  }

  async function handleImport() {
    if (!projectRoot) return;
    const baseDir = currentDir && currentDir.startsWith(projectRoot) ? currentDir : projectRoot;
    const res = await window.veloom.files.importFiles(baseDir, projectRoot);
    if (res.imported.length > 0) {
      setStatusMessage(`已导入 ${res.imported.length} 个文件`);
      await refreshFiles();
    }
  }

  const breadcrumbs = useMemo(() => {
    if (!project || !currentDir) return [];
    const rel = currentDir.startsWith(project.path)
      ? currentDir.slice(project.path.length).replace(/^\/+/, "")
      : "";
    const parts = rel ? rel.split("/") : [];
    const items: Array<{ label: string; path: string }> = [{ label: project.name, path: project.path }];
    let acc = project.path;
    for (const part of parts) {
      acc = `${acc.replace(/\/$/, "")}/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [project, currentDir]);

  if (!project) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 64 }}>
            <span className="empty-badge">空间</span>
            <h2>先打开一个本地项目文件夹</h2>
            <p>空间直接映射你的本地项目目录，可随时新建、预览、编辑与管理 Markdown 文档、思维导图、表格和各类文件。</p>
            <button type="button" className="btn-primary" onClick={onPickProject}>
              <FolderOpen size={14} />
              选择本地项目文件夹
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Full-width opened file editor / viewer mode
  if (openFile) {
    const kind = classifyFileEntry(openFile);
    const editable = TEXT_EDITABLE_EXTS.has(openFile.ext) && kind !== "mindmap";
    const fileDrafts = drafts.filter((d) => d.status === "pending" && d.filePath === openFile.path);

    return (
      <div className="space-page">
        <div className="space-topbar">
          <div className="space-topbar-left">
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => {
                if (
                  editorDirty &&
                  !window.confirm(`文件「${openFile.name}」有未保存的修改，确定放弃并返回吗？`)
                ) {
                  return;
                }
                setOpenFile(null);
                setSpreadsheetData(null);
                setOfficeData(null);
                setEditorDirty(false);
                setExternalConflict(false);
              }}
            >
              <ArrowLeft size={13} />
              <span>返回空间</span>
            </button>
            <span className="space-open-title">{openFile.name}</span>
            <span className="pill-tag" style={{ fontFamily: "var(--mono)" }}>
              {openFile.relativePath}
            </span>
          </div>

          <div className="space-topbar-actions">
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => void window.veloom.files.revealInFinder(openFile.path, project.path)}
            >
              <ExternalLink size={12} />
              <span>访达</span>
            </button>

            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() =>
                onAskAiInChat(
                  `请查看项目文件 \`${openFile.relativePath}\`，帮我梳理要点或提出优化建议：`,
                  openFile.path
                )
              }
            >
              <Sparkles size={12} />
              <span>带入对话协作</span>
            </button>
          </div>
        </div>

        {externalConflict && (
          <div className="disk-conflict-banner">
            <span>该文件已在磁盘上被外部修改，当前有未保存内容：</span>
            <div className="disk-conflict-actions">
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                onClick={() => void openEntry(openFile, initialEditorMode, true)}
              >
                加载磁盘最新
              </button>
              <button
                type="button"
                className="btn-ghost mm-tool-btn"
                onClick={() => setExternalConflict(false)}
              >
                保留当前编辑
              </button>
            </div>
          </div>
        )}

        {statusMessage && <div className="draft-feedback">{statusMessage}</div>}

        <div className="space-canvas-host">
          {kind === "mindmap" ? (
            <MindMapCanvas
              filePath={openFile.path}
              relativePath={openFile.relativePath}
              fileName={openFile.name}
              rawContent={fileContent}
              aiDrafts={fileDrafts}
              onResolveAiDraft={async (draftId, accept, mergedJson) => {
                const res = await window.veloom.files.resolveDraft({
                  draftId,
                  status: accept ? "applied" : "rejected",
                  projectRoot: project.path,
                  nextContent: accept ? mergedJson : undefined,
                });
                if (res.ok && accept && mergedJson) {
                  setFileContent(mergedJson);
                  setExternalConflict(false);
                  setStatusMessage("已采纳 AI 思维导图修订并保存");
                }
                await onRefreshDrafts?.();
              }}
              onSave={async (nextJson) => {
                await window.veloom.files.writeText(openFile.path, project.path, nextJson);
                setFileContent(nextJson);
                setExternalConflict(false);
                setStatusMessage("思维导图已保存");
              }}
              onDirtyChange={setEditorDirty}
              onAnchorChange={(anchor) => {
                void window.veloom.files.setActiveCanvas({
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: "mindmap",
                  mindmapNodeId: anchor?.nodeId,
                  mindmapNodePath: anchor?.nodePath,
                  selectedText: anchor?.summary,
                });
              }}
              onAskAiForBranch={(prompt) => onAskAiInChat(prompt, openFile.path)}
              onOpenLocalFile={(p) => {
                if (projectRoot && p.startsWith(projectRoot)) {
                  const rel = p.slice(projectRoot.length).replace(/^\/+/, "");
                  const name = rel.split("/").pop() || rel;
                  const dotIdx = name.lastIndexOf(".");
                  void openEntry({
                    name,
                    path: p,
                    relativePath: rel,
                    isDirectory: false,
                    size: 0,
                    ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
                  });
                }
              }}
            />
          ) : kind === "office" && officeData ? (
            <OfficeDocPreview
              relativePath={openFile.relativePath}
              data={officeData}
              onAnchorChange={(anchor) => {
                void window.veloom.files.setActiveCanvas({
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: anchor?.kind ?? officeData.kind,
                  pageNumber: anchor?.pageNumber,
                  regionRect: anchor?.regionRect,
                  paragraphIndex: anchor?.paragraphIndex,
                  slideNumber: anchor?.slideNumber,
                  slideBlockId: anchor?.slideBlockId,
                  selectedText: anchor?.selectedText,
                });
              }}
              onAskAi={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : kind === "spreadsheet" && spreadsheetData ? (
            <SpreadsheetPreview
              relativePath={openFile.relativePath}
              data={spreadsheetData}
              onRangeSelected={(anchor) => {
                void window.veloom.files.setActiveCanvas({
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: "spreadsheet",
                  sheetRange: anchor?.range,
                  selectedText: anchor?.previewText,
                });
              }}
              onAskAiForRange={(prompt) => onAskAiInChat(prompt, openFile.path)}
            />
          ) : editable ? (
            <MarkdownEditor
              key={openFile.path}
              value={fileContent}
              documentTitle={openFile.name}
              documentFilePath={openFile.path}
              projectRoot={project.path}
              isMarkdown={openFile.ext === ".md"}
              initialMode={initialEditorMode}
              aiDrafts={fileDrafts}
              onAcceptAiDraft={async (aiDraft, nextContent) => {
                await window.veloom.files.resolveDraft({
                  draftId: aiDraft.draftId,
                  status: "applied",
                  projectRoot: project.path,
                  nextContent,
                });
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已采纳 AI 修订并写回文件");
                await onRefreshDrafts?.();
              }}
              onRejectAiDraft={async (draftId) => {
                await window.veloom.files.resolveDraft({ draftId, status: "rejected" });
                await onRefreshDrafts?.();
              }}
              onRefineAiDraft={(aiDraft, instruction) => {
                onAskAiInChat(
                  `针对文件 \`${openFile.relativePath}\` 的修订建议：\n原句：${aiDraft.originalText.slice(0, 320)}\n建议稿：${aiDraft.replacement.slice(0, 420)}\n\n请按以下要求继续调整并重新通过 \`veloom_propose_edit\` 提交修订草稿：${instruction}`,
                  openFile.path
                );
              }}
              onSave={async (nextContent) => {
                await window.veloom.files.writeText(openFile.path, project.path, nextContent);
                setFileContent(nextContent);
                setExternalConflict(false);
                setStatusMessage("已保存到本地文件");
                await refreshFiles();
              }}
              onDirtyChange={setEditorDirty}
              onSelectionChange={(selected) => {
                void window.veloom.files.setActiveCanvas({
                  filePath: openFile.path,
                  targetId: openFile.relativePath,
                  title: openFile.name,
                  kind: openFile.ext === ".md" ? "markdown" : "text",
                  selectedText: selected || undefined,
                });
              }}
              onAskAiForSelection={(selected, instruction) => {
                const request = instruction
                  ? `改写要求：${instruction}\n请直接按要求修订，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：`
                  : "请帮我优化这段表达，并通过 MCP 工具 veloom_propose_edit 提交可对比采纳的修订草稿：";
                onAskAiInChat(
                  `针对文件 \`${openFile.relativePath}\` 中选中的片段：\n> ${selected.slice(0, 400)}\n\n${request}`,
                  openFile.path
                );
              }}
              onOpenLocalFile={(p) => {
                if (projectRoot && p.startsWith(projectRoot)) {
                  const rel = p.slice(projectRoot.length).replace(/^\/+/, "");
                  const name = rel.split("/").pop() || rel;
                  const dotIdx = name.lastIndexOf(".");
                  void openEntry({
                    name,
                    path: p,
                    relativePath: rel,
                    isDirectory: false,
                    size: 0,
                    ext: dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "",
                  });
                }
              }}
            />
          ) : (
            <div className="space-binary-placeholder">
              <FileText size={28} color="var(--vl-muted)" />
              <div>
                <strong>{openFile.name}</strong>
                <p>当前文件类型（{openFile.ext || "二进制"}）暂不支持内置直接编辑，可在访达打开或直接让 AI 读取处理。</p>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void window.veloom.files.revealInFinder(openFile.path, project.path)}
                >
                  <ExternalLink size={13} />
                  在访达中显示
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onAskAiInChat(`请帮我读取并分析项目文件 \`${openFile.relativePath}\`：`, openFile.path)}
                >
                  <Sparkles size={13} />
                  交给 AI 处理
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const categoryTitles: Record<SpaceCategory, string> = {
    all: "全部文件",
    markdown: "Markdown 文档",
    mindmap: "思维导图",
    office: "PDF / Word / PPT",
    spreadsheet: "表格与数据",
    other: "其他文件",
  };

  return (
    <div className="space-page">
      <div className="space-topbar">
        <div className="space-topbar-left">
          {category === "all" ? (
            <div className="space-breadcrumbs">
              {breadcrumbs.map((bc, idx) => (
                <React.Fragment key={bc.path}>
                  {idx > 0 && <span className="space-bc-sep">/</span>}
                  <button
                    type="button"
                    className={`space-bc-btn ${idx === breadcrumbs.length - 1 ? "current" : ""}`}
                    onClick={() => setCurrentDir(bc.path)}
                  >
                    {bc.label}
                  </button>
                </React.Fragment>
              ))}
            </div>
          ) : (
            <span className="space-open-title">{categoryTitles[category]}</span>
          )}
        </div>

        <div className="space-topbar-actions">
          <div className="space-search-box">
            <Search size={13} className="vl-search-icon" />
            <input
              className="vl-search-input"
              style={{ height: 28, width: 180, fontSize: 12 }}
              placeholder="搜索空间文件…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <button
            type="button"
            className="btn-primary mm-tool-btn"
            onClick={() => {
              setCreateName("");
              setCreateModal("markdown");
            }}
          >
            <FilePlus2 size={12} />
            <span>新建文档</span>
          </button>

          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onClick={() => {
              setCreateName("");
              setCreateModal("mindmap");
            }}
          >
            <GitBranch size={12} />
            <span>新建脑图</span>
          </button>

          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onClick={() => {
              setCreateName("");
              setCreateModal("folder");
            }}
          >
            <FolderPlus size={12} />
            <span>文件夹</span>
          </button>

          <button type="button" className="btn-ghost mm-tool-btn" onClick={() => void handleImport()}>
            <Upload size={12} />
            <span>导入</span>
          </button>

          <button
            type="button"
            className="icon-btn-sm"
            title="刷新"
            onClick={() => void refreshFiles()}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {statusMessage && <div className="draft-feedback">{statusMessage}</div>}

      <div className="space-list-scroll">
        {loading ? (
          <div className="space-empty">正在读取项目文件…</div>
        ) : visibleEntries.length === 0 ? (
          <div className="space-empty">
            {searchQuery
              ? "没有匹配的文件"
              : "当前分类下还没有文件，可以点击右上角新建 Markdown 文档、思维导图或导入本地文件。"}
          </div>
        ) : (
          <div className="space-table">
            {visibleEntries.map((entry) => {
              const kind = entry.isDirectory ? "folder" : classifyFileEntry(entry);
              return (
                <div className="space-row" key={entry.path}>
                  <button
                    type="button"
                    className="space-row-main"
                    onClick={() => void openEntry(entry)}
                  >
                    <span className="space-row-icon">
                      {kind === "folder" ? (
                        <Folder size={15} />
                      ) : kind === "mindmap" ? (
                        <GitBranch size={15} />
                      ) : kind === "office" ? (
                        entry.ext === ".pptx" || entry.ext === ".ppt" ? (
                          <Presentation size={15} />
                        ) : (
                          <FileText size={15} />
                        )
                      ) : kind === "spreadsheet" ? (
                        <FileSpreadsheet size={15} />
                      ) : (
                        <FileText size={15} />
                      )}
                    </span>
                    <span className="space-row-name">{entry.name}</span>
                    {(category !== "all" || searchQuery) && (
                      <span className="space-row-rel">{entry.relativePath}</span>
                    )}
                    <span className="space-row-type">
                      {kind === "folder"
                        ? "文件夹"
                        : kind === "mindmap"
                          ? "思维导图"
                          : kind === "markdown"
                            ? "Markdown"
                            : kind === "office"
                              ? entry.ext === ".pdf"
                                ? "PDF"
                                : entry.ext.startsWith(".ppt")
                                  ? "PPT"
                                  : "Word"
                              : kind === "spreadsheet"
                                ? "表格"
                                : entry.ext || "文件"}
                    </span>
                    <span className="space-row-size">{formatBytes(entry.size)}</span>
                  </button>

                  <div className="space-row-actions">
                    {!entry.isDirectory && (
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="打开预览"
                        onClick={() => void openEntry(entry)}
                      >
                        <Eye size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="重命名"
                      onClick={() => {
                        setRenameTarget(entry);
                        setRenameValue(entry.name);
                      }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="在访达中显示"
                      onClick={() => void window.veloom.files.revealInFinder(entry.path, project.path)}
                    >
                      <ExternalLink size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="移至废纸篓"
                      onClick={() => void handleDelete(entry)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Create Markdown / MindMap / Folder dialog */}
      <Dialog.Root open={createModal !== null} onOpenChange={(o) => !o && setCreateModal(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">
              {createModal === "markdown"
                ? "新建 Markdown 文档"
                : createModal === "mindmap"
                  ? "新建思维导图"
                  : "新建文件夹"}
            </Dialog.Title>
            <Dialog.Description className="vl-dialog-desc">
              保存位置：{currentDir || project.path}
            </Dialog.Description>
            <input
              className="text-input"
              autoFocus
              placeholder={
                createModal === "markdown"
                  ? "输入文档名称，如：项目方案"
                  : createModal === "mindmap"
                    ? "输入脑图名称，如：周报流程"
                    : "输入文件夹名称"
              }
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && createName.trim()) void handleCreateSubmit();
              }}
            />
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setCreateModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!createName.trim()}
                onClick={() => void handleCreateSubmit()}
              >
                创建
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename dialog */}
      <Dialog.Root open={renameTarget !== null} onOpenChange={(o) => !o && setRenameTarget(null)}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content className="vl-dialog-content">
            <Dialog.Title className="vl-dialog-title">重命名</Dialog.Title>
            <input
              className="text-input"
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && renameValue.trim()) void handleRenameSubmit();
              }}
            />
            <div className="vl-dialog-footer">
              <button type="button" className="btn-ghost" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!renameValue.trim()}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
