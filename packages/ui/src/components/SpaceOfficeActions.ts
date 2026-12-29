import type { BatchOfficeActionKind, FileEntry, ProjectRecord } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { buildBatchOfficePrompt } from "@veloom/shared/OfficeBatchPrompts.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { useCallback } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";

function stemOf(name: string): string {
  return name.replace(/\.[^.]+$/, "") || translate("cc.common.document");
}

export async function convertMarkdownFileToOffice(
  project: ProjectRecord,
  entry: FileEntry,
  format: "docx" | "pptx"
): Promise<{ path: string; relativePath: string }> {
  const filesApi = getVeloomClient().files;
  const { content } = await filesApi.readText(entry.path, project.path);
  const title = stemOf(entry.name);
  const targetRel = `${SPACE_INBOX_DIR_NAME}/${title}.${format}`;
  const res = await filesApi.generateOffice({
    projectRoot: project.path,
    format,
    relativePath: targetRel,
    title,
    markdown: content,
  });
  if (!res.ok || !res.path || !res.relativePath) {
    throw new Error(res.error || translate("cc.office.generateFailed", { format: format.toUpperCase() }));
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
  const { t } = useT();
  const { project, selectedFileEntries, refreshFiles, setStatusMessage, clearSelection, onOpenFullChat } =
    params;

  const handleBatchOfficeAction = useCallback(
    (action: BatchOfficeActionKind) => {
      if (!launchBatchOfficeAnalysis({ selectedEntries: selectedFileEntries, action, onOpenFullChat })) {
        setStatusMessage(t("cc.office.selectDocsFirst"));
        return;
      }
      clearSelection();
    },
    [selectedFileEntries, onOpenFullChat, setStatusMessage, clearSelection, t]
  );

  const handleConvertEntryToOffice = useCallback(
    async (entry: FileEntry, format: "docx" | "pptx") => {
      if (!project) return;
      setStatusMessage(t("cc.office.generating", { format: format.toUpperCase() }));
      try {
        const res = await convertMarkdownFileToOffice(project, entry, format);
        await refreshFiles();
        setStatusMessage(t("cc.office.generated", { path: res.relativePath }));
      } catch (err) {
        setStatusMessage(
          t("cc.office.generateError", { error: err instanceof Error ? err.message : String(err) })
        );
      }
    },
    [project, refreshFiles, setStatusMessage, t]
  );

  return {
    handleBatchOfficeAction,
    handleConvertEntryToOffice,
  };
}
