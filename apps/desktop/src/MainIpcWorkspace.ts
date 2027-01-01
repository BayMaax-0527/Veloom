import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type {
  ActiveCanvasState,
  DraftResolutionInput,
  FileEntry,
  ProjectContentSearchOptions,
  SpreadsheetSearchLocation,
} from "@veloom/shared";
import { isHeicImageExt } from "@veloom/shared/AttachmentTypes.js";
import { projectCanvasFile } from "@veloom/shared/CanvasState.js";
import {
  createTextFile,
  isExistingFile,
  projectFileIdentity,
  readEditableText,
  renameProjectItem,
  resolveProjectPath,
  saveEditableText,
} from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import { dialog, type IpcMainInvokeEvent, shell } from "electron";
import { z } from "zod";
import { chooseChatAttachmentPaths } from "./ChatAttachmentPicker.js";
import { inspectHostPathsForChat } from "./ChatAttachments.js";
import {
  extractCliScreenshotSessionId,
  isPathInsideCliScreenshotRoots,
  promoteCliScreenshotToProject,
  readCliScreenshotDataUrl,
} from "./CliToolMediaStore.js";
import { sanitizeExternalHttpUrl } from "./CrashGuardPolicy.js";
import { saveImageAssetToProject } from "./DocumentPromptCompiler.js";
import { MAX_HEIC_SOURCE_BYTES, transcodeHeicFileToJpegBuffer } from "./HeicImageIntake.js";
import {
  assertInsideProject,
  draftProjectRoot,
  electronFetch,
  type MainRuntime,
  markAppWritten,
  naturalFileCollator,
  readDraftsFromDisk,
  registeredRoot,
  resolveCanvasDraft,
  stopActiveFileWatcher,
  unwatchProjectFile,
  watchProjectFile,
} from "./MainRuntime.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { filterAttestedNativeDropPaths, recordAttestedNativeDrop } from "./NativeDropGuard.js";
import { registerOfficeEditIpc } from "./OfficeEditIpc.js";
import { registerOfficeFormatsIpc } from "./OfficeFormatsIpc.js";
import { readOfficePreviewData } from "./OfficePreview.js";
import { type GenerateOfficeRequest, writeOfficeDeliverableToProject } from "./OfficeWorkspaceOps.js";
import { registerPdfWorkbenchIpc } from "./PdfWorkbenchIpc.js";
import {
  applyGitHunk,
  commitGitChanges,
  discardGitFile,
  getGitDiff,
  getGitStatus,
  searchProjectContent,
  stageGitFile,
  unstageGitFile,
} from "./ProjectDevtools.js";
import { moveProjectItems } from "./ProjectMoves.js";
import { fetchPublicImageDataUrl } from "./RemoteImagePrefetch.js";
import {
  assertDetachedWindowProjectRoot,
  assertDetachedWindowSessionScope,
  createScopedIpcRegistrar,
  registerTypedIpc,
  resolveIpcSenderWindowId,
} from "./SecureIpc.js";
import { readSpreadsheetPreview } from "./Spreadsheet.js";
import { getSharedWorkspaceCatalogDb, scheduleBackgroundCatalogRefresh } from "./WorkspaceCatalogDb.js";
import { walkProjectFiles } from "./WorkspaceTools.js";

