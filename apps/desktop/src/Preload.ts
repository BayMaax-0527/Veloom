import type {
  AcpProviderId,
  ActiveCanvasState,
  ApiProviderProfile,
  AppPreferencesPatch,
  CliInstallRequest,
  DraftResolutionInput,
  IpcInvokeArgs,
  IpcInvokeResult,
  LocalAttachmentIntakeResult,
  McpServerConfig,
  PermissionPolicy,
  PromptAttachment,
  ProviderId,
  ScheduledRunRetry,
  ScheduledTaskInput,
  ThemePreference,
  UsageRange,
  VeloomApi,
  VeloomPushChannel,
  VeloomPushEventMap,
  VeloomTypedInvokeChannel,
} from "@veloom/shared";
import type { MatterTurnTarget } from "@veloom/shared/MatterAttachment.js";
import { WORKBENCH_WINDOW_ARG_FLAG, type WorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { buildDetachedWorkbenchApi } from "./PreloadDetachedWorkbench.js";

const TRUSTED_DROP_TTL_MS = 2 * 60 * 1000;
const trustedDropPaths = new Map<string, number>();
const hasTrustedGestureHook = typeof window !== "undefined" && typeof window.addEventListener === "function";
function recordTrustedGestureFiles(files: ArrayLike<File> | null | undefined): void {
  if (!files?.length) return;
  const now = Date.now();
  for (const [p, ts] of trustedDropPaths) if (now - ts > TRUSTED_DROP_TTL_MS) trustedDropPaths.delete(p);
  const fresh: string[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    try {
      const hostPath = webUtils.getPathForFile(file);
      if (!hostPath) continue;
      trustedDropPaths.delete(hostPath);
      trustedDropPaths.set(hostPath, now);
      fresh.push(hostPath);
      while (trustedDropPaths.size > 256) trustedDropPaths.delete(trustedDropPaths.keys().next().value!);
    } catch {
      // ignore non-host file
    }
  }
  for (let s = 0; s < fresh.length; s += 64) {
    void ipcRenderer.invoke("veloom:files:attestNativeDrop", fresh.slice(s, s + 64)).catch(() => {});
  }
}
function isTrustedGesturePath(hostPath: string): boolean {
  if (!hasTrustedGestureHook) return true;
  const ts = trustedDropPaths.get(hostPath);
  if (ts === undefined || Date.now() - ts > TRUSTED_DROP_TTL_MS) {
    trustedDropPaths.delete(hostPath);
    return false;
  }
  return true;
}
if (hasTrustedGestureHook) {
  window.addEventListener("drop", (e) => e.isTrusted && recordTrustedGestureFiles(e.dataTransfer?.files), {
    capture: true,
  });
  window.addEventListener(
    "paste",
    (e) => {
      if (!e.isTrusted) return;
      const files: File[] = Array.from(e.clipboardData?.files ?? []);
      for (const item of Array.from(e.clipboardData?.items ?? [])) {
        const f = item.kind === "file" ? item.getAsFile() : null;
        if (f) files.push(f);
      }
      recordTrustedGestureFiles(files);
    },
    { capture: true }
  );
}

export function invokeContract<C extends VeloomTypedInvokeChannel>(
  channel: C,
  ...args: IpcInvokeArgs<C>
): Promise<IpcInvokeResult<C>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcInvokeResult<C>>;
}

const COLD_START_PUSH_CHANNELS = new Set<string>([
  "veloom:tray:navigate",
  "veloom:workbench:forwardedToMainChat",
]);
const coldStartPushBuffers = new Map<string, unknown[]>();
const coldStartListeners = new Map<string, (_event: Electron.IpcRendererEvent, payload: unknown) => void>();
if (typeof ipcRenderer?.on === "function") {
  for (const ch of COLD_START_PUSH_CHANNELS) {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => {
      let q = coldStartPushBuffers.get(ch);
      if (!q) {
        q = [];
        coldStartPushBuffers.set(ch, q);
      }
      if (q.length >= 16) q.shift();
      q.push(payload);
    };
    coldStartListeners.set(ch, handler);
    ipcRenderer.on(ch, handler);
  }
}
function subscribePushEvent<C extends VeloomPushChannel>(
  channel: C,
  listener: (payload: VeloomPushEventMap[C]) => void
): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: VeloomPushEventMap[C]) => listener(payload);
  if (COLD_START_PUSH_CHANNELS.has(channel)) {
    const buffered = coldStartPushBuffers.get(channel);
    COLD_START_PUSH_CHANNELS.delete(channel);
    coldStartPushBuffers.delete(channel);
    const coldListener = coldStartListeners.get(channel);
    if (coldListener) {
      coldStartListeners.delete(channel);
      ipcRenderer.removeListener(channel, coldListener);
    }
    if (buffered?.length) {
      queueMicrotask(() => {
        for (const item of buffered) listener(item as VeloomPushEventMap[C]);
      });
    }
  }
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

async function inspectPathBatches(
  paths: string[],
  inspect: (batch: string[]) => Promise<LocalAttachmentIntakeResult>
) {
  const result: LocalAttachmentIntakeResult = { attachments: [], warnings: [] };
  for (let start = 0; start < paths.length; start += 64) {
    const batch = await inspect(paths.slice(start, start + 64));
    result.attachments.push(...batch.attachments);
    result.warnings.push(...batch.warnings);
  }
  return result;
}

