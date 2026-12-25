import type { VeloomPushEventMap } from "../../../packages/shared/src/IpcContract.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { session, systemPreferences } from "electron";
import { z } from "zod";
import type {
  SpeechDownloadSource,
  SpeechInstallProgress,
  SpeechMicrophonePermission,
  SpeechModelTier,
  SpeechSessionEvent,
  SpeechStartSessionInput,
} from "../../../packages/shared/src/Types.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { SpeechService } from "./SpeechService.js";

function broadcastSpeechChannel<C extends "veloom:speech:installProgress" | "veloom:speech:event">(
  rt: MainRuntime,
  channel: C,
  payload: VeloomPushEventMap[C]
): void {
  sendTypedRendererEvent(rt.mainWindow, channel, payload);
  sendTypedRendererEvent(rt.loomiPopup, channel, payload);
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
    emitSessionEvent: (event: SpeechSessionEvent) => broadcastSpeechChannel(rt, "veloom:speech:event", event),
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
    return isMain || isLoomi;
  };
  const ALLOWED_HOST_PERMISSIONS = new Set(["media", "clipboard-read", "clipboard-sanitized-write"]);

  // Grant microphone ("media") & clipboard permissions strictly to Veloom's trusted host windows (never webview guests)
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(isTrustedHostWebContents(webContents) && ALLOWED_HOST_PERMISSIONS.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    return isTrustedHostWebContents(webContents) && ALLOWED_HOST_PERMISSIONS.has(permission);
  });
  session.defaultSession.setDevicePermissionHandler(() => false);

  const handleMain = createScopedIpcRegistrar(rt, "main-only");
  const handleShared = createScopedIpcRegistrar(rt, "main-or-loomi");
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
    if (popup && request) rt.loomiPopupRecording = true;
    try {
      return await resolveMicPermission(Boolean(request));
    } finally {
      if (popup && request) rt.loomiPopupRecording = false;
    }
  });

  handleShared("veloom:speech:startSession", async (event, input?: SpeechStartSessionInput) => {
    const popup = rt.loomiPopup?.webContents === event.sender;
    if (popup) rt.loomiPopupRecording = true;
    try {
      const res = await rt.speechService.startSession(input);
      if (popup && !res.ok) rt.loomiPopupRecording = false;
      return res;
    } catch (err) {
      if (popup) rt.loomiPopupRecording = false;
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
    async (event, sessionId: string) => {
      try {
        return await rt.speechService.stopSession(sessionId);
      } finally {
        if (rt.loomiPopup?.webContents === event.sender) rt.loomiPopupRecording = false;
      }
    },
    { argsSchema: sessionIdArg }
  );

  handleShared(
    "veloom:speech:cancelSession",
    async (event, sessionId: string) => {
      try {
        return await rt.speechService.cancelSession(sessionId);
      } finally {
        if (rt.loomiPopup?.webContents === event.sender) rt.loomiPopupRecording = false;
      }
    },
    { argsSchema: sessionIdArg }
  );

  handleShared("veloom:speech:openSettings", () => {
    rt.loomiPopup?.hide();
    sendAppNavigate(rt, { settingsSection: "speech" });
    return { ok: true };
  });
}
