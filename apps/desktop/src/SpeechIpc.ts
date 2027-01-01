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
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { session, systemPreferences } from "electron";
import { z } from "zod";
import { assertInsideProject, electronFetch, type MainRuntime, registeredRoot } from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import {
  ingestMarkdownRecordToLoomi,
  type MediaTranscriptHost,
  transcribeWorkspaceMediaToMarkdown,
} from "./MediaTranscriptIngest.js";
import { assertDetachedWindowProjectRoot, createScopedIpcRegistrar } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { SPEECH_EVENT_CANCELLED_PREFIX, SpeechService } from "./SpeechService.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

const loomiSpeechCleanupByRuntime = new WeakMap<MainRuntime, () => Promise<void>>();
const speechEventObserverByRuntime = new WeakMap<MainRuntime, (event: SpeechSessionEvent) => void>();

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
    isProjectLocalOnly: async (projectId) => {
      if (!projectId) return false;
      return hasLocalOnlyTurnMaterial(rt, projectId, []);
    },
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
      broadcastSpeechChannel(rt, "veloom:speech:event", event);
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
    let validatedInput: SpeechStartSessionInput | undefined = rawInput ? { ...rawInput } : undefined;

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
    (_e, sessionId: string, pcm16Base64: string) => rt.speechService.pushAudioChunk(sessionId, pcm16Base64),
    { argsSchema: z.tuple([z.string().min(1).max(256), z.string().max(1_000_000)]) }
  );

  handleShared(
    "veloom:speech:stopSession",
    async (_event, sessionId: string) => {
      try {
        return await rt.speechService.stopSession(sessionId);
      } finally {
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
    async (_event, sessionId: string) => {
      try {
        return await rt.speechService.cancelSession(sessionId);
      } finally {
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
  const fileJobs = new Map<string, AbortController>();
  handleMainOrWorkbench("veloom:speech:cancelFileTranscribe", (event, jobId: string) => {
    const job = fileJobs.get(event.sender.id + ":" + jobId);
    job?.abort();
    return { ok: !!job };
  });
  handleMainOrWorkbench(
    "veloom:speech:transcribeWorkspaceMedia",
    async (event, input: TranscribeWorkspaceMediaInput) => {
      if (input.projectRoot) assertDetachedWindowProjectRoot(rt, event, input.projectRoot);
      const key = input.jobId && event.sender.id + ":" + input.jobId;
      if (key && fileJobs.has(key)) return { ok: false, error: "该转写任务已在运行。" };
      const controller = new AbortController();
      if (key) fileJobs.set(key, controller);
      try {
        return await transcribeWorkspaceMediaToMarkdown(
          mediaHost,
          input,
          (progress) => {
            // Writing commits the finished transcript. A later click must not claim it was cancelled.
            if (key && progress.phase === "writing") fileJobs.delete(key);
            broadcastSpeechChannel(rt, "veloom:speech:fileTranscribeProgress", progress);
          },
          controller.signal
        );
      } finally {
        if (key && fileJobs.get(key) === controller) fileJobs.delete(key);
      }
    }
  );

  handleMainOrWorkbench("veloom:speech:ingestDocToLoomi", (event, input: IngestMarkdownToLoomiInput) => {
    if (input.projectRoot) assertDetachedWindowProjectRoot(rt, event, input.projectRoot);
    return ingestMarkdownRecordToLoomi(mediaHost, input);
  });
}