const api: VeloomApi = {
  providers: {
    list: () => ipcRenderer.invoke("veloom:providers:list"),
    getConfig: (providerId: ProviderId, sessionId?: string | null, projectId?: string | null) =>
      ipcRenderer.invoke("veloom:providers:getConfig", providerId, sessionId ?? null, projectId ?? null),
    listMentionContext: (providerId: ProviderId, projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:providers:listMentionContext", providerId, projectRoot ?? null),
    testCli: (providerId: AcpProviderId, customPath?: string | null) =>
      ipcRenderer.invoke("veloom:providers:testCli", providerId, customPath),
    getCliCatalog: (forceRefresh?: boolean) =>
      ipcRenderer.invoke("veloom:providers:getCliCatalog", Boolean(forceRefresh)),
    installCli: (req: CliInstallRequest) => ipcRenderer.invoke("veloom:providers:installCli", req),
    cancelCliInstall: (providerId: string) =>
      ipcRenderer.invoke("veloom:providers:cancelCliInstall", providerId),
    installCliAdapter: (providerId: string) =>
      ipcRenderer.invoke("veloom:providers:installCliAdapter", providerId),
    startCliAuth: (providerId: string) => ipcRenderer.invoke("veloom:providers:startCliAuth", providerId),
    sendCliAuthInput: (sessionId: string, input: string, raw?: boolean) =>
      ipcRenderer.invoke("veloom:providers:sendCliAuthInput", sessionId, input, Boolean(raw)),
    resizeCliAuth: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.invoke("veloom:providers:resizeCliAuth", sessionId, cols, rows),
    cancelCliAuth: (sessionId: string) => ipcRenderer.invoke("veloom:providers:cancelCliAuth", sessionId),
    checkCliAuth: (providerId: string) => ipcRenderer.invoke("veloom:providers:checkCliAuth", providerId),
    setCliHidden: (providerId: string, hidden: boolean) =>
      ipcRenderer.invoke("veloom:providers:setCliHidden", providerId, Boolean(hidden)),
    pickCliInstallDir: () => ipcRenderer.invoke("veloom:providers:pickCliInstallDir"),
    onCliInstallEvent: (listener) => subscribePushEvent("veloom:providers:cliInstallEvent", listener),
    onCliAuthEvent: (listener) => subscribePushEvent("veloom:providers:cliAuthEvent", listener),
    listApiProfiles: () => ipcRenderer.invoke("veloom:providers:listApiProfiles"),
    upsertApiProfile: (profile: ApiProviderProfile) =>
      ipcRenderer.invoke("veloom:providers:upsertApiProfile", profile),
    deleteApiProfile: (id: string) => ipcRenderer.invoke("veloom:providers:deleteApiProfile", id),
    toggleApiProfile: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:providers:toggleApiProfile", id, enabled),
    testApiProfile: (profile: ApiProviderProfile) =>
      ipcRenderer.invoke("veloom:providers:testApiProfile", profile),
    fetchApiModels: (profile: Pick<ApiProviderProfile, "protocol" | "baseUrl" | "apiKey" | "headers">) =>
      ipcRenderer.invoke("veloom:providers:fetchApiModels", profile),
    getSecurityStatus: () => ipcRenderer.invoke("veloom:providers:securityStatus"),
  },
  projects: {
    list: () => ipcRenderer.invoke("veloom:projects:list"),
    pickAndOpen: () => ipcRenderer.invoke("veloom:projects:pick"),
    createShowcase: () => ipcRenderer.invoke("veloom:projects:createShowcase"),
    ensureDefault: () => ipcRenderer.invoke("veloom:projects:ensureDefault"),
    remove: (projectId: string) => ipcRenderer.invoke("veloom:projects:remove", projectId),
    rebindPath: (projectId: string, options?: { folderPath?: string; migrateLegacyFiles?: boolean }) =>
      ipcRenderer.invoke("veloom:projects:rebindPath", projectId, options),
  },
  files: {
    list: (dirPath: string, projectRoot: string, includeHidden?: boolean) =>
      ipcRenderer.invoke("veloom:files:list", dirPath, projectRoot, Boolean(includeHidden)),
    inspectProjectFile: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:inspectProjectFile", filePath, projectRoot),
    listProjectFiles: (projectRoot: string, includeHidden?: boolean) =>
      ipcRenderer.invoke("veloom:files:listProjectFiles", projectRoot, Boolean(includeHidden)),
    readText: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:readText", filePath, projectRoot),
    readImageDataUrl: (filePath: string, projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:files:readImageDataUrl", filePath, projectRoot ?? null),
    fetchRemoteImageDataUrl: (url: string) => ipcRenderer.invoke("veloom:files:fetchRemoteImageDataUrl", url),
    saveImageAsset: (params) => ipcRenderer.invoke("veloom:files:saveImageAsset", params),
    promoteToolScreenshotToProject: (params) =>
      ipcRenderer.invoke("veloom:files:promoteToolScreenshotToProject", params),
    writeText: (filePath: string, projectRoot: string, content: string, expectedRevision: string) =>
      ipcRenderer.invoke("veloom:files:writeText", filePath, projectRoot, content, expectedRevision),
    createText: (filePath: string, projectRoot: string, content: string) =>
      ipcRenderer.invoke("veloom:files:createText", filePath, projectRoot, content),
    createDir: (dirPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:createDir", dirPath, projectRoot),
    renameItem: (oldPath: string, newName: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:renameItem", oldPath, newName, projectRoot),
    moveItems: (sourcePaths: string[], targetDir: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:moveItems", sourcePaths, targetDir, projectRoot),
    duplicateItem: (sourcePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:duplicateItem", sourcePath, projectRoot),
    deleteItem: (targetPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:deleteItem", targetPath, projectRoot),
    importFiles: (targetDir: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:importFiles", targetDir, projectRoot),
    revealInFinder: (targetPath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:revealInFinder", targetPath, projectRoot),
    openExternalUrl: (url: string) => ipcRenderer.invoke("veloom:files:openExternalUrl", url),
    saveExportFile: (params) => ipcRenderer.invoke("veloom:files:saveExportFile", params),
    exportHtmlToPdf: (params) => ipcRenderer.invoke("veloom:files:exportHtmlToPdf", params),
    exportHtmlToPng: (params) => ipcRenderer.invoke("veloom:files:exportHtmlToPng", params),
    serveHtmlPreview: (filePath, projectRoot) =>
      ipcRenderer.invoke("veloom:files:serveHtmlPreview", filePath, projectRoot),
    readSpreadsheet: (filePath, projectRoot, target) =>
      ipcRenderer.invoke("veloom:files:readSpreadsheet", filePath, projectRoot, target),
    readOfficePreview: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:readOfficePreview", filePath, projectRoot),
    inspectZipEntries: (filePath: string, projectRoot: string) =>
      invokeContract("veloom:files:inspectZipEntries", filePath, projectRoot),
    extractZipToSubfolder: (filePath: string, projectRoot: string) =>
      invokeContract("veloom:files:extractZipToSubfolder", filePath, projectRoot),
    mergeFilesToPdf: (input) => invokeContract("veloom:files:mergeFilesToPdf", input),
    packCleanZip: (input) => invokeContract("veloom:files:packCleanZip", input),
    inspectPdf: (filePath: string, projectRoot: string) =>
      invokeContract("veloom:files:inspectPdf", filePath, projectRoot),
    editPdf: (input) => invokeContract("veloom:files:editPdf", input),
    editOffice: (input) => invokeContract("veloom:files:editOffice", input),
    generateOffice: (params) => ipcRenderer.invoke("veloom:files:generateOffice", params),
    exportMarkdownTableXlsx: (input) => invokeContract("veloom:files:exportMarkdownTableXlsx", input),
    watchFile: (filePath: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:watchFile", filePath, projectRoot),
    unwatchFile: (filePath?: string | null, projectRoot?: string | null) =>
      filePath !== undefined
        ? ipcRenderer.invoke("veloom:files:unwatchFile", filePath ?? null, projectRoot ?? null)
        : ipcRenderer.invoke("veloom:files:unwatchFile"),
    setActiveCanvas: (projectRoot: string, canvas: ActiveCanvasState | null) =>
      ipcRenderer.invoke("veloom:files:setActiveCanvas", projectRoot, canvas),
    listDrafts: (projectRoot: string) => ipcRenderer.invoke("veloom:files:listDrafts", projectRoot),
    applyDraft: (draftId: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:applyDraft", draftId, projectRoot),
    resolveDraft: (params: DraftResolutionInput) => ipcRenderer.invoke("veloom:files:resolveDraft", params),
    rejectDraft: (draftId: string, projectRoot: string) =>
      ipcRenderer.invoke("veloom:files:rejectDraft", draftId, projectRoot),
    pickExternalPaths: () => ipcRenderer.invoke("veloom:files:pickExternalPaths"),
    pickLocalAttachments: (projectRoot?: string | null) =>
      ipcRenderer.invoke("veloom:files:pickLocalAttachments", projectRoot ?? null),
    inspectLocalPaths: (rawPaths, projectRoot, purpose) =>
      inspectPathBatches(rawPaths, (batch) =>
        ipcRenderer.invoke("veloom:files:inspectLocalPaths", batch, projectRoot ?? null, purpose)
      ),
    resolveDroppedFiles: async (files: File[], projectRoot?: string | null, extraPaths?: string[]) => {
      const nativePathSet = new Set<string>();
      const extraPathSet = new Set<string>();
      const warnings: string[] = [];
      const fallbackImages: PromptAttachment[] = [];
      for (const raw of extraPaths ?? []) {
        if (typeof raw === "string" && raw.trim()) {
          extraPathSet.add(raw.trim());
        }
      }
      for (const file of Array.from(files ?? [])) {
        let hostPath = "";
        try {
          hostPath = webUtils.getPathForFile(file) || "";
        } catch {
          hostPath = "";
        }
        if (hostPath) {
          if (isTrustedGesturePath(hostPath)) {
            nativePathSet.add(hostPath);
            extraPathSet.delete(hostPath);
          } else {
            warnings.push(`已拒绝未通过原生拖放或粘贴授权的本机路径「${file.name || "文件"}」`);
          }
          continue;
        }
        if (file.type && /^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
          if (file.size > 15 * 1024 * 1024) {
            warnings.push(`图片 ${file.name || "粘贴的图片"} 超过 15 MB，已跳过`);
            continue;
          }
          const dataBase64 = await new Promise<string>((resolveBase64) => {
            const reader = new FileReader();
            reader.onload = () => {
              const s = typeof reader.result === "string" ? reader.result : "";
              const comma = s.indexOf(",");
              resolveBase64(comma >= 0 ? s.slice(comma + 1) : "");
            };
            reader.onerror = () => resolveBase64("");
            reader.readAsDataURL(file);
          });
          if (dataBase64) {
            fallbackImages.push({
              id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              kind: "image",
              name: file.name || "粘贴的图片.png",
              mimeType: file.type,
              size: file.size,
              dataBase64,
            });
          }
        } else if (nativePathSet.size === 0 && extraPathSet.size === 0) {
          warnings.push(`无法获取「${file.name || "文件"}」的本地路径，请从文件管理器重新拖入或使用“+”添加`);
        }
      }
      const attachments: PromptAttachment[] = [];
      const nativePaths = Array.from(nativePathSet);
      if (nativePaths.length > 0) {
        const inspectedNative = await inspectPathBatches(nativePaths, (batch) =>
          ipcRenderer.invoke("veloom:files:inspectNativeDrop", batch, projectRoot ?? null)
        );
        attachments.push(...inspectedNative.attachments);
        warnings.push(...inspectedNative.warnings);
      }
      const projectPaths = Array.from(extraPathSet);
      if (projectPaths.length > 0) {
        const inspectedProject = await api.files.inspectLocalPaths(projectPaths, projectRoot);
        attachments.push(...inspectedProject.attachments);
        warnings.push(...inspectedProject.warnings);
      }
      return {
        attachments: [...attachments, ...fallbackImages],
        warnings,
      };
    },
    searchContent: (projectRoot: string, query: string, opts) =>
      ipcRenderer.invoke("veloom:files:searchContent", projectRoot, query, opts ?? {}),
  },
  git: {
    status: (projectRoot: string) => ipcRenderer.invoke("veloom:git:status", projectRoot),
    diff: (projectRoot: string, relativePath: string, staged = false) =>
      ipcRenderer.invoke("veloom:git:diff", projectRoot, relativePath, staged),
    stage: (projectRoot: string, relativePath: string) =>
      ipcRenderer.invoke("veloom:git:stage", projectRoot, relativePath),
    unstage: (projectRoot: string, relativePath: string) =>
      ipcRenderer.invoke("veloom:git:unstage", projectRoot, relativePath),
    discard: (projectRoot: string, relativePath: string, isUntracked: boolean) =>
      ipcRenderer.invoke("veloom:git:discard", projectRoot, relativePath, isUntracked),
    commit: (projectRoot: string, message: string, stageAll = false) =>
      ipcRenderer.invoke("veloom:git:commit", projectRoot, message, stageAll),
    applyHunk: (projectRoot: string, hunkPatch: string, mode: "stage" | "unstage" | "discard") =>
      ipcRenderer.invoke("veloom:git:applyHunk", projectRoot, hunkPatch, mode),
  },
  terminal: {
    create: (projectRoot: string, cols = 80, rows = 24) =>
      ipcRenderer.invoke("veloom:terminal:create", projectRoot, cols, rows),
    attach: (id: string, ownerWindowId?: WorkbenchWindowId) =>
      ownerWindowId !== undefined
        ? invokeContract("veloom:terminal:attach", id, ownerWindowId)
        : invokeContract("veloom:terminal:attach", id),
    write: (id: string, data: string) => ipcRenderer.invoke("veloom:terminal:write", id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.invoke("veloom:terminal:resize", id, cols, rows),
    kill: (id: string) => ipcRenderer.invoke("veloom:terminal:kill", id),
    onEvent: (listener) => subscribePushEvent("veloom:terminal:event", listener),
  },
  schedules: {
    list: (projectId: string) => ipcRenderer.invoke("veloom:schedules:list", projectId),
    upsert: (input: ScheduledTaskInput) => ipcRenderer.invoke("veloom:schedules:upsert", input),
    toggle: (taskId: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:schedules:toggle", taskId, enabled),
    delete: (taskId: string) => ipcRenderer.invoke("veloom:schedules:delete", taskId),
    runNow: (taskId: string, retry?: ScheduledRunRetry) =>
      ipcRenderer.invoke("veloom:schedules:runNow", taskId, retry),
    cancelRun: (taskId: string) => ipcRenderer.invoke("veloom:schedules:cancelRun", taskId),
    previewCron: (expression: string) => ipcRenderer.invoke("veloom:schedules:previewCron", expression),
    listRuns: (taskId: string) => ipcRenderer.invoke("veloom:schedules:listRuns", taskId),
    listProjectRuns: (projectId: string) => ipcRenderer.invoke("veloom:schedules:listProjectRuns", projectId),
  },
  surface: {
    exportCalendarIcs: (input) => ipcRenderer.invoke("veloom:ext:exportCalendarIcs", input),
    promote: (input) => invokeContract("veloom:surface:promote", input),
    sendMail: (input) => invokeContract("veloom:surface:sendMail", input),
    createCalendarEvent: (input) => invokeContract("veloom:surface:createCalendarEvent", input),
    app: (html, options) => invokeContract("veloom:surface:app", html, options),
    state: (request) => invokeContract("veloom:surface:state", request),
  },
  sessions: {
    list: (projectId: string, query?: string) => ipcRenderer.invoke("veloom:sessions:list", projectId, query),
    create: (projectId: string, providerId: ProviderId, title?: string, mode?: "fresh") =>
      ipcRenderer.invoke("veloom:sessions:create", projectId, providerId, title, mode),
    delete: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:delete", sessionId),
    rename: (sessionId: string, title: string) =>
      ipcRenderer.invoke("veloom:sessions:rename", sessionId, title),
    setPinned: (sessionId: string, pinned: boolean) =>
      ipcRenderer.invoke("veloom:sessions:setPinned", sessionId, pinned),
    setArchived: (sessionId: string, archived: boolean) =>
      ipcRenderer.invoke("veloom:sessions:setArchived", sessionId, archived),
    moveToGroup: (sessionId: string, groupId: string | null) =>
      ipcRenderer.invoke("veloom:sessions:moveToGroup", sessionId, groupId),
    reorder: (projectId: string, sourceSessionId: string, targetSessionId: string) =>
      ipcRenderer.invoke("veloom:sessions:reorder", projectId, sourceSessionId, targetSessionId),
    getOrganization: (projectId: string) => ipcRenderer.invoke("veloom:sessions:getOrg", projectId),
    updateOrganization: (projectId: string, patch) =>
      ipcRenderer.invoke("veloom:sessions:updateOrg", projectId, patch),
    createGroup: (projectId: string, name: string) =>
      ipcRenderer.invoke("veloom:sessions:createGroup", projectId, name),
    renameGroup: (projectId: string, groupId: string, name: string) =>
      ipcRenderer.invoke("veloom:sessions:renameGroup", projectId, groupId, name),
    removeGroup: (projectId: string, groupId: string) =>
      ipcRenderer.invoke("veloom:sessions:removeGroup", projectId, groupId),
    updateConfig: (
      sessionId: string,
      patch: {
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
        modeId?: string | null;
        loomReferenceEnabled?: boolean;
        linkedActionId?: string | null;
      }
    ) => ipcRenderer.invoke("veloom:sessions:updateConfig", sessionId, patch),
    getMessagesSince: (sessionId: string, token: string | null) =>
      ipcRenderer.invoke("veloom:sessions:getMessagesSince", sessionId, token),
    getMessages: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:getMessages", sessionId),
    compact: (sessionId: string) => ipcRenderer.invoke("veloom:sessions:compact", sessionId),
    exportMarkdown: (params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) =>
      ipcRenderer.invoke("veloom:sessions:exportMarkdown", params),
    exportDocx: (params: { sessionId: string; messageId?: string; saveToSpace?: boolean }) =>
      ipcRenderer.invoke("veloom:sessions:exportDocx", params),
    forkFromMessage: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke("veloom:sessions:forkFromMessage", sessionId, messageId),
    listBranches: (sessionId: string) => invokeContract("veloom:sessions:listBranches", sessionId),
  },
  chat: {
    send: (
      sessionId: string,
      text: string,
      attachments?: PromptAttachment[],
      expected?: MatterTurnTarget,
      webSearch?: import("../../../packages/shared/src/WebSearchTypes.js").WebSearchTurnRequest,
      access?: import("@veloom/shared/TaskAccess.js").TaskAccess,
      turnFlags?: import("@veloom/shared/CoreTypes.js").ChatTurnFlags
    ) =>
      turnFlags !== undefined
        ? ipcRenderer.invoke(
            "veloom:chat:send",
            sessionId,
            text,
            attachments,
            expected,
            webSearch,
            access,
            turnFlags
          )
        : access
          ? ipcRenderer.invoke("veloom:chat:send", sessionId, text, attachments, expected, webSearch, access)
          : webSearch !== undefined
            ? ipcRenderer.invoke("veloom:chat:send", sessionId, text, attachments, expected, webSearch)
            : expected
              ? ipcRenderer.invoke("veloom:chat:send", sessionId, text, attachments, expected)
              : ipcRenderer.invoke("veloom:chat:send", sessionId, text, attachments),
    retryFromMessage: (
      sessionId: string,
      messageId: string,
      editedText?: string,
      expected?: MatterTurnTarget,
      access?: import("@veloom/shared/TaskAccess.js").RetryAccess
    ) =>
      access
        ? ipcRenderer.invoke(
            "veloom:chat:retryFromMessage",
            sessionId,
            messageId,
            editedText,
            expected,
            access
          )
        : expected
          ? ipcRenderer.invoke("veloom:chat:retryFromMessage", sessionId, messageId, editedText, expected)
          : ipcRenderer.invoke("veloom:chat:retryFromMessage", sessionId, messageId, editedText),
    previewModelRetry: (request) => invokeContract("veloom:chat:previewModelRetry", request),
    retryWithModel: (request) => invokeContract("veloom:chat:retryWithModel", request),
    rewindFiles: (request) => invokeContract("veloom:chat:rewindFiles", request),
    createContinuationSession: (request) => invokeContract("veloom:chat:createContinuationSession", request),
    cancel: (sessionId: string) => ipcRenderer.invoke("veloom:chat:cancel", sessionId),
    respondPermission: (requestId: string, optionId: string | null) =>
      ipcRenderer.invoke("veloom:chat:respondPermission", requestId, optionId),
    respondElicitation: (requestId, decision, sessionId) =>
      ipcRenderer.invoke("veloom:chat:respondElicitation", requestId, decision, sessionId),
    revokeTempAttachmentPaths: (paths) => invokeContract("veloom:chat:revokeTempAttachmentPaths", paths),
    onEvent: (listener) => subscribePushEvent("veloom:event", listener),
  },
  agent: {
    steer: (sessionId, text, attachments) =>
      attachments !== undefined
        ? invokeContract("veloom:agent:steer", sessionId, text, attachments)
        : invokeContract("veloom:agent:steer", sessionId, text),
    queueFollowup: (sessionId, text, attachments, replay) =>
      replay
        ? invokeContract("veloom:agent:queueFollowup", sessionId, text, attachments, replay)
        : attachments !== undefined
          ? invokeContract("veloom:agent:queueFollowup", sessionId, text, attachments)
          : invokeContract("veloom:agent:queueFollowup", sessionId, text),
    editQueued: (sessionId, itemId, text) =>
      invokeContract("veloom:agent:editQueued", sessionId, itemId, text),
    promoteQueued: (sessionId, itemId) => invokeContract("veloom:agent:promoteQueued", sessionId, itemId),
    removeQueued: (sessionId, itemId) => invokeContract("veloom:agent:removeQueued", sessionId, itemId),
    clearQueue: (sessionId) => invokeContract("veloom:agent:clearQueue", sessionId),
    getQueue: (sessionId) => invokeContract("veloom:agent:getQueue", sessionId),
    listInterrupted: () => invokeContract("veloom:agent:listInterrupted"),
    resumeInterrupted: (sessionId) => invokeContract("veloom:agent:resumeInterrupted", sessionId),
    dismissInterrupted: (sessionId) => invokeContract("veloom:agent:dismissInterrupted", sessionId),
    onInboxUpdated: (listener) => subscribePushEvent("veloom:agent:inboxUpdated", listener),
    onRecoveryUpdated: (listener) => subscribePushEvent("veloom:agent:recoveryUpdated", listener),
    getWorkflowState: (sessionId) => invokeContract("veloom:agent:getWorkflowState", sessionId),
    listSessionStatuses: () => invokeContract("veloom:agent:listSessionStatuses"),
    markSessionSeen: (sessionId) => invokeContract("veloom:agent:markSessionSeen", sessionId),
    answerQuestion: (sessionId, answer) => invokeContract("veloom:agent:answerQuestion", sessionId, answer),
    setPlanMode: (sessionId, enabled) => invokeContract("veloom:agent:setPlanMode", sessionId, enabled),
    resolvePlanReview: (sessionId, decision) =>
      invokeContract("veloom:agent:resolvePlanReview", sessionId, decision),
    resolveActionCard: (sessionId, cardId, resolution) =>
      invokeContract("veloom:agent:resolveActionCard", sessionId, cardId, resolution),
    onWorkflowUpdated: (listener) => subscribePushEvent("veloom:agent:workflowUpdated", listener),
    onSessionStatusesUpdated: (listener) =>
      subscribePushEvent("veloom:agent:sessionStatusesUpdated", listener),
    listJobs: (sessionId) =>
      sessionId !== undefined
        ? invokeContract("veloom:agent:listJobs", sessionId)
        : invokeContract("veloom:agent:listJobs"),
    getJobOutput: (jobId, offset, maxBytes) =>
      maxBytes !== undefined
        ? invokeContract("veloom:agent:getJobOutput", jobId, offset, maxBytes)
        : offset !== undefined
          ? invokeContract("veloom:agent:getJobOutput", jobId, offset)
          : invokeContract("veloom:agent:getJobOutput", jobId),
    killJob: (jobId) => invokeContract("veloom:agent:killJob", jobId),
    onJobsUpdated: (listener) => subscribePushEvent("veloom:agent:jobsUpdated", listener),
    createSidechat: (input) => invokeContract("veloom:agent:createSidechat", input),
    sendSidechatMessage: (sidechatId, text) =>
      invokeContract("veloom:agent:sendSidechatMessage", sidechatId, text),
    stopSidechat: (sidechatId) => invokeContract("veloom:agent:stopSidechat", sidechatId),
    listSidechats: (parentSessionId) => invokeContract("veloom:agent:listSidechats", parentSessionId),
    closeSidechat: (sidechatId) => invokeContract("veloom:agent:closeSidechat", sidechatId),
    onSidechatEvent: (listener) => subscribePushEvent("veloom:agent:sidechatEvent", listener),
    getTrajectory: (sessionId) => invokeContract("veloom:agent:getTrajectory", sessionId),
    listSubagents: (parentSessionId) => invokeContract("veloom:agent:listSubagents", parentSessionId),
    interruptSubagent: (agentId) => invokeContract("veloom:agent:interruptSubagent", agentId),
    sendSubagentMessage: (agentId, text) => invokeContract("veloom:agent:sendSubagentMessage", agentId, text),
    onSubagentsUpdated: (listener) => subscribePushEvent("veloom:agent:subagentsUpdated", listener),
    setTeamMode: (sessionId, enabled) => invokeContract("veloom:agent:setTeamMode", sessionId, enabled),
    getTeamBoard: (sessionId) => invokeContract("veloom:agent:getTeamBoard", sessionId),
    onTeamBoardUpdated: (listener) => subscribePushEvent("veloom:agent:teamBoardUpdated", listener),
    listSessionCandidates: (query, excludeSessionId) =>
      excludeSessionId !== undefined
        ? invokeContract("veloom:agent:listSessionCandidates", query, excludeSessionId)
        : query !== undefined
          ? invokeContract("veloom:agent:listSessionCandidates", query)
          : invokeContract("veloom:agent:listSessionCandidates"),
    getGoal: (sessionId) => invokeContract("veloom:agent:getGoal", sessionId),
    createGoal: (sessionId, objective, maxRounds) =>
      maxRounds !== undefined
        ? invokeContract("veloom:agent:createGoal", sessionId, objective, maxRounds)
        : invokeContract("veloom:agent:createGoal", sessionId, objective),
    updateGoal: (sessionId, patch) => invokeContract("veloom:agent:updateGoal", sessionId, patch),
    pauseGoal: (sessionId) => invokeContract("veloom:agent:pauseGoal", sessionId),
    resumeGoal: (sessionId) => invokeContract("veloom:agent:resumeGoal", sessionId),
    clearGoal: (sessionId) => invokeContract("veloom:agent:clearGoal", sessionId),
    onGoalUpdated: (listener) => subscribePushEvent("veloom:agent:goalUpdated", listener),
  },
  webSearch: {
    getConfig: () => invokeContract("veloom:webSearch:getConfig"),
    setConfig: (patch) => invokeContract("veloom:webSearch:setConfig", patch),
    testProvider: (input) => invokeContract("veloom:webSearch:testProvider", input),
    getStatus: (input) => invokeContract("veloom:webSearch:getStatus", input),
  },
  extensions: {
    listMcpServers: () => ipcRenderer.invoke("veloom:ext:listMcp"),
    upsertMcpServer: (server: Omit<McpServerConfig, "source">) =>
      ipcRenderer.invoke("veloom:ext:upsertMcp", server),
    deleteMcpServer: (id: string) => ipcRenderer.invoke("veloom:ext:deleteMcp", id),
    toggleMcpServer: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:ext:toggleMcp", id, enabled),
    testMcpServer: (id: string) => ipcRenderer.invoke("veloom:ext:testMcp", id),
    listPlugins: () => ipcRenderer.invoke("veloom:ext:listPlugins"),
    togglePlugin: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:ext:togglePlugin", id, enabled),
    updatePluginSetting: (id: string, key: string, value: string) =>
      ipcRenderer.invoke("veloom:ext:updatePluginSetting", id, key, value),
    importSmartPluginFolder: () => ipcRenderer.invoke("veloom:ext:importSmartPlugin"),
    createCliPlugin: (input) => ipcRenderer.invoke("veloom:ext:createCliPlugin", input),
    deletePlugin: (id: string) => ipcRenderer.invoke("veloom:ext:deletePlugin", id),
    probeCli: (command: string, versionArgs?: string[], autoPluginId?: string) =>
      ipcRenderer.invoke("veloom:ext:probeCli", command, versionArgs, autoPluginId),
    revealExtensionPath: (targetPath: string) =>
      ipcRenderer.invoke("veloom:ext:revealExtensionPath", targetPath),
    listSkills: (projectPath?: string) => ipcRenderer.invoke("veloom:ext:listSkills", projectPath),
    importSkillFolder: () => ipcRenderer.invoke("veloom:ext:importSkill"),
    listPersonalSkills: () => ipcRenderer.invoke("veloom:ext:listPersonalSkills"),
    readPersonalSkill: (id: string) => ipcRenderer.invoke("veloom:ext:readPersonalSkill", id),
    savePersonalSkill: (input) => ipcRenderer.invoke("veloom:ext:savePersonalSkill", input),
    resolvePersonalSkillReview: (requestId, decision) =>
      ipcRenderer.invoke("veloom:ext:resolvePersonalSkillReview", requestId, decision),
    togglePersonalSkill: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:ext:togglePersonalSkill", id, enabled),
    approveRestoredPersonalSkill: (id: string) =>
      ipcRenderer.invoke("veloom:ext:approveRestoredPersonalSkill", id),
    removePersonalSkill: (id: string) => ipcRenderer.invoke("veloom:ext:removePersonalSkill", id),
    listMarketplace: (opts) => ipcRenderer.invoke("veloom:ext:listMarketplace", opts),
    loadMoreMarketplace: (input) => ipcRenderer.invoke("veloom:ext:loadMoreMarketplace", input),
    listMarketplaceSources: () => ipcRenderer.invoke("veloom:ext:listMarketplaceSources"),
    addMarketplaceSource: (input) => ipcRenderer.invoke("veloom:ext:addMarketplaceSource", input),
    toggleMarketplaceSource: (id: string, enabled: boolean) =>
      ipcRenderer.invoke("veloom:ext:toggleMarketplaceSource", id, enabled),
    removeMarketplaceSource: (id: string) => ipcRenderer.invoke("veloom:ext:removeMarketplaceSource", id),
    installMarketplaceItem: ({ id, sourceId }) =>
      ipcRenderer.invoke("veloom:ext:installMarketplaceItem", { id, sourceId }),
    installAntigravityPlugin: (target: string) =>
      ipcRenderer.invoke("veloom:ext:installAntigravityPlugin", target),
    uninstallExternalPlugin: (input) => ipcRenderer.invoke("veloom:ext:uninstallExternalPlugin", input),
    toggleExternalPlugin: (input) => ipcRenderer.invoke("veloom:ext:toggleExternalPlugin", input),
    probePluginAuth: (input) => ipcRenderer.invoke("veloom:ext:probePluginAuth", input),
    openPluginAuthWindow: (input) => ipcRenderer.invoke("veloom:ext:openPluginAuthWindow", input),
    clearMcpAuthToken: (mcpServerId: string) =>
      ipcRenderer.invoke("veloom:ext:clearMcpAuthToken", mcpServerId),
    importLocalCliTokenToMcp: (mcpServerId: string) =>
      ipcRenderer.invoke("veloom:ext:importLocalCliTokenToMcp", mcpServerId),
    listMailAccounts: () => ipcRenderer.invoke("veloom:ext:listMailAccounts"),
    upsertMailAccount: (input) => ipcRenderer.invoke("veloom:ext:upsertMailAccount", input),
    deleteMailAccount: (id: string) => ipcRenderer.invoke("veloom:ext:deleteMailAccount", id),
    testMailAccount: (input) => ipcRenderer.invoke("veloom:ext:testMailAccount", input),
    startMailOAuthLogin: (input) => ipcRenderer.invoke("veloom:ext:startMailOAuthLogin", input),
    revokeMailOAuth: (id: string) => ipcRenderer.invoke("veloom:ext:revokeMailOAuth", id),
    probePluginSettingOptions: (input) => ipcRenderer.invoke("veloom:ext:probePluginSettingOptions", input),
    listCalendarFeeds: () => ipcRenderer.invoke("veloom:ext:listCalendarFeeds"),
    upsertCalendarFeed: (input) => ipcRenderer.invoke("veloom:ext:upsertCalendarFeed", input),
    deleteCalendarFeed: (id: string) => ipcRenderer.invoke("veloom:ext:deleteCalendarFeed", id),
    testCalendarFeed: (input) => ipcRenderer.invoke("veloom:ext:testCalendarFeed", input),
    listMacCalendars: () => ipcRenderer.invoke("veloom:ext:listMacCalendars"),
    exportCalendarIcs: (input) => ipcRenderer.invoke("veloom:ext:exportCalendarIcs", input),
    pickCalendarIcsFile: () => ipcRenderer.invoke("veloom:ext:pickCalendarIcsFile"),
  },
  settings: {
    getPermissionPolicy: () => ipcRenderer.invoke("veloom:settings:getPermissionPolicy"),
    setPermissionPolicy: (policy: Partial<PermissionPolicy>) =>
      ipcRenderer.invoke("veloom:settings:setPermissionPolicy", policy),
    clearSessionApprovals: () => ipcRenderer.invoke("veloom:settings:clearSessionApprovals"),
    getPreferences: () => ipcRenderer.invoke("veloom:settings:getPreferences"),
    setPreferences: (patch: AppPreferencesPatch) =>
      ipcRenderer.invoke("veloom:settings:setPreferences", patch),
    pickCliExecutable: () => ipcRenderer.invoke("veloom:settings:pickCliExecutable"),
    pickDirectory: (title?: string) => ipcRenderer.invoke("veloom:settings:pickDirectory", title),
    setThemeSource: (theme: ThemePreference) => ipcRenderer.invoke("veloom:settings:setThemeSource", theme),
    openDataDir: () => ipcRenderer.invoke("veloom:settings:openDataDir"),
    openBackupDir: () => ipcRenderer.invoke("veloom:settings:openBackupDir"),
    pickBackupDir: (options?: { projectId?: string }) =>
      ipcRenderer.invoke("veloom:settings:pickBackupDir", options),
    listBackups: (options?: { projectId?: string | null }) =>
      ipcRenderer.invoke("veloom:settings:listBackups", options),
    inspectBackup: (filePath?: string) => ipcRenderer.invoke("veloom:settings:inspectBackup", filePath),
    exportBackup: (options?: import("@veloom/shared/Types.js").BackupExportOptions) =>
      ipcRenderer.invoke("veloom:settings:exportBackup", options),
    restoreBackup: (options?: import("@veloom/shared/Types.js").BackupRestoreOptions) =>
      ipcRenderer.invoke("veloom:settings:restoreBackup", options),
    exportDiagnostics: () => ipcRenderer.invoke("veloom:settings:exportDiagnostics"),
    getRuntimeEnvCheck: () => ipcRenderer.invoke("veloom:settings:getRuntimeEnvCheck"),
    getStorageBreakdown: () => ipcRenderer.invoke("veloom:settings:getStorageBreakdown"),
    cleanupStorage: () => ipcRenderer.invoke("veloom:settings:cleanupStorage"),
    runAutoBackupNow: () => ipcRenderer.invoke("veloom:settings:runAutoBackupNow"),
    getBudgetStatus: () => ipcRenderer.invoke("veloom:settings:getBudgetStatus"),
    listEgressLedger: (options?: { sessionId?: string | null; limit?: number }) =>
      ipcRenderer.invoke("veloom:security:listEgressLedger", options),
    getUpdaterStatus: () => ipcRenderer.invoke("veloom:updater:getStatus"),
    checkForUpdates: () => ipcRenderer.invoke("veloom:updater:check"),
    downloadUpdate: () => ipcRenderer.invoke("veloom:updater:download"),
    onLocaleChanged: (listener) => subscribePushEvent("veloom:settings:localeChanged", listener),
  },
  usage: {
    getStats: (range: UsageRange, projectId?: string | null) =>
      ipcRenderer.invoke("veloom:usage:getStats", range, projectId ?? null),
    probeOfficialClis: () => ipcRenderer.invoke("veloom:usage:probeOfficialClis"),
  },
  search: {
    cancelGlobal: () => ipcRenderer.invoke("veloom:search:cancelGlobal"),
    global: (projectId: string | null, query: string) =>
      ipcRenderer.invoke("veloom:search:global", projectId, query),
  },
  loom2: {
    core: {
      overview: () => ipcRenderer.invoke("veloom:core:overview"),
      lite: (request) => ipcRenderer.invoke("veloom:core:lite", request),
      setEnabled: (enabled) => ipcRenderer.invoke("veloom:core:setEnabled", enabled),
      configure: (...args) => ipcRenderer.invoke("veloom:core:configure", ...args),
      run: () => ipcRenderer.invoke("veloom:core:run"),
      retry: (sources) => ipcRenderer.invoke("veloom:core:retry", sources),
      inspectConnector: (instance) => ipcRenderer.invoke("veloom:core:inspectConnector", instance),
      clearSource: (source, revision) => ipcRenderer.invoke("veloom:core:clearSource", source, revision),
      resetSourceClear: (source, revision) =>
        ipcRenderer.invoke("veloom:core:resetSourceClear", source, revision),
      deliveryBatch: (input) => ipcRenderer.invoke("veloom:core:deliveryBatch", input),
      deliveryIssue: (input) => ipcRenderer.invoke("veloom:core:deliveryIssue", input),
      deliveryList: () => ipcRenderer.invoke("veloom:core:deliveryList"),
      deliveryVerify: (ticket) => ipcRenderer.invoke("veloom:core:deliveryVerify", ticket),
      deliveryRevoke: (ticket) => ipcRenderer.invoke("veloom:core:deliveryRevoke", ticket),
      deliveryReview: (item) => ipcRenderer.invoke("veloom:core:deliveryReview", item),
      cancel: () => ipcRenderer.invoke("veloom:core:cancel"),
      controlBackground: (action) => ipcRenderer.invoke("veloom:core:controlBackground", action),
      saveQuote: (input) => ipcRenderer.invoke("veloom:core:saveQuote", input),
      previewBriefExport: (input) => ipcRenderer.invoke("veloom:core:previewBriefExport", input),
      exportBrief: (input) => ipcRenderer.invoke("veloom:core:exportBrief", input),
    },
    createManualTodo: (input) => ipcRenderer.invoke("veloom:core:manual", { ...input, op: "create" }),
    listAttachableFiles: (domain?: "work" | "personal") =>
      ipcRenderer.invoke("veloom:core:listAttachableFiles", domain),
    onUpdated: (listener: (payload: { projectId: string; reason: string }) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: { projectId: string; reason: string }) =>
        listener(payload);
      ipcRenderer.on("veloom:loom2:updated", wrapped);
      return () => ipcRenderer.off("veloom:loom2:updated", wrapped);
    },
    onProgress: (
      listener: (progress: import("../../../packages/shared/src/LoomCoreTypes.js").CoreProgress) => void
    ) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        progress: import("../../../packages/shared/src/LoomCoreTypes.js").CoreProgress
      ) => listener(progress);
      ipcRenderer.on("veloom:core:progress", wrapped);
      return () => ipcRenderer.off("veloom:core:progress", wrapped);
    },
    onTrayNavigate: (listener) => subscribePushEvent("veloom:tray:navigate", listener),
  },
  loomiPopup: {
    getReplication: (scope) => invokeContract("veloom:loomi:getReplication", scope),
    controlReplication: (sessionId, action) =>
      invokeContract("veloom:loomi:controlReplication", sessionId, action),
    onReplicationChanged: (listener) => subscribePushEvent("veloom:loomi:replicationChanged", listener),
    hide: () => invokeContract("veloom:loomi:hide"),
    setPinned: (pinned) => invokeContract("veloom:loomi:setPinned", pinned),
    context: () => invokeContract("veloom:loomi:context"),
    chat: (text, domain, options) => invokeContract("veloom:loomi:chat", text, domain, options),
    stop: (requestId) => invokeContract("veloom:loomi:stop", requestId),
    createTodo: (input) => invokeContract("veloom:loomi:createTodo", input),
    open: (target) => invokeContract("veloom:loomi:open", target),
    respondPermission: (requestId, optionId, sessionId) =>
      invokeContract("veloom:loomi:respondPermission", requestId, optionId, sessionId),
    respondElicitation: (requestId, decision, sessionId) =>
      invokeContract("veloom:loomi:respondElicitation", requestId, decision, sessionId),
    inspectReplication: (paths, projectId, purpose) =>
      inspectPathBatches(paths, (batch) =>
        invokeContract("veloom:loomi:inspectReplication", batch, projectId, purpose)
      ),
    listProjectFiles: () => invokeContract("veloom:loomi:listProjectFiles"),
    onEvent: (listener) => subscribePushEvent("veloom:event", listener),
    onExternalSelection: (listener) => subscribePushEvent("veloom:loomi:externalSelection", listener),
    onLocaleChanged: (listener) => subscribePushEvent("veloom:settings:localeChanged", listener),
  },
  quickInbox: {
    setActiveProject: (projectId: string | null) =>
      ipcRenderer.invoke("veloom:quickInbox:setActiveProject", projectId),
    pickFiles: () => ipcRenderer.invoke("veloom:quickInbox:pickFiles"),
    getDroppedFilePaths: (files: File[]) => {
      const paths: string[] = [];
      for (const file of Array.from(files ?? [])) {
        try {
          const p = webUtils.getPathForFile(file);
          if (p && isTrustedGesturePath(p)) paths.push(p);
        } catch {
          // ignore non-host file
        }
      }
      for (let start = 0; start < paths.length; start += 64)
        void invokeContract("veloom:loomi:drop", paths.slice(start, start + 64)).catch(() => {});
      return paths;
    },
    submit: (input) => ipcRenderer.invoke("veloom:quickInbox:submit", input),
    listDays: (projectId?: string) => ipcRenderer.invoke("veloom:quickInbox:listDays", projectId),
    readDay: (projectId: string, date: string) =>
      ipcRenderer.invoke("veloom:quickInbox:readDay", projectId, date),
    revealLocalPath: (projectId: string, targetPath: string, date?: string) =>
      ipcRenderer.invoke("veloom:quickInbox:revealLocalPath", projectId, targetPath, date),
    promoteDayToProject: (projectId, date, selection) =>
      ipcRenderer.invoke("veloom:quickInbox:promoteDayToProject", projectId, date, selection),
  },
  speech: {
    getStatus: () => ipcRenderer.invoke("veloom:speech:getStatus"),
    install: (source, modelTier) => ipcRenderer.invoke("veloom:speech:install", source, modelTier),
    cancelInstall: () => ipcRenderer.invoke("veloom:speech:cancelInstall"),
    uninstall: () => ipcRenderer.invoke("veloom:speech:uninstall"),
    checkMicPermission: (request = false) => ipcRenderer.invoke("veloom:speech:checkMicPermission", request),
    startSession: (input) => ipcRenderer.invoke("veloom:speech:startSession", input),
    pushAudioChunk: (sessionId, pcm16Base64) =>
      ipcRenderer.invoke("veloom:speech:pushAudioChunk", sessionId, pcm16Base64),
    stopSession: (sessionId) => ipcRenderer.invoke("veloom:speech:stopSession", sessionId),
    cancelSession: (sessionId) => ipcRenderer.invoke("veloom:speech:cancelSession", sessionId),
    openSettings: () => ipcRenderer.invoke("veloom:speech:openSettings"),
    cancelFileTranscribe: (jobId) => invokeContract("veloom:speech:cancelFileTranscribe", jobId),
    transcribeWorkspaceMedia: (input) => invokeContract("veloom:speech:transcribeWorkspaceMedia", input),
    ingestDocToLoomi: (input) => invokeContract("veloom:speech:ingestDocToLoomi", input),
    onInstallProgress: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        progress: import("../../../packages/shared/src/Types.js").SpeechInstallProgress
      ) => listener(progress);
      ipcRenderer.on("veloom:speech:installProgress", wrapped);
      return () => ipcRenderer.off("veloom:speech:installProgress", wrapped);
    },
    onSessionEvent: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        event: import("../../../packages/shared/src/Types.js").SpeechSessionEvent
      ) => listener(event);
      ipcRenderer.on("veloom:speech:event", wrapped);
      return () => ipcRenderer.off("veloom:speech:event", wrapped);
    },
    onFileTranscribeProgress: (listener) =>
      subscribePushEvent("veloom:speech:fileTranscribeProgress", listener),
  },
  portableRuntime: {
    getStatus: () => invokeContract("veloom:runtime:getStatus"),
    install: (source) => invokeContract("veloom:runtime:install", source),
    cancelInstall: () => invokeContract("veloom:runtime:cancelInstall"),
    uninstall: () => invokeContract("veloom:runtime:uninstall"),
    onInstallProgress: (listener) => subscribePushEvent("veloom:runtime:installProgress", listener),
  },
  browserBridge: {
    getState: () => invokeContract("veloom:browserBridge:getState"),
    pause: () => invokeContract("veloom:browserBridge:pause"),
    resume: () => invokeContract("veloom:browserBridge:resume"),
    cancel: () => invokeContract("veloom:browserBridge:cancel"),
    onStateChange: (listener) => subscribePushEvent("veloom:browserBridge:state", listener),
  },
  computerUse: {
    getStatus: () => invokeContract("veloom:cua:getStatus"),
    installRuntime: () => invokeContract("veloom:cua:installRuntime"),
    openPermissionSettings: (kind) => invokeContract("veloom:cua:openPermissionSettings", kind),
    revealHelper: () => invokeContract("veloom:cua:revealHelper"),
    setRoutePolicy: (routePolicy) => invokeContract("veloom:cua:setRoutePolicy", routePolicy),
    removeAppRule: (appKey) => invokeContract("veloom:cua:removeAppRule", appKey),
    emergencyStop: () => invokeContract("veloom:cua:emergencyStop"),
    getMonitorSnapshot: () => invokeContract("veloom:cua:getMonitorSnapshot"),
    bringWindowToFront: (input) => invokeContract("veloom:cua:bringWindowToFront", input),
    setOverlayVisible: (visible) => invokeContract("veloom:cua:setOverlayVisible", visible),
    dismissMonitor: () => invokeContract("veloom:cua:dismissMonitor"),
    onMonitorSnapshot: (listener) => subscribePushEvent("veloom:cua:monitor", listener),
  },
  workbench: {
    getState: (windowId?: WorkbenchWindowId) =>
      windowId !== undefined
        ? invokeContract("veloom:workbench:getState", windowId)
        : invokeContract("veloom:workbench:getState"),
    syncMainGroup: (snapshot) => invokeContract("veloom:workbench:syncMainGroup", snapshot),
    detachTabs: (request) => invokeContract("veloom:workbench:detachTabs", request),
    mergeTabs: (request) => invokeContract("veloom:workbench:mergeTabs", request),
    dockWindow: (request) => invokeContract("veloom:workbench:dockWindow", request),
    closeEmptyWindow: (request) => invokeContract("veloom:workbench:closeEmptyWindow", request),
    openFileInDetachedWindow: (request) =>
      invokeContract("veloom:workbench:openFileInDetachedWindow", request),
    findDetachedFile: (request) => invokeContract("veloom:workbench:findDetachedFile", request),
    consumeTransfer: (tabId) => invokeContract("veloom:workbench:consumeTransfer", tabId),
    forwardToMainChat: (payload) => invokeContract("veloom:workbench:forwardToMainChat", payload),
    reportDropZones: (payload) => invokeContract("veloom:workbench:reportDropZones", payload),
    dragStart: (request) => invokeContract("veloom:workbench:dragStart", request),
    dragMove: (request) => invokeContract("veloom:workbench:dragMove", request),
    dragEnd: (request) => invokeContract("veloom:workbench:dragEnd", request),
    moveWindow: (request) => invokeContract("veloom:workbench:moveWindow", request),
    toggleMaximizeWindow: (request) => invokeContract("veloom:workbench:toggleMaximizeWindow", request),
    requestCloseWindow: (request) => invokeContract("veloom:workbench:requestCloseWindow", request),
    restoreLayout: (layout) =>
      layout !== undefined
        ? invokeContract("veloom:workbench:restoreLayout", layout)
        : invokeContract("veloom:workbench:restoreLayout"),
    listWindows: () => invokeContract("veloom:workbench:listWindows"),
    onStateUpdated: (listener) => subscribePushEvent("veloom:workbench:stateUpdated", listener),
    onDropTargetUpdated: (listener) => subscribePushEvent("veloom:workbench:dropTargetUpdated", listener),
    onForwardedToMainChat: (listener) => subscribePushEvent("veloom:workbench:forwardedToMainChat", listener),
    onWindowCommand: (listener) => subscribePushEvent("veloom:workbench:windowCommand", listener),
  },
  diagnostics: {
    reportRendererError: (payload) => ipcRenderer.invoke("veloom:diagnostics:reportRendererError", payload),
  },
};

const popup = process.argv.includes("--veloom-loomi-popup");
const workbenchWindow = process.argv.includes(WORKBENCH_WINDOW_ARG_FLAG);
const { pickFiles, submit, getDroppedFilePaths } = api.quickInbox;
const { getStatus: getWebSearchStatus } = api.webSearch;

contextBridge.exposeInMainWorld(
  "veloom",
  popup
    ? {
        loomiPopup: api.loomiPopup,
        extensions: { resolvePersonalSkillReview: api.extensions.resolvePersonalSkillReview },
        webSearch: {
          getStatus: getWebSearchStatus,
        },
        surface: {
          app: api.surface.app,
          state: api.surface.state,
          sendMail: api.surface.sendMail,
          createCalendarEvent: api.surface.createCalendarEvent,
          exportCalendarIcs: api.surface.exportCalendarIcs,
        },
        quickInbox: { pickFiles, submit, getDroppedFilePaths },
        speech: api.speech,
        files: { openExternalUrl: api.files.openExternalUrl },
        chat: { revokeTempAttachmentPaths: api.chat.revokeTempAttachmentPaths },
        diagnostics: api.diagnostics,
      }
    : workbenchWindow
      ? buildDetachedWorkbenchApi(api)
      : api
);
