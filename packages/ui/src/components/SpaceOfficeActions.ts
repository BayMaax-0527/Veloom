import { useCallback } from "react";
import { buildBatchOfficePrompt } from "../../../shared/src/OfficeTemplates.js";
import type {
  BatchOfficeActionKind,
  FileEntry,
  OfficeTemplateItem,
  ProjectRecord,
} from "../../../shared/src/Types.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";

function stemOf(name: string): string {
  return name.replace(/\.[^.]+$/, "") || "文档";
}

function parentDirOf(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : "";
}

export async function convertMarkdownFileToOffice(
  project: ProjectRecord,
  entry: FileEntry,
  format: "docx" | "pptx"
): Promise<{ path: string; relativePath: string }> {
  const { content } = await window.veloom.files.readText(entry.path, project.path);
  const title = stemOf(entry.name);
  const dir = parentDirOf(entry.relativePath);
  const targetRel = dir ? `${dir}/${title}.${format}` : `${title}.${format}`;
  const res = await window.veloom.files.generateOffice({
    projectRoot: project.path,
    format,
    relativePath: targetRel,
    title,
    markdown: content,
  });
  if (!res.ok || !res.path || !res.relativePath) {
    throw new Error(res.error || `生成 ${format.toUpperCase()} 失败`);
  }
  return { path: res.path, relativePath: res.relativePath };
}

export async function saveMarkdownFileAsOfficeTemplate(
  project: ProjectRecord,
  entry: FileEntry
): Promise<OfficeTemplateItem> {
  const { content } = await window.veloom.files.readText(entry.path, project.path);
  return window.veloom.files.saveOfficeTemplate({
    projectRoot: project.path,
    name: stemOf(entry.name),
    content,
    description: `由 ${entry.relativePath} 保存的办公模板`,
  });
}

export function launchBatchOfficeAnalysis(params: {
  selectedEntries: FileEntry[];
  action: BatchOfficeActionKind;
  template?: OfficeTemplateItem | null;
  onOpenFullChat?: (promptText: string, filePath?: string, extraFilePaths?: string[]) => void;
}): boolean {
  const files = params.selectedEntries.filter((entry) => !entry.isDirectory);
  if (files.length === 0 || !params.onOpenFullChat) return false;
  const prompt = buildBatchOfficePrompt({
    action: params.action,
    fileRelativePaths: files.map((file) => file.relativePath),
    template: params.template ?? undefined,
  });
  const [primary, ...rest] = files;
  params.onOpenFullChat(
    prompt,
    primary.path,
    rest.map((file) => file.path)
  );
  return true;
}

export function useSpaceOfficeHandlers(params: {
  project: ProjectRecord | null;
  currentDir: string | null;
  selectedFileEntries: FileEntry[];
  refreshFiles: () => Promise<unknown>;
  openEntry: (entry: FileEntry, mode?: MarkdownEditorMode) => Promise<unknown>;
  setStatusMessage: (msg: string | null) => void;
  clearSelection: () => void;
  onOpenFullChat?: (promptText: string, filePath?: string, extraFilePaths?: string[]) => void;
}) {
  const {
    project,
    currentDir,
    selectedFileEntries,
    refreshFiles,
    openEntry,
    setStatusMessage,
    clearSelection,
    onOpenFullChat,
  } = params;

  const handleBatchOfficeAction = useCallback(
    (action: Exclude<BatchOfficeActionKind, "draft_from_template">) => {
      if (!launchBatchOfficeAnalysis({ selectedEntries: selectedFileEntries, action, onOpenFullChat })) {
        setStatusMessage("请先勾选要分析的文档");
        return;
      }
      clearSelection();
    },
    [selectedFileEntries, onOpenFullChat, setStatusMessage, clearSelection]
  );

  const handleDraftWithTemplate = useCallback(
    (template: OfficeTemplateItem) => {
      launchBatchOfficeAnalysis({
        selectedEntries: selectedFileEntries,
        action: "draft_from_template",
        template,
        onOpenFullChat,
      });
      clearSelection();
    },
    [selectedFileEntries, onOpenFullChat, clearSelection]
  );

  const handleConvertEntryToOffice = useCallback(
    async (entry: FileEntry, format: "docx" | "pptx") => {
      if (!project) return;
      setStatusMessage(`正在生成 ${format.toUpperCase()} 文档…`);
      try {
        const res = await convertMarkdownFileToOffice(project, entry, format);
        await refreshFiles();
        setStatusMessage(`已生成 ${res.relativePath}`);
      } catch (err) {
        setStatusMessage(`生成失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [project, refreshFiles, setStatusMessage]
  );

  const handleSaveEntryAsTemplate = useCallback(
    async (entry: FileEntry) => {
      if (!project) return;
      try {
        const saved = await saveMarkdownFileAsOfficeTemplate(project, entry);
        setStatusMessage(`已存为空间办公模板「${saved.name}」`);
      } catch (err) {
        setStatusMessage(`保存模板失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [project, setStatusMessage]
  );

  const handleCreateFromTemplate = useCallback(
    async (template: OfficeTemplateItem, fileName: string) => {
      if (!project) return;
      const created = await window.veloom.files.createFromTemplate({
        projectRoot: project.path,
        templateId: template.id,
        targetDir: currentDir,
        fileName: fileName || undefined,
      });
      if (!created.ok || !created.path || !created.relativePath) {
        throw new Error(created.error || "从模板创建文档失败");
      }
      await refreshFiles();
      const entry: FileEntry = {
        name: created.relativePath.split("/").pop() || created.relativePath,
        path: created.path,
        relativePath: created.relativePath,
        isDirectory: false,
        size: 0,
        ext: ".md",
        mtimeMs: Date.now(),
      };
      void openEntry(entry, "edit");
    },
    [project, currentDir, refreshFiles, openEntry]
  );

  return {
    handleBatchOfficeAction,
    handleDraftWithTemplate,
    handleConvertEntryToOffice,
    handleSaveEntryAsTemplate,
    handleCreateFromTemplate,
  };
}
