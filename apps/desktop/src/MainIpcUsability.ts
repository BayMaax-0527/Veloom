import { realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { dialog, shell } from "electron";
import { z } from "zod";
import { createUniqueProjectFile } from "../../../packages/shared/src/ProjectFiles.js";
import { GLOBAL_LOOM_ID, type QuickInboxSubmitInput } from "../../../packages/shared/src/Types.js";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import { registerBackupIpc } from "./BackupIpc.js";
import { generateChatWord } from "./ChatWordExport.js";
import type { MainRuntime } from "./MainRuntime.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  buildQuickInboxWindowContext,
  hideQuickCaptureWindow,
  resizeQuickCaptureWindow,
  showQuickCaptureWindow,
} from "./QuickCaptureWindow.js";
import {
  listQuickInboxDays,
  promoteQuickInboxDayToProject,
  readQuickInboxDay,
  resolveQuickInboxDir,
  saveQuickInboxCapture,
} from "./QuickInbox.js";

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
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const handleQuickCapture = createScopedIpcRegistrar(rt, "main-or-quick-capture");

  handle(
    "veloom:sessions:forkFromMessage",
    (_e, sessionId: string, messageId: string) => {
      const forked = rt.db.forkSessionFromMessage(sessionId, messageId);
      appendRuntimeDiagnostic("info", "chat", `Forked session ${sessionId} -> ${forked.id}`);
      return forked;
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1)]) }
  );

  handle(
    "veloom:sessions:exportDocx",
    async (_e, params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) => {
      const sess = rt.db.getSession(params.sessionId);
      if (!sess) return { ok: false, error: "会话不存在" };
      const project = rt.db.getProject(sess.projectId);
      const messages = rt.db.listMessages(params.sessionId);

      const selected = params.messageId ? messages.filter((m) => m.id === params.messageId) : messages;
      if (params.messageId && !selected.length) return { ok: false, error: "未找到目标消息" };
      const heading =
        params.messageId &&
        selected[0].content
          .split(/\r?\n/)
          .map((line) => line.replace(/^#+\s*/, "").trim())
          .find(Boolean);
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

  // -------------------------------------------------------------------------
  // Independent Floating Quick Inbox (originals only)
  // -------------------------------------------------------------------------
  handle("veloom:quickInbox:openWindow", (_e, projectId?: string | null) => {
    showQuickCaptureWindow(rt, projectId);
    return { ok: true };
  });

  handleQuickCapture("veloom:quickInbox:hideWindow", () => {
    hideQuickCaptureWindow(rt);
    return { ok: true };
  });

  handleQuickCapture(
    "veloom:quickInbox:resizeWindow",
    (_e, height: number) => {
      if (Number.isFinite(height)) resizeQuickCaptureWindow(rt, height);
      return { ok: true };
    },
    { argsSchema: z.tuple([z.number()]) }
  );

  handleQuickCapture("veloom:quickInbox:getContext", (_e, projectId?: string | null) =>
    buildQuickInboxWindowContext(rt, projectId)
  );

  handle(
    "veloom:quickInbox:setActiveProject",
    (_e, projectId: string | null) => {
      rt.activeProjectId = projectId || null;
      return { ok: true };
    },
    { argsSchema: z.tuple([z.string().nullable()]) }
  );

  handleQuickCapture("veloom:quickInbox:pickFiles", async () => {
    rt.quickCaptureKeepOpen = true;
    try {
      const parent =
        rt.quickCaptureWindow && !rt.quickCaptureWindow.isDestroyed() ? rt.quickCaptureWindow : undefined;
      const picked = parent
        ? await dialog.showOpenDialog(parent, {
            title: "选择要收集的本地文件",
            properties: ["openFile", "multiSelections"],
          })
        : await dialog.showOpenDialog({
            title: "选择要收集的本地文件",
            properties: ["openFile", "multiSelections"],
          });
      if (picked.canceled || picked.filePaths.length === 0) return [];
      return picked.filePaths;
    } finally {
      rt.quickCaptureKeepOpen = false;
      if (
        rt.quickCaptureWindow &&
        !rt.quickCaptureWindow.isDestroyed() &&
        rt.quickCaptureWindow.isVisible()
      ) {
        rt.quickCaptureWindow.focus();
      }
    }
  });

  handleQuickCapture("veloom:quickInbox:submit", async (_e, input: QuickInboxSubmitInput) => {
    const workspace =
      (input.projectId ? rt.db.getProject(input.projectId) : null) ??
      (rt.activeProjectId ? rt.db.getProject(rt.activeProjectId) : null) ??
      rt.db.listProjects()[0] ??
      null;
    try {
      const { result } = await saveQuickInboxCapture({
        dataDir: rt.dataDir,
        projectId: GLOBAL_LOOM_ID,
        projectRoot: workspace?.path ?? null,
        workspaceId: workspace?.id ?? null,
        input,
        ownerPrincipal: null,
      });
      if (result.ok) rt.loomCore.captureSaved(input.domainScope ?? "work", result.entryId);
      return result;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle("veloom:quickInbox:listDays", (_e, _projectId?: string) => {
    return listQuickInboxDays(rt.dataDir, GLOBAL_LOOM_ID);
  });

  handle(
    "veloom:quickInbox:readDay",
    (_e, _projectId: string, date: string) => {
      return readQuickInboxDay(rt.dataDir, GLOBAL_LOOM_ID, date);
    },
    { argsSchema: z.tuple([z.string(), z.string().min(1)]) }
  );

  handle(
    "veloom:quickInbox:revealLocalPath",
    async (_e, _projectId: string, targetPath: string, date?: string) => {
      if (!targetPath?.trim()) return { ok: false };
      try {
        const realTarget = await realpath(targetPath);
        const inboxDir = await realpath(resolveQuickInboxDir(rt.dataDir, GLOBAL_LOOM_ID)).catch(() =>
          resolveQuickInboxDir(rt.dataDir, GLOBAL_LOOM_ID)
        );
        const rel = relative(inboxDir, realTarget);
        const insideInbox = rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
        let allowed = insideInbox;
        if (!allowed && date) {
          const day = await readQuickInboxDay(rt.dataDir, GLOBAL_LOOM_ID, date);
          allowed = Boolean(day?.externalPaths.some((p) => p === targetPath || p === realTarget));
        }
        if (!allowed) return { ok: false };
        shell.showItemInFolder(realTarget);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }
  );

  handle("veloom:quickInbox:promoteDayToProject", async (_e, projectId: string, date: string) => {
    const project =
      (projectId && projectId !== GLOBAL_LOOM_ID ? rt.db.getProject(projectId) : null) ??
      (rt.activeProjectId ? rt.db.getProject(rt.activeProjectId) : null) ??
      rt.db.listProjects()[0] ??
      null;
    if (!project) return { ok: false, error: "请先打开一个本地工作区文件夹再转存" };
    try {
      const saved = await promoteQuickInboxDayToProject({
        dataDir: rt.dataDir,
        projectId: GLOBAL_LOOM_ID,
        projectRoot: project.path,
        date,
      });
      return { ok: true, ...saved };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  registerBackupIpc(rt);
}
