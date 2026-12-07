import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { app, dialog, ipcMain } from "electron";
import { generateDocxBuffer } from "../../../packages/shared/src/OfficeDeliverables.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import {
  appendRuntimeDiagnostic,
  buildSanitizedDiagnosticsMarkdown,
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "./BackupDiagnostics.js";
import { saveImageAssetToProject } from "./DocumentPromptCompiler.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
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

      let title = sess.title || "对话记录";
      let markdown = "";

      if (params.messageId) {
        const msg = messages.find((m) => m.id === params.messageId);
        if (!msg) return { ok: false, error: "未找到目标消息" };
        const heading = msg.content
          .split(/\r?\n/)
          .map((l) => l.replace(/^#+\s*/, "").trim())
          .find(Boolean);
        title = heading || title;
        markdown = msg.content.trim();
      } else {
        const lines: string[] = [];
        for (const msg of messages) {
          const roleName = msg.role === "user" ? "用户" : msg.role === "assistant" ? "AI 助手" : "上下文摘要";
          const ts = new Date(msg.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
          lines.push(`## ${roleName}（${ts}）`, "", msg.content.trim() || "（无文本内容）", "");
        }
        markdown = lines.join("\n");
      }

      const buf = await generateDocxBuffer({
        title,
        subtitle: `导出自 Veloom · ${project?.name ?? "本地工作区"}`,
        includeCover: true,
        markdown,
      });
      const defaultName = `${safeDocTitle(title)}.docx`;

      if (params.saveToSpace && project) {
        try {
          const archiveDir = await assertInsideProject(rt, join(project.path, "对话归档"), project.path, true);
          await mkdir(archiveDir, { recursive: true });
          const targetPath = join(archiveDir, defaultName);
          await writeFile(targetPath, buf);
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
      const safeRoot = await resolveProjectPath(params.projectRoot, params.projectRoot);
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const slug = safeDocTitle(params.title || params.text?.split(/\r?\n/)[0] || "速记", "速记").slice(0, 28);
      const relPath = `_inbox/capture-${stamp}-${slug}.md`;
      const absPath = await resolveProjectPath(safeRoot, relPath, true);
      await mkdir(join(safeRoot, "_inbox"), { recursive: true });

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
      await writeFile(absPath, lines.join("\n"), "utf8");
      if (params.projectId) notifyLoom2Updated(rt, params.projectId, "quick_capture");
      return { ok: true, path: absPath, relativePath: relative(safeRoot, absPath) };
    }
  );

  ipcMain.handle("veloom:settings:exportBackup", async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await dialog.showSaveDialog({
      title: "导出脱敏配置与脉络备份 (.zip)",
      defaultPath: `veloom-backup-${stamp}.zip`,
      filters: [{ name: "Veloom 脱敏备份包", extensions: ["zip"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    const { buffer, fileCount } = await exportSanitizedBackupBuffer({ dataDir: rt.dataDir });
    await writeFile(picked.filePath, buffer);
    appendRuntimeDiagnostic("info", "backup", `Exported sanitized backup (${fileCount} files)`);
    return { ok: true, savedPath: picked.filePath, fileCount };
  });

  ipcMain.handle("veloom:settings:restoreBackup", async () => {
    const picked = await dialog.showOpenDialog({
      title: "选择 Veloom 脱敏备份包 (.zip)",
      properties: ["openFile"],
      filters: [{ name: "Veloom 备份包", extensions: ["zip"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
    const buf = await readFile(picked.filePaths[0]);
    const res = await restoreSanitizedBackupBuffer({ zipBuffer: buf, dataDir: rt.dataDir });
    if (res.ok) {
      rt.cachedPreferences = await rt.configStore.getAppPreferences();
      appendRuntimeDiagnostic("info", "backup", `Restored backup (${res.restoredFiles} files)`);
    }
    return res;
  });

  ipcMain.handle("veloom:settings:exportDiagnostics", async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await dialog.showSaveDialog({
      title: "导出脱敏诊断报告",
      defaultPath: `veloom-diagnostics-${stamp}.md`,
      filters: [{ name: "Markdown 报告", extensions: ["md"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };

    const [acpProviders, apiProfiles, mcpServers, mailAccounts] = await Promise.all([
      detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true, includeAuthStatus: false }).catch(() => []),
      rt.configStore.listApiProfiles().catch(() => []),
      rt.configStore.listMcpServers().catch(() => []),
      rt.configStore.listMailAccounts().catch(() => []),
    ]);

    const report = buildSanitizedDiagnosticsMarkdown({
      appVersion: app.getVersion(),
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      keychainEncrypted: rt.configStore.isKeychainEncryptionActive(),
      providersSummary: [
        ...acpProviders.map((p) => ({ id: p.id, ready: p.ready, detail: p.authDetail || p.authStatus || undefined })),
        ...apiProfiles.map((p) => ({ id: `api:${p.id}`, ready: p.enabled && Boolean(p.defaultModel), detail: p.protocol })),
      ],
      mcpSummary: mcpServers.map((m) => ({
        name: m.name,
        enabled: m.enabled,
        transport: m.transport,
        hasAuth: Boolean(m.hasAuthToken || m.hasOAuthToken),
      })),
      mailSummary: mailAccounts.map((m) => ({
        name: m.name,
        enabled: m.enabled,
        hasPassword: m.hasPassword,
        lastError: m.lastError,
      })),
      projectCount: rt.db.listProjects().length,
    });
    await writeFile(picked.filePath, report, "utf8");
    return { ok: true, savedPath: picked.filePath };
  });
}
