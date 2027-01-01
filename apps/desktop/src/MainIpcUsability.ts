import { isSelectedFileForSender, selectFiles } from "./LoomiFiles.js";
import { realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { dialog, shell } from "electron";
import { t } from "@veloom/shared/I18nRuntime.js";
import { isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { safeRelativeInsideRoot, sanitizeWindowsSafeFilename } from "@veloom/shared/WinFsHelpers.js";
import { z } from "zod";
import { createUniqueProjectFile } from "@veloom/shared/ProjectFiles.js";
import { GLOBAL_LOOM_ID, type QuickInboxSubmitInput } from "@veloom/shared";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import type { QuickInboxPromotion } from "@veloom/shared/QuickInboxTypes.js";
import { inboxEntries, inboxRevision, type InboxTarget } from "./QuickInboxPromotion.js";
import { registerBackupIpc } from "./BackupIpc.js";
import { generateChatWord } from "./ChatWordExport.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { enrichQuickInboxInputWithMediaTranscripts } from "./MediaTranscriptIngest.js";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { createScopedIpcRegistrar, resolveIpcSenderWindowId } from "./SecureIpc.js";
import { withLoomiPopupModalGuard } from "./SurfaceGovernance.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";
import {
  listQuickInboxDays,
  promoteQuickInboxDayToProject,
  readQuickInboxDay,
  resolveQuickInboxDir,
  saveQuickInboxCapture,
} from "./QuickInbox.js";

function safeDocTitle(raw: string, fallback = "对话记录"): string {
  return sanitizeWindowsSafeFilename(raw, { fallback, maxLength: 48 });
}

export function registerUsabilityIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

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
          const targetPath = await createUniqueProjectFile(
            project.path,
            join(SPACE_INBOX_DIR_NAME, defaultName),
            buf
          );
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(project.path, targetPath).replaceAll("\\", "/"),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      const res = await dialog.showSaveDialog({
        title: t("rt.dialog.exportWordTitle"),
        defaultPath: project ? join(project.path, defaultName) : defaultName,
        filters: [{ name: t("rt.dialog.wordFilterName"), extensions: ["docx"] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      await writeFile(res.filePath, buf);
      return { ok: true, savedPath: res.filePath };
    }
  );

  // -------------------------------------------------------------------------
  // Independent Floating Quick Inbox (originals only)
  // -------------------------------------------------------------------------
  handle(
    "veloom:quickInbox:setActiveProject",
    (_e, projectId: string | null) => {
      const nextProjectId = projectId || null;
      if (rt.activeProjectId !== nextProjectId) {
        rt.activeProjectId = nextProjectId;
        rt.clearLoomiExternalSelection?.();
      }
      return { ok: true };
    },
    { argsSchema: z.tuple([z.string().nullable()]) }
  );

  const handleShared = createScopedIpcRegistrar(rt, "main-or-loomi");
  const handleAllWindows = createScopedIpcRegistrar(rt, "all-windows");
  handleShared("veloom:quickInbox:pickFiles", async (event) => {
    const popup = rt.loomiPopup?.webContents === event.sender;
    const parent = popup ? rt.loomiPopup : rt.mainWindow;
    if (!parent || parent.isDestroyed()) return [];
    const picked = await withLoomiPopupModalGuard(rt, event.sender, () =>
      dialog.showOpenDialog(parent, {
        title: t("rt.dialog.pickFilesTitle"),
        properties: ["openFile", "multiSelections"],
      })
    );
    if (picked.canceled) return [];
    selectFiles(event.sender, picked.filePaths);
    return picked.filePaths;
  });
  handleAllWindows("veloom:quickInbox:submit", async (event, input: QuickInboxSubmitInput) => {
    if (
      rt.loomiPopup?.webContents === event.sender &&
      input.projectId &&
      input.projectId !== rt.activeProjectId
    )
      return { ok: false, error: "当前项目已变化，请重新打开小窗核对。" };
    const senderWindowId = resolveIpcSenderWindowId(rt, event);
    if (senderWindowId && isDetachedWorkbenchWindowId(senderWindowId) && input.projectId) {
      const boundProjectId = rt.workbenchHub?.getState(senderWindowId).group.projectId ?? null;
      if (!boundProjectId || input.projectId !== boundProjectId) {
        return { ok: false, error: "独立工作台窗口无权跨项目写入脉络收集箱。" };
      }
    }
    const workspace = input.projectId ? rt.db.getProject(input.projectId) : null;
    if (input.files?.some((file) => file.copyToProject) && !workspace) {
      return { ok: false, error: "目标项目不可用，请重新选择或保留文件原位。" };
    }
    try {
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      const projects = rt.db.listProjects();
      const allowedDataSubdirs = projects.map((p) => p.path);
      const resolvedProjects = await Promise.all(
        projects.map(async (p) => ({
          id: p.id,
          realRoot: await realpath(p.path).catch(() => resolve(p.path)),
        }))
      );
      const isCloudAsrActive =
        isPrivacyModeEnabled(rt.cachedPreferences) && rt.cachedPreferences.speech?.engine === "cloud_api";
      const localOnlyProjectCache = new Map<string, Promise<boolean>>();
      const isProjectLocalOnly = (projectId: string) => {
        let p = localOnlyProjectCache.get(projectId);
        if (!p) {
          p = hasLocalOnlyTurnMaterial(rt, projectId, []);
          localOnlyProjectCache.set(projectId, p);
        }
        return p;
      };
      const isFileAuthorized = async (realPath: string, rawPath: string) => {
        if (await isSelectedFileForSender(event.sender, rawPath)) return true;
        return resolvedProjects.some((p) => safeRelativeInsideRoot(p.realRoot, realPath) !== null);
      };
      // Enforce file authorization on ALL submitted files (not only audio transcripts) so an unpicked
      // host file cannot be copied or snapshotted by renderer IPC.
      if (input.files?.length) {
        for (const fileItem of input.files) {
          const rawPath = fileItem.path?.trim();
          if (!rawPath) continue;
          const realPath = await realpath(rawPath).catch(() => resolve(rawPath));
          if (!(await isFileAuthorized(realPath, rawPath))) {
            return { ok: false, error: "所选文件未通过文件选择或拖放授权，已拒绝访问" };
          }
        }
      }
      const enrichedInput = await enrichQuickInboxInputWithMediaTranscripts({
        input,
        dataDir: rt.dataDir,
        allowedDataSubdirs,
        protectedFilePatterns: policy?.protectedFilePatterns,
        isFileAuthorized,
        isCloudTranscriptionBlocked: async (realPath) => {
          if (!isCloudAsrActive) return false;
          if (workspace && (await isProjectLocalOnly(workspace.id))) return true;
          for (const p of resolvedProjects) {
            if (safeRelativeInsideRoot(p.realRoot, realPath) !== null) {
              if (await isProjectLocalOnly(p.id)) return true;
            }
          }
          return false;
        },
        transcribeAudioFile: (filePath) => rt.speechService.transcribeAudioFile(filePath),
      });
      const { result } = await saveQuickInboxCapture({
        dataDir: rt.dataDir,
        projectId: GLOBAL_LOOM_ID,
        projectRoot: workspace?.path ?? null,
        workspaceId: workspace?.id ?? null,
        allowedDataSubdirs,
        protectedFilePatterns: policy?.protectedFilePatterns,
        input: enrichedInput,
        ownerPrincipal: null,
      });
      if (result.ok) {
        if (workspace?.path && Array.isArray(result.recordedFiles)) {
          for (const rec of result.recordedFiles) {
            if (rec.projectRelativePath) {
              markAppWritten(rt, join(workspace.path, rec.projectRelativePath));
            }
          }
        }
        rt.loomCore.captureSaved(input.domainScope ?? "work", result.entryId);
      }
      return result;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handle("veloom:quickInbox:listDays", (_e, _projectId?: string) => {
    return listQuickInboxDays(rt.dataDir, GLOBAL_LOOM_ID);
  });

  async function inboxTarget(id: string): Promise<InboxTarget | undefined> {
    if (id === GLOBAL_LOOM_ID || id !== rt.activeProjectId) return;
    const state = await rt.loomCore.overview().catch(() => null);
    const project = rt.db.getProject(id);
    if (!state?.options.selection || !project || id !== rt.activeProjectId) return;
    const personal = state.options.selection.personalProjectIds?.includes(id);
    return { id, name: project.name, path: project.path, domain: personal ? "personal" : "work" };
  }
  handle(
    "veloom:quickInbox:readDay",
    async (_e, projectId: string, date: string) => {
      const detail = await readQuickInboxDay(rt.dataDir, GLOBAL_LOOM_ID, date);
      if (!detail) return null;
      const target = await inboxTarget(projectId);
      try {
        detail.preview = {
          entries: inboxEntries(detail),
          target: target && { ...target, revision: inboxRevision(detail.markdown, target) },
        };
      } catch {
        // A damaged day can still be opened locally. Never guess its domain.
      }
      return detail;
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

  handle(
    "veloom:quickInbox:promoteDayToProject",
    async (_e, projectId: string, date: string, selection: QuickInboxPromotion) => {
      try {
        const target = await inboxTarget(projectId);
        if (!target) return { ok: false, error: "请先打开目标项目，再重新查看这一天的记录" };
        const saved = await promoteQuickInboxDayToProject({
          dataDir: rt.dataDir,
          projectId: GLOBAL_LOOM_ID,
          projectRoot: target.path,
          date,
          selection: { ...selection, target },
        });
        markAppWritten(rt, saved.path);
        return { ok: true, ...saved };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  registerBackupIpc(rt);
}
