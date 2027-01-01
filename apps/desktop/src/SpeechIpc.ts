import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import type {
  IngestMarkdownToLoomiInput,
  SpeechDownloadSource,
  SpeechInstallProgress,
  SpeechMicrophonePermission,
  SpeechModelTier,
  SpeechSessionEvent,
  SpeechStartSessionInput,
  TranscribeWorkspaceMediaInput,
} from "@veloom/shared";
import type { VeloomPushEventMap } from "@veloom/shared/IpcContract.js";
import { isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { session, systemPreferences } from "electron";
import { z } from "zod";
import { assertInsideProject, electronFetch, type MainRuntime, registeredRoot } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { sendAppNavigate } from "./MainWindow.js";
import {
  ingestMarkdownRecordToLoomi,
  type MediaTranscriptHost,
  transcribeWorkspaceMediaToMarkdown,
} from "./MediaTranscriptIngest.js";
import {
  assertDetachedWindowProjectRoot,
  createScopedIpcRegistrar,
  resolveIpcSenderWindowId,
} from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { SPEECH_EVENT_CANCELLED_PREFIX, SpeechService } from "./SpeechService.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

const loomiSpeechCleanupByRuntime = new WeakMap<MainRuntime, () => Promise<void>>();
const speechEventObserverByRuntime = new WeakMap<MainRuntime, (event: SpeechSessionEvent) => void>();
const sessionOwnerByRuntime = new WeakMap<MainRuntime, Map<string, number>>();

function getSessionOwnerMap(rt: MainRuntime): Map<string, number> {
  let map = sessionOwnerByRuntime.get(rt);
  if (!map) {
    map = new Map<string, number>();
    sessionOwnerByRuntime.set(rt, map);
  }
  return map;
}

function findWindowByWebContentsId(
  rt: MainRuntime,
  webContentsId: number | undefined
): Electron.BrowserWindow | null {
  if (webContentsId === undefined) return null;
  if (rt.mainWindow && !rt.mainWindow.isDestroyed() && rt.mainWindow.webContents.id === webContentsId) {
    return rt.mainWindow;
  }
  if (rt.loomiPopup && !rt.loomiPopup.isDestroyed() && rt.loomiPopup.webContents.id === webContentsId) {
    return rt.loomiPopup;
  }
  for (const win of rt.workbenchHub?.getDetachedBrowserWindows?.() ?? []) {
    if (!win.isDestroyed() && win.webContents.id === webContentsId) return win;
  }
  return null;
}

function isTerminalSpeechEvent(event: SpeechSessionEvent): boolean {
  return (
    event.type === "final" ||
    event.type === "error" ||
    (event.type === "status" && event.message.startsWith(SPEECH_EVENT_CANCELLED_PREFIX))
  );
}

async function isSpeechProjectLocalOnly(
  rt: MainRuntime,
  projectId: string | null | undefined
): Promise<boolean> {
  if (!projectId) return false;
  if (isPrivacyModeEnabled(rt.cachedPreferences)) {
    return hasLocalOnlyTurnMaterial(rt, projectId, []);
  }
  const overview = await rt.loomCore?.overview?.().catch(() => null);
  return Boolean(
    overview?.options?.sources?.some(
      (s) => s.category === "workspace" && s.account === projectId && s.localOnly
    )
  );
}

export async function cancelLoomiPopupSpeechSession(rt: MainRuntime): Promise<void> {
  const cleanup = loomiSpeechCleanupByRuntime.get(rt);
  if (cleanup) {
    await cleanup();
    return;
  }
  rt.loomiPopupRecording = false;
}

export async function validateSpeechRecordAudioTarget(
  rt: MainRuntime,
  input: { projectRoot?: string | null; recordAudioPath: string }
): Promise<{ ok: true; projectRoot: string; recordAudioPath: string } | { ok: false; error: string }> {
  if (!input.projectRoot) {
    return { ok: false, error: "保存录音文件需要指定已注册的项目根目录。" };
  }
  const verifiedRoot = registeredRoot(rt, input.projectRoot);
  const safeTarget = await assertInsideProject(rt, input.recordAudioPath, verifiedRoot, true);
  if (extname(safeTarget).toLowerCase() !== ".wav") {
    return { ok: false, error: "录音落盘文件仅允许使用 .wav 扩展名。" };
  }
  const permissionPolicy = await rt.configStore.getPermissionPolicy().catch(() => null);
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: safeTarget,
    dataDir: rt.dataDir,
    allowedDataSubdirs: [verifiedRoot],
    protectedFilePatterns: permissionPolicy?.protectedFilePatterns,
  });
  if (blocked.blocked) {
    return { ok: false, error: `禁止向受保护路径写入录音文件（${blocked.reason}）。` };
  }
  return { ok: true, projectRoot: verifiedRoot, recordAudioPath: safeTarget };
}