export function registerWorkspaceIpc(rt: MainRuntime): void {
  const handleMain = createScopedIpcRegistrar(rt, "main-only");
  const rawHandleWb = createScopedIpcRegistrar(rt, "main-or-workbench");
  const activeWbEvent = new AsyncLocalStorage<IpcMainInvokeEvent>();
  const handleWb = (<TArgs extends unknown[], TResult>(
    channel: Parameters<typeof rawHandleWb>[0],
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult,
    options?: Parameters<typeof rawHandleWb>[2]
  ) =>
    rawHandleWb(
      channel,
      (event, ...args) => activeWbEvent.run(event, () => handler(event, ...(args as TArgs))),
      options
    )) as typeof rawHandleWb;
  const pathArg = z.tuple([z.string().min(1)]);
  const twoPathsArgs = z.tuple([z.string().min(1), z.string().min(1)]);
  const checkedRegisteredRoot = (projectRoot: string): string => {
    const ev = activeWbEvent.getStore();
    if (ev) assertDetachedWindowProjectRoot(rt, ev, projectRoot);
    return registeredRoot(rt, projectRoot);
  };
  const assertInside = (targetPath: string, projectRoot: string, allowMissing = false) => {
    const ev = activeWbEvent.getStore();
    if (ev) assertDetachedWindowProjectRoot(rt, ev, projectRoot);
    return assertInsideProject(rt, targetPath, projectRoot, allowMissing);
  };

  handleWb(
    "veloom:files:list",
    async (_e, dirPath: string, projectRoot: string, includeHidden = false): Promise<FileEntry[]> => {
      const safeDir = await assertInside(dirPath, projectRoot);
      const entries = await readdir(safeDir, { withFileTypes: true });
      const list: FileEntry[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isFile()) continue;
        if (entry.name === "node_modules") continue;
        if (!includeHidden && entry.name.startsWith(".")) continue;
        const fullPath = join(safeDir, entry.name);
        let size = 0;
        let mtimeMs = 0;
        try {
          const info = await stat(fullPath);
          size = entry.isFile() ? info.size : 0;
          mtimeMs = info.mtimeMs;
        } catch {
          size = 0;
          mtimeMs = 0;
        }
        list.push({
          name: entry.name,
          path: fullPath,
          relativePath: relative(projectRoot, fullPath),
          isDirectory: entry.isDirectory(),
          size,
          ext: entry.isDirectory() ? "" : extname(entry.name).toLowerCase(),
          mtimeMs,
        });
      }
      return list.sort(
        (a, b) => Number(b.isDirectory) - Number(a.isDirectory) || naturalFileCollator.compare(a.name, b.name)
      );
    }
  );

  handleWb(
    "veloom:files:listProjectFiles",
    async (_e, projectRoot: string, includeHidden = false): Promise<FileEntry[]> => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      const files = await walkProjectFiles(safeRoot, safeRoot, 0, [], Boolean(includeHidden));
      return files.sort((a, b) => naturalFileCollator.compare(a.relativePath, b.relativePath));
    },
    { argsSchema: z.tuple([z.string().min(1), z.boolean().optional()]) }
  );

  handleWb(
    "veloom:files:inspectProjectFile",
    async (_e, filePath: string, projectRoot: string) =>
      projectFileIdentity(await assertInside(filePath, projectRoot)),
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:readText",
    async (_e, filePath: string, projectRoot: string) => {
      const safeFile = await assertInside(filePath, projectRoot);
      return readEditableText(safeFile);
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb("veloom:files:readImageDataUrl", async (e, filePath: string, projectRoot?: string | null) => {
    const senderWindowId = resolveIpcSenderWindowId(rt, e);
    const cliEnv = {
      dataDir: rt.dataDir,
      codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
    };
    const isCliRoot = await isPathInsideCliScreenshotRoots(filePath, cliEnv);
    if (isCliRoot) {
      if (senderWindowId !== "main") {
        const cliSessionId = await extractCliScreenshotSessionId(filePath, cliEnv);
        assertDetachedWindowSessionScope(rt, e, cliSessionId);
      }
      const cliMedia = await readCliScreenshotDataUrl(filePath, cliEnv);
      if (cliMedia) return cliMedia;
    }
    if (!projectRoot) {
      throw new Error("目标图片不在允许访问的目录范围内");
    }
    const safeFile = await assertInside(filePath, projectRoot);
    const info = await stat(safeFile);
    const ext = extname(safeFile).toLowerCase();
    if (isHeicImageExt(ext)) {
      if (info.size > MAX_HEIC_SOURCE_BYTES) {
        throw new Error("HEIC 图片超过 25 MB 预览上限");
      }
      const transcoded = await transcodeHeicFileToJpegBuffer(safeFile);
      return {
        dataUrl: `data:${transcoded.mimeType};base64,${transcoded.buffer.toString("base64")}`,
        size: transcoded.buffer.byteLength,
        mimeType: transcoded.mimeType,
      };
    }
    if (info.size > 15 * 1024 * 1024) {
      throw new Error("图片超过 15 MB 预览上限");
    }
    const mimeMap: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".bmp": "image/bmp",
      ".ico": "image/x-icon",
      ".avif": "image/avif",
    };
    const mimeType = mimeMap[ext] ?? "application/octet-stream";
    const buf = await readFile(safeFile);
    return {
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      size: info.size,
      mimeType,
    };
  });

  handleWb(
    "veloom:files:fetchRemoteImageDataUrl",
    async (_e, rawUrl: string) => {
      return fetchPublicImageDataUrl({
        url: rawUrl,
        fetchImpl: electronFetch,
        pinResolvedIp: true,
        resolveProxyActive: resolveSystemProxyActive,
      });
    },
    { argsSchema: pathArg }
  );

  handleWb(
    "veloom:files:promoteToolScreenshotToProject",
    async (e, params: { sourcePath: string; projectRoot: string; fileName?: string }) => {
      const cliEnv = {
        dataDir: rt.dataDir,
        codexHome: rt.cachedPreferences?.runtimeEnv?.customVars?.CODEX_HOME,
      };
      if (resolveIpcSenderWindowId(rt, e) !== "main") {
        if (await isPathInsideCliScreenshotRoots(params.sourcePath, cliEnv)) {
          const cliSessionId = await extractCliScreenshotSessionId(params.sourcePath, cliEnv);
          assertDetachedWindowSessionScope(rt, e, cliSessionId);
        }
      }
      return promoteCliScreenshotToProject({
        sourcePath: params.sourcePath,
        projectRoot: params.projectRoot,
        fileName: params.fileName,
        envOptions: cliEnv,
        assertInsideProject: assertInside,
        onProjectFileWritten: (absPath) => markAppWritten(rt, absPath),
      });
    }
  );

  handleWb(
    "veloom:files:saveImageAsset",
    async (
      _e,
      params: {
        projectRoot: string;
        fileName: string;
        mimeType: string;
        dataBase64: string;
        documentPath?: string | null;
      }
    ) => {
      const saved = await saveImageAssetToProject({
        projectRoot: params.projectRoot,
        fileName: params.fileName,
        mimeType: params.mimeType,
        dataBase64: params.dataBase64,
        documentPath: params.documentPath ?? null,
        assertInsideProject: assertInside,
      });
      markAppWritten(rt, saved.path);
      return saved;
    }
  );

  handleWb(
    "veloom:files:writeText",
    async (_e, filePath: string, projectRoot: string, content: string, expectedRevision: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const revision = await saveEditableText(root, filePath, content, expectedRevision);
      markAppWritten(rt, resolve(root, filePath));
      return { ok: true, revision };
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string(), z.string()]) }
  );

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
      return { ok: true };
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:renameItem",
    async (_e, oldPath: string, newName: string, projectRoot: string) => {
      const newPath = await renameProjectItem(checkedRegisteredRoot(projectRoot), oldPath, newName);
      return { ok: true, newPath };
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]) }
  );

  handleWb(
    "veloom:files:moveItems",
    (_e, sourcePaths: string[], targetDir: string, projectRoot: string) =>
      moveProjectItems(checkedRegisteredRoot(projectRoot), sourcePaths, targetDir),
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
      await shell.trashItem(safeTarget);
      return { ok: true };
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
    async (e, targetPath: string, projectRoot: string) => {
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

  handleWb("veloom:files:exportHtmlToPdf", async (_e, params: { defaultFileName: string; html: string }) => {
    const safeName = basename(params.defaultFileName || "document.pdf") || "document.pdf";
    const res = await dialog.showSaveDialog({
      title: "导出 PDF 文档",
      defaultPath: safeName.toLowerCase().endsWith(".pdf") ? safeName : `${safeName}.pdf`,
      filters: [{ name: "PDF 文档", extensions: ["pdf"] }],
    });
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
  });

  handleWb(
    "veloom:files:exportHtmlToPng",
    async (_e, params: { defaultFileName: string; html: string; width?: number }) => {
      const safeName = basename(params.defaultFileName || "document.png") || "document.png";
      const res = await dialog.showSaveDialog({
        title: "导出高清长图 (PNG)",
        defaultPath: safeName.toLowerCase().endsWith(".png") ? safeName : `${safeName}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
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

  handleWb(
    "veloom:files:serveHtmlPreview",
    async (_e, filePath: string, projectRoot: string) => {
      const safeFile = await assertInside(filePath, projectRoot);
      const { serveLocalHtmlPreview } = await import("./LocalHtmlPreviewServer.js");
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      return serveLocalHtmlPreview(safeFile, projectRoot, {
        protectedFilePatterns: policy?.protectedFilePatterns,
      });
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:readSpreadsheet",
    async (_e, filePath: string, projectRoot: string, target?: SpreadsheetSearchLocation) => {
      const safeFile = await assertInside(filePath, projectRoot);
      return readSpreadsheetPreview(safeFile, target);
    }
  );

  handleWb(
    "veloom:files:readOfficePreview",
    async (_e, filePath: string, projectRoot: string) => {
      const safeFile = await assertInside(filePath, projectRoot);
      return readOfficePreviewData(safeFile, join(rt.dataDir, "preview-cache"), true);
    },
    { argsSchema: twoPathsArgs }
  );

  registerPdfWorkbenchIpc(rt, handleWb, assertInside);
  registerOfficeEditIpc(rt, handleWb, assertInside);
  registerOfficeFormatsIpc(rt, handleWb, assertInside);

  handleWb(
    "veloom:files:watchFile",
    async (event, filePath: string, projectRoot: string) => {
      const safeFile = await assertInside(filePath, projectRoot);
      const ownerWindowId = resolveIpcSenderWindowId(rt, event) ?? "main";
      watchProjectFile(rt, safeFile, ownerWindowId);
      return { ok: true };
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:files:unwatchFile",
    async (event, filePath?: string | null, projectRoot?: string | null) => {
      const ownerWindowId = resolveIpcSenderWindowId(rt, event) ?? "main";
      if (filePath && projectRoot) {
        const safeFile = await assertInside(filePath, projectRoot).catch(() =>
          resolve(projectRoot, filePath)
        );
        unwatchProjectFile(rt, safeFile, ownerWindowId);
      } else if (filePath) {
        unwatchProjectFile(rt, filePath, ownerWindowId);
      } else {
        stopActiveFileWatcher(rt, { ownerWindowId });
      }
      return { ok: true };
    }
  );

  handleWb("veloom:files:setActiveCanvas", (_e, projectRoot: string, canvas: ActiveCanvasState | null) => {
    const update = rt.canvasUpdates.then(async () => {
      const root = checkedRegisteredRoot(projectRoot);
      const filePath = canvas ? await resolveProjectPath(root, canvas.filePath) : null;
      await writeStateJson(projectCanvasFile(rt.canvasRuntimeDir, root), {
        activeCanvas: canvas && { ...canvas, filePath },
      });
    });
    rt.canvasUpdates = update.catch(() => {});
    return update.then(() => ({ ok: true }));
  });

  handleWb(
    "veloom:files:listDrafts",
    async (_e, projectRoot: string) => {
      const root = checkedRegisteredRoot(projectRoot);
      const drafts = (await readDraftsFromDisk(rt)).filter((draft) => draftProjectRoot(rt, draft) === root);
      for (const d of drafts) rt.knownDraftIds.add(d.draftId);
      return drafts;
    },
    { argsSchema: pathArg }
  );

  handleWb(
    "veloom:files:applyDraft",
    (e, draftId: string, projectRoot: string) => {
      assertDetachedWindowProjectRoot(rt, e, projectRoot);
      return resolveCanvasDraft(rt, { draftId, projectRoot, status: "applied" });
    },
    { argsSchema: twoPathsArgs }
  );
  handleWb("veloom:files:resolveDraft", (e, params: DraftResolutionInput) => {
    assertDetachedWindowProjectRoot(rt, e, params.projectRoot);
    return resolveCanvasDraft(rt, params);
  });
  handleWb(
    "veloom:files:rejectDraft",
    (e, draftId: string, projectRoot: string) => {
      assertDetachedWindowProjectRoot(rt, e, projectRoot);
      return resolveCanvasDraft(rt, { draftId, projectRoot, status: "rejected" });
    },
    { argsSchema: twoPathsArgs }
  );

  handleMain("veloom:files:pickExternalPaths", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择项目外参考文件或目录",
      properties: ["openFile", "openDirectory", "multiSelections"],
    });
    if (result.canceled) return [];
    const paths = await Promise.all(result.filePaths.map((path) => realpath(path)));
    for (const path of paths) rt.selectedExternalPaths.add(path);
    return paths;
  });

  handleWb("veloom:files:pickLocalAttachments", async (event, projectRoot?: string | null) => {
    if (projectRoot) assertDetachedWindowProjectRoot(rt, event, projectRoot);
    const result = await chooseChatAttachmentPaths(process.platform, dialog);
    if (result.canceled || result.filePaths.length === 0) {
      return { attachments: [], warnings: [] };
    }
    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    return inspectHostPathsForChat({
      rawPaths: result.filePaths,
      projectRoot: projectRoot ?? null,
      authorizedLocalPaths: rt.authorizedChatLocalPaths,
      dataDir: rt.dataDir,
      allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
      protectedFilePatterns: policy?.protectedFilePatterns,
    });
  });

  handleMain(
    "veloom:files:inspectLocalPaths",
    async (_e, rawPaths: string[], projectRoot?: string | null, purpose?: "replicate" | "replay") => {
      if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        return { attachments: [], warnings: [] };
      }
      const paths = rawPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
      const projectRoots = rt.db.listProjects().map((p) => p.path);
      const safeProjectRoot = projectRoot ? registeredRoot(rt, projectRoot) : null;
      const candidateRoots = safeProjectRoot ? [safeProjectRoot] : projectRoots;
      const allowedPaths: string[] = [];
      const warnings: string[] = [];
      for (const rawPath of paths) {
        const realCandidate = await realpath(rawPath).catch(() => null);
        if (
          realCandidate &&
          (rt.authorizedChatLocalPaths.has(realCandidate) || rt.selectedExternalPaths.has(realCandidate))
        ) {
          allowedPaths.push(realCandidate);
          continue;
        }
        let matchedProjectPath: string | null = null;
        for (const root of candidateRoots) {
          try {
            matchedProjectPath = await resolveProjectPath(root, rawPath, false);
            break;
          } catch {
            // try next registered root
          }
        }
        if (matchedProjectPath) {
          allowedPaths.push(matchedProjectPath);
        } else {
          warnings.push(`已拒绝未通过原生文件选择或拖放授权的本机路径「${basename(rawPath) || rawPath}」`);
        }
      }
      if (allowedPaths.length === 0) {
        return { attachments: [], warnings };
      }
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      const inspected = await inspectHostPathsForChat({
        rawPaths: allowedPaths,
        purpose,
        projectRoot: safeProjectRoot,
        authorizedLocalPaths: rt.authorizedChatLocalPaths,
        dataDir: rt.dataDir,
        allowedDataSubdirs: projectRoots,
        protectedFilePatterns: policy?.protectedFilePatterns,
      });
      return {
        attachments: inspected.attachments,
        warnings: [...warnings, ...inspected.warnings],
      };
    }
  );

  const handleDropAttest = createScopedIpcRegistrar(rt, "main-or-loomi");
  handleDropAttest("veloom:files:attestNativeDrop", (e, rawPaths: string[]) => {
    recordAttestedNativeDrop(e.sender, rawPaths);
  });
  handleMain("veloom:files:inspectNativeDrop", async (e, rawPaths: string[], projectRoot?: string | null) => {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) return { attachments: [], warnings: [] };
    const attested = filterAttestedNativeDropPaths(e.sender, rawPaths);
    if (attested.length === 0) {
      return { attachments: [], warnings: ["已拒绝未通过原生拖放或粘贴授权的本机路径"] };
    }
    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    return inspectHostPathsForChat({
      rawPaths: attested,
      projectRoot: projectRoot ? registeredRoot(rt, projectRoot) : null,
      authorizedLocalPaths: rt.authorizedChatLocalPaths,
      dataDir: rt.dataDir,
      allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
      protectedFilePatterns: policy?.protectedFilePatterns,
    });
  });

  handleWb(
    "veloom:files:searchContent",
    async (_e, projectRoot: string, query: string, opts?: ProjectContentSearchOptions) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      scheduleBackgroundCatalogRefresh(rt.dataDir, safeRoot);
      const result = await searchProjectContent(safeRoot, query, opts ?? {});
      if (!opts?.regex && !opts?.subdir && !opts?.filesOnly && query.trim().length >= 2 && rt.dataDir) {
        try {
          const ftsHits = getSharedWorkspaceCatalogDb(rt.dataDir).searchFts(safeRoot, query, 20);
          const existingPaths = new Set(result.files.map((f) => f.filePath));
          for (const hit of ftsHits) {
            if (existingPaths.has(hit.filePath)) continue;
            existingPaths.add(hit.filePath);
            const snippet = hit.body.slice(0, 220).replace(/\s+/g, " ").trim();
            result.files.push({
              filePath: hit.filePath,
              relativePath: hit.relPath,
              matches: [
                {
                  line: 1,
                  column: 1,
                  text: snippet,
                  matchStart: 0,
                  matchEnd: 0,
                },
              ],
            });
            result.totalMatches += 1;
          }
        } catch {
          // Non-fatal catalog merge failure
        }
      }
      return result;
    }
  );

  handleMain("veloom:files:generateOffice", async (_e, req: GenerateOfficeRequest) => {
    try {
      const safeRoot = checkedRegisteredRoot(req.projectRoot);
      const saved = await writeOfficeDeliverableToProject({ ...req, projectRoot: safeRoot });
      markAppWritten(rt, saved.path);
      return { ok: true, ...saved };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handleWb(
    "veloom:git:status",
    async (_e, projectRoot: string) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return getGitStatus(safeRoot);
    },
    { argsSchema: pathArg }
  );

  handleWb(
    "veloom:git:diff",
    async (_e, projectRoot: string, relativePath: string, staged = false) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return getGitDiff(safeRoot, relativePath, Boolean(staged));
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.boolean().optional()]) }
  );

  handleWb(
    "veloom:git:stage",
    async (_e, projectRoot: string, relativePath: string) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return stageGitFile(safeRoot, relativePath);
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:git:unstage",
    async (_e, projectRoot: string, relativePath: string) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return unstageGitFile(safeRoot, relativePath);
    },
    { argsSchema: twoPathsArgs }
  );

  handleWb(
    "veloom:git:discard",
    async (_e, projectRoot: string, relativePath: string, isUntracked: boolean) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return discardGitFile(safeRoot, relativePath, Boolean(isUntracked), (targetPath) =>
        shell.trashItem(targetPath)
      );
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1), z.boolean()]) }
  );

  handleWb(
    "veloom:git:commit",
    async (_e, projectRoot: string, message: string, stageAll = false) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return commitGitChanges(safeRoot, message, Boolean(stageAll));
    },
    { argsSchema: z.tuple([z.string().min(1), z.string().min(1).max(2000), z.boolean().optional()]) }
  );

  handleWb(
    "veloom:git:applyHunk",
    async (_e, projectRoot: string, hunkPatch: string, mode: "stage" | "unstage" | "discard") => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      return applyGitHunk(safeRoot, hunkPatch, mode);
    },
    {
      argsSchema: z.tuple([
        z.string().min(1),
        z.string().min(1).max(256_000),
        z.enum(["stage", "unstage", "discard"]),
      ]),
    }
  );

  handleWb(
    "veloom:terminal:create",
    async (event, projectRoot: string, cols: number = 80, rows: number = 24) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      const ownerWindowId = resolveIpcSenderWindowId(rt, event) ?? "main";
      return rt.terminalManager.create(safeRoot, cols, rows, { ownerWindowId });
    },
    { argsSchema: z.tuple([z.string().min(1), z.number().optional(), z.number().optional()]) }
  );

  const isTerminalOwnedBySender = (event: Electron.IpcMainInvokeEvent, id: string): boolean => {
    const senderWindowId = resolveIpcSenderWindowId(rt, event);
    if (!senderWindowId) return false;
    if (senderWindowId === "main") return true;
    return rt.terminalManager.getOwner(id) === senderWindowId;
  };

  registerTypedIpc(
    rt,
    "veloom:terminal:attach",
    (event, id, explicitOwner) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        return { ok: false, id, bufferedOutput: "", alive: false, error: "Unauthorized window" };
      }
      if (senderWindowId !== "main" && rt.terminalManager.getOwner(id) !== senderWindowId) {
        return {
          ok: false,
          id,
          bufferedOutput: "",
          alive: false,
          error: "Terminal session is not owned by this window",
        };
      }
      const ownerWindowId = senderWindowId !== "main" ? senderWindowId : (explicitOwner ?? "main");
      return rt.terminalManager.attach(id, ownerWindowId);
    },
    { scope: "main-or-workbench" }
  );

  handleWb(
    "veloom:terminal:write",
    (event, id: string, data: string) => ({
      ok: isTerminalOwnedBySender(event, id) ? rt.terminalManager.write(id, data) : false,
    }),
    { argsSchema: z.tuple([z.string().min(1), z.string()]) }
  );

  handleWb(
    "veloom:terminal:resize",
    (event, id: string, cols: number, rows: number) => ({
      ok: isTerminalOwnedBySender(event, id) ? rt.terminalManager.resize(id, cols, rows) : false,
    }),
    { argsSchema: z.tuple([z.string().min(1), z.number(), z.number()]) }
  );

  handleWb(
    "veloom:terminal:kill",
    (event, id: string) => ({
      ok: isTerminalOwnedBySender(event, id) ? rt.terminalManager.kill(id) : false,
    }),
    { argsSchema: pathArg }
  );
}
