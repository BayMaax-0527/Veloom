import { constants } from "node:fs";
import { copyFile, cp, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createTextFile, isExistingFile, renameProjectItem } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import { BrowserWindow, dialog, type IpcMainInvokeEvent, shell } from "electron";
import { z } from "zod";
import { sanitizeExternalHttpUrl } from "./CrashGuardPolicy.js";
import { type SuspendedWatchersHandle, suspendWatchersUnderPath } from "./FileWatcherPool.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten, reconcileWindowWatcherPaths, sendEvent } from "./MainRuntimeWorkspace.js";
import { moveProjectItems } from "./ProjectMoves.js";
import {
  assertDetachedWindowProjectRoot,
  type createScopedIpcRegistrar,
  resolveIpcSenderWindowId,
} from "./SecureIpc.js";
import { withLoomiPopupModalGuard } from "./SurfaceGovernance.js";

export function registerWorkspaceFileMutationIpc(
  rt: MainRuntime,
  handleWb: ReturnType<typeof createScopedIpcRegistrar>,
  helpers: {
    checkedRegisteredRoot: (projectRoot: string) => string;
    assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
    handleAll?: ReturnType<typeof createScopedIpcRegistrar>;
  }
): void {
  const { checkedRegisteredRoot, assertInside } = helpers;
  const twoPathsArgs = z.tuple([z.string().min(1), z.string().min(1)]);

  handleWb(
    "veloom:files:createText",
    async (_e, filePath: string, projectRoot: string, content: string) => {
      const safeFile = await assertInside(filePath, projectRoot, true);
      try {
        await createTextFile(safeFile, content);
      } catch (error) {
        if (isExistingFile(error)) throw new Error("目标名称已存在");
        throw error;
      }
      markAppWritten(rt, safeFile);
      return { ok: true };
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string()]) }
  );

  handleWb(
    "veloom:files:createDir",
    async (_e, dirPath: string, projectRoot: string) => {
      const safeDir = await assertInside(dirPath, projectRoot, true);
      try {
        await mkdir(safeDir);
      } catch (error) {
        if (isExistingFile(error)) throw new Error("目标名称已存在");
        throw error;
      }
      markAppWritten(rt, safeDir);
      return { ok: true };
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:renameItem",
    async (_e, oldPath: string, newName: string, projectRoot: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const safeOld = await assertInside(oldPath, root);
      if (canonicalPathsEqualSync(safeOld, join(root, SPACE_INBOX_DIR_NAME))) {
        throw new Error(`不能重命名「${SPACE_INBOX_DIR_NAME}」根目录`);
      }
      const suspended = suspendWatchersUnderPath(rt, safeOld);
      try {
        const newPath = await renameProjectItem(root, safeOld, newName);
        if (!canonicalPathsEqualSync(safeOld, newPath)) {
          const changes = [{ from: safeOld, to: newPath }];
          suspended.rebase(changes);
          reconcileWindowWatcherPaths(rt, { changes });
          rt.workbenchHub?.reconcilePathChanges?.(root, changes);
          sendEvent(rt, { type: "project_path_changed", projectRoot: root, changes });
          markAppWritten(rt, newPath);
        } else {
          suspended.restore();
        }
        return { ok: true, newPath };
      } catch (error) {
        suspended.restore();
        throw error;
      }
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]) }
  );

  handleWb(
    "veloom:files:moveItems",
    async (_e, sourcePaths: string[], targetDir: string, projectRoot: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const inboxRoot = join(root, SPACE_INBOX_DIR_NAME);
      const suspended: Array<{ source: string; handle: SuspendedWatchersHandle }> = [];
      for (const rawSource of sourcePaths) {
        const candidate = await assertInside(rawSource, root).catch(() => resolve(root, rawSource));
        if (canonicalPathsEqualSync(candidate, inboxRoot)) {
          for (const item of suspended) item.handle.restore();
          throw new Error(`不能移动「${SPACE_INBOX_DIR_NAME}」根目录`);
        }
        suspended.push({ source: candidate, handle: suspendWatchersUnderPath(rt, candidate) });
      }
      try {
        const result = await moveProjectItems(root, sourcePaths, targetDir);
        const changes = result.moved;
        for (const item of suspended) {
          const matched = changes.filter((m) => canonicalPathsEqualSync(m.from, item.source));
          if (matched.length > 0) item.handle.rebase(matched);
          else item.handle.restore();
        }
        if (changes.length > 0) {
          reconcileWindowWatcherPaths(rt, { changes });
          rt.workbenchHub?.reconcilePathChanges?.(root, changes);
          sendEvent(rt, { type: "project_path_changed", projectRoot: root, changes });
          for (const change of changes) {
            markAppWritten(rt, change.to);
          }
        }
        return result;
      } catch (error) {
        for (const item of suspended) item.handle.restore();
        throw error;
      }
    },
    { argsSchema: z.tuple([z.array(z.string().min(1)), z.string().min(1), z.string().min(1)]) }
  );

  handleWb(
    "veloom:files:duplicateItem",
    async (_e, sourcePath: string, projectRoot: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const safeSource = await assertInside(sourcePath, root, false);
      if (canonicalPathsEqualSync(safeSource, root)) {
        throw new Error("不能复制项目根目录");
      }
      const info = await stat(safeSource);
      const parent = dirname(safeSource);
      const base = basename(safeSource);
      const ext = info.isDirectory() ? "" : extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      let dest = join(parent, `${stem}-副本${ext}`);
      let suffix = 2;
      while (
        await stat(dest)
          .then(() => true)
          .catch(() => false)
      ) {
        dest = join(parent, `${stem}-副本${suffix}${ext}`);
        suffix += 1;
      }
      const safeDest = await assertInside(dest, root, true);
      if (info.isDirectory()) {
        await cp(safeSource, safeDest, { recursive: true, force: false, errorOnExist: true });
      } else {
        await copyFile(safeSource, safeDest, constants.COPYFILE_EXCL);
      }
      markAppWritten(rt, safeDest);
      return { ok: true, newPath: safeDest };
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:deleteItem",
    async (_e, targetPath: string, projectRoot: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const safeTarget = await assertInside(targetPath, root);
      if (canonicalPathsEqualSync(safeTarget, root)) {
        throw new Error("不能删除项目根目录");
      }
      if (canonicalPathsEqualSync(safeTarget, join(root, SPACE_INBOX_DIR_NAME))) {
        throw new Error(`不能删除「${SPACE_INBOX_DIR_NAME}」根目录`);
      }
      const suspended = suspendWatchersUnderPath(rt, safeTarget);
      try {
        await shell.trashItem(safeTarget);
        suspended.discard();
        reconcileWindowWatcherPaths(rt, { deletedPath: safeTarget });
        rt.workbenchHub?.reconcilePathDeleted?.(root, safeTarget);
        sendEvent(rt, { type: "project_file_deleted", projectRoot: root, path: safeTarget });
        return { ok: true };
      } catch (error) {
        suspended.restore();
        throw error;
      }
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:importFiles",
    async (_e, targetDir: string, projectRoot: string) => {
      const result = await dialog.showOpenDialog({
        title: "导入文件到当前空间",
        properties: ["openFile", "multiSelections"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { imported: [] };
      }
      const safeTargetDir = await assertInside(targetDir, projectRoot);
      const imported: string[] = [];
      for (const src of result.filePaths) {
        const base = basename(src);
        const ext = extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        for (let suffix = 0; ; suffix += 1) {
          const dest = join(safeTargetDir, suffix === 0 ? base : `${stem}-${suffix}${ext}`);
          try {
            await copyFile(src, dest, constants.COPYFILE_EXCL);
            imported.push(dest);
            markAppWritten(rt, dest);
            break;
          } catch (error) {
            if (!isExistingFile(error)) throw error;
          }
        }
      }
      return { imported };
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:revealInFinder",
    async (e: IpcMainInvokeEvent, targetPath: string, projectRoot: string) => {
      assertDetachedWindowProjectRoot(rt, e, projectRoot);
      const senderWindowId = resolveIpcSenderWindowId(rt, e);
      try {
        const safeTarget = await assertInside(targetPath, projectRoot);
        shell.showItemInFolder(safeTarget);
        return { ok: true };
      } catch (err) {
        if (senderWindowId !== "main") throw err;
        const real = await realpath(targetPath);
        if (!rt.authorizedChatLocalPaths.has(real)) {
          throw new Error("目标路径不在当前项目或已授权本地附件范围内");
        }
        shell.showItemInFolder(real);
        return { ok: true };
      }
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:openExternalUrl",
    async (_e, rawUrl: string) => {
      const safeUrl = sanitizeExternalHttpUrl(rawUrl);
      if (!safeUrl) return { ok: false };
      try {
        await shell.openExternal(safeUrl);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
    { argsSchema: z.tuple([z.string()]), scope: "all-windows" }
  );

  handleWb(
    "veloom:files:saveExportFile",
    async (
      _e,
      params: {
        defaultFileName: string;
        filters?: Array<{ name: string; extensions: string[] }>;
        dataBase64?: string;
        textContent?: string;
      }
    ) => {
      try {
        const res = await dialog.showSaveDialog({
          title: "导出文件",
          defaultPath: basename(params.defaultFileName || "export") || "export",
          filters: params.filters,
        });
        if (res.canceled || !res.filePath) {
          return { ok: false, canceled: true };
        }
        if (isBlockedSensitiveHostPath({ realTargetPath: res.filePath, dataDir: rt.dataDir }).blocked) {
          return { ok: false, error: "已拒绝写入受保护目录中的文件" };
        }
        if (typeof params.dataBase64 === "string") {
          await writeFile(res.filePath, Buffer.from(params.dataBase64, "base64"));
        } else {
          await writeFile(res.filePath, params.textContent ?? "", "utf8");
        }
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  const handleExport = helpers.handleAll ?? handleWb;

  handleExport(
    "veloom:files:exportHtmlToPdf",
    async (e, params: { defaultFileName: string; html: string }) => {
      const safeName = basename(params.defaultFileName || "document.pdf") || "document.pdf";
      const parent = BrowserWindow.fromWebContents(e.sender) ?? undefined;
      const dialogOpts: Electron.SaveDialogOptions = {
        title: "导出 PDF 文档",
        defaultPath: safeName.toLowerCase().endsWith(".pdf") ? safeName : `${safeName}.pdf`,
        filters: [{ name: "PDF 文档", extensions: ["pdf"] }],
      };
      const res = await withLoomiPopupModalGuard(rt, e.sender, () =>
        parent ? dialog.showSaveDialog(parent, dialogOpts) : dialog.showSaveDialog(dialogOpts)
      );
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      try {
        const { printHtmlToPdfBuffer } = await import("./IsolatedPdfPrint.js");
        const pdfBytes = await printHtmlToPdfBuffer(String(params.html ?? ""));
        await writeFile(res.filePath, pdfBytes);
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  handleExport(
    "veloom:files:exportHtmlToPng",
    async (e, params: { defaultFileName: string; html: string; width?: number }) => {
      const safeName = basename(params.defaultFileName || "document.png") || "document.png";
      const parent = BrowserWindow.fromWebContents(e.sender) ?? undefined;
      const dialogOpts: Electron.SaveDialogOptions = {
        title: "导出高清长图 (PNG)",
        defaultPath: safeName.toLowerCase().endsWith(".png") ? safeName : `${safeName}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      };
      const res = await withLoomiPopupModalGuard(rt, e.sender, () =>
        parent ? dialog.showSaveDialog(parent, dialogOpts) : dialog.showSaveDialog(dialogOpts)
      );
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      try {
        const { captureHtmlToPngBuffer } = await import("./IsolatedPdfPrint.js");
        const pngBytes = await captureHtmlToPngBuffer(String(params.html ?? ""), {
          width: params.width,
        });
        await writeFile(res.filePath, pngBytes);
        return { ok: true, savedPath: res.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );
}