function broadcastSpeechChannel<
  C extends "veloom:speech:installProgress" | "veloom:speech:event" | "veloom:speech:fileTranscribeProgress",
>(rt: MainRuntime, channel: C, payload: VeloomPushEventMap[C]): void {
  sendTypedRendererEvent(rt.mainWindow, channel, payload);
  sendTypedRendererEvent(rt.loomiPopup, channel, payload);
  const detachedWindows = rt.workbenchHub?.getDetachedBrowserWindows?.() ?? [];
  for (const win of detachedWindows) {
    sendTypedRendererEvent(win, channel, payload);
  }
}

function createMediaTranscriptHost(rt: MainRuntime): MediaTranscriptHost {
  return {
    dataDir: rt.dataDir,
    resolveProjectFile: async (projectRoot, filePath, allowMissing) => {
      const verifiedRoot = registeredRoot(rt, projectRoot);
      const safePath = await assertInsideProject(rt, filePath, verifiedRoot, allowMissing);
      return { verifiedRoot, safePath };
    },
    getProtectedFilePatterns: async () =>
      (await rt.configStore.getPermissionPolicy().catch(() => null))?.protectedFilePatterns,
    listProjects: () => rt.db.listProjects().map((p) => ({ id: p.id, path: p.path, name: p.name })),
    transcribeAudioFile: (filePath, opts) => rt.speechService.transcribeAudioFile(filePath, opts),
    getLoomOverview: async () => {
      const state = await rt.loomCore.overview().catch(() => null);
      if (!state) return null;
      return {
        enabled: Boolean(state.options?.enabled),
        options: state.options,
      };
    },
    isCloudSpeechEngine: () => rt.cachedPreferences.speech?.engine === "cloud_api",
    isProjectLocalOnly: (projectId) => isSpeechProjectLocalOnly(rt, projectId),
    notifyWorkspaceChanged: async (projectId, filePath) => {
      rt.loomCore.workspaceSaved(filePath);
      await rt.loomCore.sourceChanged("workspace", projectId).catch(() => {});
    },
    notifyCaptureSaved: (domain, entryId) => {
      rt.loomCore.captureSaved(domain, entryId);
    },
  };
}

async function resolveMicPermission(request: boolean): Promise<{
  status: SpeechMicrophonePermission;
  granted: boolean;
}> {
  if (process.platform === "darwin") {
    const current = systemPreferences.getMediaAccessStatus("microphone") as SpeechMicrophonePermission;
    if (current === "granted") return { status: "granted", granted: true };
    if (request && current === "not-determined") {
      const granted = await systemPreferences.askForMediaAccess("microphone").catch(() => false);
      const next = systemPreferences.getMediaAccessStatus("microphone") as SpeechMicrophonePermission;
      return { status: next, granted: granted || next === "granted" };
    }
    return { status: current, granted: false };
  }
  return { status: "granted", granted: true };
}

export function createSpeechService(rt: MainRuntime): SpeechService {
  return new SpeechService({
    appRoot: rt.appRoot,
    dataDir: rt.dataDir,
    glossary: () => rt.loomCore.glossary(),
    fetchImpl: electronFetch,
    getPreferences: () =>
      rt.cachedPreferences.speech ?? {
        engine: "local_sensevoice",
        downloadSource: "auto",
        language: "auto",
        inputDeviceId: null,
        cloudProfileId: null,
        cloudModel: "",
        injectLoomGlossary: true,
      },
    listApiProfiles: () => rt.configStore.listApiProfiles(),
    emitInstallProgress: (progress: SpeechInstallProgress) =>
      broadcastSpeechChannel(rt, "veloom:speech:installProgress", progress),
    emitSessionEvent: (event: SpeechSessionEvent) => {
      speechEventObserverByRuntime.get(rt)?.(event);
      const owners = getSessionOwnerMap(rt);
      const ownerId = owners.get(event.sessionId);
      const ownerWin = findWindowByWebContentsId(rt, ownerId);
      if (ownerWin) {
        sendTypedRendererEvent(ownerWin, "veloom:speech:event", event);
      }
      if (isTerminalSpeechEvent(event)) {
        owners.delete(event.sessionId);
      }
    },
  });
}

