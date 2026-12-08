import { useCallback } from "react";
import { buildBatchOfficePrompt } from "../../../shared/src/OfficeBatchPrompts.js";
import type {
  BatchOfficeActionKind,
  FileEntry,
  ProjectRecord,
} from "../../../shared/src/Types.js";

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

export function launchBatchOfficeAnalysis(params: {
  selectedEntries: FileEntry[];
  action: BatchOfficeActionKind;
  onOpenFullChat?: (promptText: string, filePath?: string, extraFilePaths?: string[]) => void;
}): boolean {
  const files = params.selectedEntries.filter((entry) => !entry.isDirectory);
  if (files.length === 0 || !params.onOpenFullChat) return false;
  const prompt = buildBatchOfficePrompt({
    action: params.action,
    fileRelativePaths: files.map((file) => file.relativePath),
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
  selectedFileEntries: FileEntry[];
  refreshFiles: () => Promise<unknown>;
  setStatusMessage: (msg: string | null) => void;
  clearSelection: () => void;
  onOpenFullChat?: (promptText: string, filePath?: string, extraFilePaths?: string[]) => void;
}) {
  const {
    project,
    selectedFileEntries,
    refreshFiles,
    setStatusMessage,
    clearSelection,
    onOpenFullChat,
  } = params;

  const handleBatchOfficeAction = useCallback(
    (action: BatchOfficeActionKind) => {
      if (!launchBatchOfficeAnalysis({ selectedEntries: selectedFileEntries, action, onOpenFullChat })) {
        setStatusMessage("请先勾选要分析的文档");
        return;
      }
      clearSelection();
    },
    [selectedFileEntries, onOpenFullChat, setStatusMessage, clearSelection]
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

  return {
    handleBatchOfficeAction,
    handleConvertEntryToOffice,
  };
}
