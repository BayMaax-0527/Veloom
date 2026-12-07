import { writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { dialog, ipcMain } from "electron";
import { generateChatWord } from "./ChatWordExport.js";
import { createUniqueProjectFile, resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { registerBackupIpc } from "./BackupIpc.js";
import { saveImageAssetToProject } from "./DocumentPromptCompiler.js";
import { assertInsideProject, type MainRuntime, notifyLoom2Updated } from "./MainRuntime.js";

function safeDocTitle(raw: string, fallback = "对话记录"): string {
  return (
    raw
      .replace(/[\\/:*?"<>|\r\n]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48) || fallback
  );
}

export function registerUsabilityIpc(rt: MainRuntime): void {
  ipcMain.handle("veloom:sessions:forkFromMessage", (_e, sessionId: string, messageId: string) => {
    const forked = rt.db.forkSessionFromMessage(sessionId, messageId);
    appendRuntimeDiagnostic("info", "chat", `Forked session ${sessionId} -> ${forked.id}`);
    return forked;
  });

  ipcMain.handle(
    "veloom:sessions:exportDocx",
    async (_e, params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => {
      const sess = rt.db.getSession(params.sessionId);
      if (!sess) return { ok: false, error: "会话不存在" };
      const project = rt.db.getProject(sess.projectId);
      const messages = rt.db.listMessages(params.sessionId);

      const selected = params.messageId ? messages.filter((m) => m.id === params.messageId) : messages;
      if (params.messageId && !selected.length) return { ok: false, error: "未找到目标消息" };
      const heading = params.messageId && selected[0].content.split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
      const title = heading || sess.title || "对话记录";
      const buf = await generateChatWord(rt, project, selected, title, !params.messageId);
      const defaultName = `${safeDocTitle(title)}.docx`;

      if (params.saveToSpace && project) {
        try {
          const targetPath = await createUniqueProjectFile(project.path, join("对话归档", defaultName), buf);
          return { ok: true, savedPath: targetPath, relativePath: relative(project.path, targetPath) };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      const res = await dialog.showSaveDialog({
        title: "导出对话为 Word (.docx)",
        defaultPath: project ? join(project.path, defaultName) : defaultName,
        filters: [{ name: "Word 文档", extensions: ["docx"] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      await writeFile(res.filePath, buf);
      return { ok: true, savedPath: res.filePath };
    }
  );

  ipcMain.handle(
    "veloom:files:quickCaptureSave",
    async (
      _e,
      params: {
        projectRoot: string;
        projectId?: string;
        title?: string;
        text?: string;
        url?: string;
        image?: { fileName: string; mimeType: string; dataBase64: string } | null;
      }
    ) => {
      const project = params.projectId
        ? rt.db.getProject(params.projectId)
        : rt.db.listProjects().find((item) => resolve(item.path) === resolve(params.projectRoot));
      if (!project || resolve(project.path) !== resolve(params.projectRoot)) {
        throw new Error("速记目标与已登记的项目目录不符");
      }
      const safeRoot = await resolveProjectPath(project.path, project.path);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const slug = safeDocTitle(params.title || params.text?.split(/\r?\n/)[0] || "速记", "速记").slice(0, 28);
      const relPath = `_inbox/capture-${stamp}-${slug}.md`;
      const absPath = await resolveProjectPath(safeRoot, relPath, true);

      let imageMarkdown = "";
      if (params.image?.dataBase64) {
        const savedImg = await saveImageAssetToProject({
          projectRoot: safeRoot,
          fileName: params.image.fileName || `capture-${stamp}.png`,
          mimeType: params.image.mimeType || "image/png",
          dataBase64: params.image.dataBase64,
          documentPath: absPath,
          assertInsideProject: (target, root, allowMissing) => assertInsideProject(rt, target, root, allowMissing),
        });
        imageMarkdown = `\n![速记截图](${savedImg.markdownPath})\n`;
      }

      const lines = [
        `# ${params.title?.trim() || `速记 ${stamp}`}`,
        "",
        `- 记录时间：${now.toLocaleString("zh-CN", { hour12: false })}`,
        ...(params.url?.trim() ? [`- 来源链接：${params.url.trim()}`] : []),
        "",
        ...(params.text?.trim() ? [params.text.trim(), ""] : []),
        ...(imageMarkdown ? [imageMarkdown] : []),
      ];
      const savedPath = await createUniqueProjectFile(safeRoot, relPath, lines.join("\n"));
      notifyLoom2Updated(rt, project.id, "quick_capture");
      return { ok: true, path: savedPath, relativePath: relative(safeRoot, savedPath) };
    }
  );

  registerBackupIpc(rt);
}