export function registerSpeechIpc(rt: MainRuntime): void {
  const isTrustedHostWebContents = (webContents: Electron.WebContents | null): boolean => {
    if (!webContents) return false;
    const isMain = Boolean(
      rt.mainWindow && !rt.mainWindow.isDestroyed() && webContents.id === rt.mainWindow.webContents.id
    );
    const isLoomi = Boolean(
      rt.loomiPopup && !rt.loomiPopup.isDestroyed() && webContents.id === rt.loomiPopup.webContents.id
    );
    const isDetachedWorkbench = Boolean(
      rt.workbenchHub
        ?.getDetachedBrowserWindows?.()
        .some((win) => !win.isDestroyed() && win.webContents.id === webContents.id)
    );
    return isMain || isLoomi || isDetachedWorkbench;
  };
  const ALLOWED_HOST_PERMISSIONS = new Set(["media", "clipboard-read", "clipboard-sanitized-write"]);

  // Grant microphone ("media") & clipboard permissions strictly to Veloom's trusted host main frames (never subframes/webviews)
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    callback(
      isMainFrame && isTrustedHostWebContents(webContents) && ALLOWED_HOST_PERMISSIONS.has(permission)
    );
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    return isMainFrame && isTrustedHostWebContents(webContents) && ALLOWED_HOST_PERMISSIONS.has(permission);
  });
  session.defaultSession.setDevicePermissionHandler(() => false);

  let activeLoomiSessionId: string | null = null;
  let loomiPromptingMic = false;
  let loomiStarting = false;
  let loomiStartEpoch = 0;
  const syncLoomiRecordingFlag = () => {
    rt.loomiPopupRecording = Boolean(activeLoomiSessionId || loomiPromptingMic || loomiStarting);
  };
  const cancelActiveLoomiSpeech = async () => {
    loomiStartEpoch += 1;
    loomiStarting = false;
    loomiPromptingMic = false;
    const sid = activeLoomiSessionId;
    activeLoomiSessionId = null;
    syncLoomiRecordingFlag();
    if (sid) {
      await rt.speechService.cancelSession(sid, "external").catch(() => {});
    }
  };
  loomiSpeechCleanupByRuntime.set(rt, cancelActiveLoomiSpeech);
  speechEventObserverByRuntime.set(rt, (event) => {
    if (!activeLoomiSessionId || event.sessionId !== activeLoomiSessionId) return;
    const isTerminal =
      event.type === "final" ||
      event.type === "error" ||
      (event.type === "status" && event.message.startsWith(SPEECH_EVENT_CANCELLED_PREFIX));
    if (isTerminal) {
      activeLoomiSessionId = null;
      syncLoomiRecordingFlag();
    }
  });

  const handleMain = createScopedIpcRegistrar(rt, "main-only");
  const handleMainOrWorkbench = createScopedIpcRegistrar(rt, "main-or-workbench");
  const handleShared = createScopedIpcRegistrar(rt, "all-windows");
  const sessionIdArg = z.tuple([z.string().min(1)]);

  handleShared("veloom:speech:getStatus", () => rt.speechService.getStatus());

  handleMain("veloom:speech:install", (_e, source?: SpeechDownloadSource, modelTier?: SpeechModelTier) =>
    rt.speechService.install(source, modelTier)
  );

  handleMain("veloom:speech:cancelInstall", () => {
    rt.speechService.cancelInstall();
    return { ok: true };
  });

  handleMain("veloom:speech:uninstall", () => rt.speechService.uninstall());

  handleShared("veloom:speech:checkMicPermission", async (event, request = false) => {
    const popup = rt.loomiPopup?.webContents === event.sender;
    if (popup && request) {
      loomiPromptingMic = true;
      syncLoomiRecordingFlag();
    }
    try {
      return await resolveMicPermission(Boolean(request));
    } finally {
      if (popup && request) {
        loomiPromptingMic = false;
        syncLoomiRecordingFlag();
      }
    }
  });

  handleShared("veloom:speech:startSession", async (event, rawInput?: SpeechStartSessionInput) => {
    const popup = rt.loomiPopup?.webContents === event.sender;
    const senderWindowId = !popup ? resolveIpcSenderWindowId(rt, event) : null;
    const detachedProjectId =
      senderWindowId && senderWindowId !== "main"
        ? (rt.workbenchHub?.getState(senderWindowId)?.group.projectId ?? null)
        : null;
    const popupFallbackProjectId = popup ? (rt.activeProjectId ?? null) : null;
    let validatedInput: SpeechStartSessionInput | undefined = rawInput ? { ...rawInput } : undefined;
    const requestedEngine =
      validatedInput?.engine ?? rt.cachedPreferences.speech?.engine ?? "local_sensevoice";
    const explicitPrivacy = Boolean(validatedInput?.privacyProtected);
    const matchedProjectId =
      validatedInput?.projectId ??
      (validatedInput?.projectRoot
        ? (rt.db.listProjects().find((p) => p.path === validatedInput?.projectRoot)?.id ?? null)
        : null) ??
      detachedProjectId ??
      (popup ? popupFallbackProjectId : rt.activeProjectId);

    if (requestedEngine === "cloud_api") {
      if (explicitPrivacy && isPrivacyModeEnabled(rt.cachedPreferences)) {
        return {
          ok: false,
          error: "当前回合已开启隐私保护，禁止将实时语音上传至云端转写；请切换为本机离线语音模型。",
        };
      }
      if (matchedProjectId && (await isSpeechProjectLocalOnly(rt, matchedProjectId))) {
        return {
          ok: false,
          error: "当前项目已标记为「仅本机」，禁止将实时语音上传至云端转写；请切换为本机离线语音模型。",
        };
      }
    }

    if (rawInput?.recordAudioPath) {
      if (popup) {
        return { ok: false, error: "悬浮窗口不支持直接落盘录音文件。" };
      }
      if (rawInput.projectRoot) {
        assertDetachedWindowProjectRoot(rt, event, rawInput.projectRoot);
      }
      const checked = await validateSpeechRecordAudioTarget(rt, {
        projectRoot: rawInput.projectRoot,
        recordAudioPath: rawInput.recordAudioPath,
      });
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      validatedInput = {
        ...rawInput,
        projectRoot: checked.projectRoot,
        recordAudioPath: checked.recordAudioPath,
      };
    }

    let popupStartEpoch = 0;
    if (popup) {
      popupStartEpoch = ++loomiStartEpoch;
      loomiStarting = true;
      syncLoomiRecordingFlag();
    } else if (activeLoomiSessionId || loomiStarting) {
      // Main window preempting popup session
      loomiStartEpoch += 1;
      loomiStarting = false;
      activeLoomiSessionId = null;
      syncLoomiRecordingFlag();
    }

    try {
      const res = await rt.speechService.startSession(validatedInput);
      if (res.ok && res.sessionId) {
        getSessionOwnerMap(rt).set(res.sessionId, event.sender.id);
      }
      if (popup) {
        if (loomiStartEpoch !== popupStartEpoch) {
          if (res.ok && res.sessionId) {
            void rt.speechService.cancelSession(res.sessionId, "external").catch(() => {});
          }
          return { ok: false, error: "悬浮窗口已关闭，语音输入已取消。" };
        }
        loomiStarting = false;
        activeLoomiSessionId = res.ok && res.sessionId ? res.sessionId : null;
        syncLoomiRecordingFlag();
      }
      return res;
    } catch (err) {
      if (popup && loomiStartEpoch === popupStartEpoch) {
        loomiStarting = false;
        activeLoomiSessionId = null;
        syncLoomiRecordingFlag();
      }
      throw err;
    }
  });

  handleShared(
    "veloom:speech:pushAudioChunk",
    (event, sessionId: string, pcm16Base64: string) => {
      if (getSessionOwnerMap(rt).get(sessionId) !== event.sender.id) {
        return { ok: false };
      }
      return rt.speechService.pushAudioChunk(sessionId, pcm16Base64);
    },
    { argsSchema: z.tuple([z.string().min(1).max(256), z.string().max(1_000_000)]) }
  );

  handleShared(
    "veloom:speech:stopSession",
    async (event, sessionId: string) => {
      const owners = getSessionOwnerMap(rt);
      if (owners.get(sessionId) !== event.sender.id) {
        return { ok: false, text: "", error: "无权操作该语音会话或会话已结束" };
      }
      try {
        return await rt.speechService.stopSession(sessionId);
      } finally {
        owners.delete(sessionId);
        if (activeLoomiSessionId === sessionId) {
          activeLoomiSessionId = null;
          syncLoomiRecordingFlag();
        }
      }
    },
    { argsSchema: sessionIdArg }
  );

  handleShared(
    "veloom:speech:cancelSession",
    async (event, sessionId: string) => {
      const owners = getSessionOwnerMap(rt);
      if (owners.get(sessionId) !== event.sender.id) {
        return { ok: false };
      }
      try {
        return await rt.speechService.cancelSession(sessionId);
      } finally {
        owners.delete(sessionId);
        if (activeLoomiSessionId === sessionId) {
          activeLoomiSessionId = null;
          syncLoomiRecordingFlag();
        }
      }
    },
    { argsSchema: sessionIdArg }
  );

  handleShared("veloom:speech:openSettings", () => {
    void cancelLoomiPopupSpeechSession(rt);
    rt.loomiPopup?.hide();
    sendAppNavigate(rt, { settingsSection: "speech" });
    return { ok: true };
  });

  const mediaHost = createMediaTranscriptHost(rt);
  const fileJobs = new Map<string, { controller: AbortController; fileKey: string }>();
  const activeMediaFiles = new Set<string>();
  handleMainOrWorkbench("veloom:speech:cancelFileTranscribe", (event, jobId: string) => {
    const job = fileJobs.get(event.sender.id + ":" + jobId) ?? fileJobs.get(jobId);
    job?.controller.abort();
    return { ok: !!job };
  });
  handleMainOrWorkbench(
    "veloom:speech:transcribeWorkspaceMedia",
    async (event, input: TranscribeWorkspaceMediaInput) => {
      if (input.projectRoot) assertDetachedWindowProjectRoot(rt, event, input.projectRoot);
      const jobKey = input.jobId || randomUUID();
      const senderJobKey = event.sender.id + ":" + jobKey;
      const fileKey = `${input.projectRoot ?? ""}::${input.filePath}`;
      if (fileJobs.has(senderJobKey) || fileJobs.has(jobKey) || activeMediaFiles.has(fileKey)) {
        return { ok: false, error: "该转写任务已在运行。" };
      }
      const controller = new AbortController();
      const entry = { controller, fileKey };
      fileJobs.set(senderJobKey, entry);
      fileJobs.set(jobKey, entry);
      activeMediaFiles.add(fileKey);
      try {
        const res = await transcribeWorkspaceMediaToMarkdown(
          mediaHost,
          { ...input, jobId: jobKey },
          (progress) => {
            // Writing commits the finished transcript. A later click must not claim it was cancelled.
            if (progress.phase === "writing") {
              fileJobs.delete(senderJobKey);
              fileJobs.delete(jobKey);
            }
            broadcastSpeechChannel(rt, "veloom:speech:fileTranscribeProgress", progress);
          },
          controller.signal
        );
        if (res.ok && res.markdownPath) {
          markAppWritten(rt, res.markdownPath);
        }
        return res;
      } finally {
        activeMediaFiles.delete(fileKey);
        if (fileJobs.get(senderJobKey)?.controller === controller) fileJobs.delete(senderJobKey);
        if (fileJobs.get(jobKey)?.controller === controller) fileJobs.delete(jobKey);
      }
    }
  );

  handleMainOrWorkbench("veloom:speech:ingestDocToLoomi", (event, input: IngestMarkdownToLoomiInput) => {
    if (input.projectRoot) assertDetachedWindowProjectRoot(rt, event, input.projectRoot);
    return ingestMarkdownRecordToLoomi(mediaHost, input);
  });
}
