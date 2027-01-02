import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { getLoomiDisplayName } from "@veloom/shared";
import type { ExternalSelectionEvent } from "@veloom/shared/ExternalSelectionTypes.js";
import { getActiveLocale } from "@veloom/shared/I18nRuntime.js";
import { app, BrowserWindow, nativeTheme, screen } from "electron";
import { readComputerUsePolicy } from "./ComputerUseRuntime.js";
import { attachWindowResilience } from "./CrashGuard.js";
import { resolveTrustedDevUrl } from "./CrashGuardPolicy.js";
import { inspectLoomiReplication, selectFiles } from "./LoomiFiles.js";
import { controlLoomiReplication, getLoomiReplication } from "./LoomiReplication.js";
import { ensureDefaultPersonalProject } from "./LoomiSessionPool.js";
import { ExternalSelectionEpochGate, readMacExternalSelection } from "./MacExternalSelection.js";
import { type MainRuntime, sendEvent } from "./MainRuntime.js";
import { resolvePoolEventSession } from "./MainRuntimeWorkspace.js";
import { headlessSmoke, installHostSessionCsp } from "./MainWindow.js";
import { filterAttestedNativeDropPaths } from "./NativeDropGuard.js";
import { registerTypedIpc } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { cancelLoomiPopupSpeechSession } from "./SpeechIpc.js";
import { guardSurfaceNavigation } from "./SurfaceSandbox.js";
import { collectMatchedProtectedPaths } from "./TurnPrivacyRouter.js";
import { readWinExternalSelection } from "./WinExternalSelection.js";

interface PopupSelectionState {
  gate: ExternalSelectionEpochGate;
  opening: boolean;
  activeSelection: ExternalSelectionEvent | null;
}

const popupSelectionState = new WeakMap<MainRuntime, PopupSelectionState>();

function getPopupSelectionState(rt: MainRuntime): PopupSelectionState {
  let state = popupSelectionState.get(rt);
  if (!state) {
    state = { gate: new ExternalSelectionEpochGate(), opening: false, activeSelection: null };
    popupSelectionState.set(rt, state);
  }
  return state;
}

export function clearLoomiExternalSelection(rt: MainRuntime): void {
  const state = getPopupSelectionState(rt);
  state.opening = false;
  state.activeSelection = null;
  const epoch = state.gate.invalidate();
  if (rt.loomiPopup && !rt.loomiPopup.isDestroyed()) {
    sendTypedRendererEvent(rt.loomiPopup, "veloom:loomi:externalSelection", {
      epoch,
      snapshot: null,
    });
  }
}

async function resolveAuthorizedPopupProject(
  rt: MainRuntime,
  domain: "work" | "personal"
): Promise<{ id: string; name: string; path: string } | null> {
  const policy = await rt.loomCore.surfacePolicy().catch(() => null);
  const authorizedIds = policy?.auth?.bindings
    ? new Set(
        policy.auth.bindings
          .filter((b) => b.category === "workspace" && b.domain === domain)
          .map((b) => b.account)
      )
    : null;
  if (authorizedIds && authorizedIds.size === 0) return null;
  const activeProject = rt.activeProjectId
    ? rt.db.listProjects().find((p) => p.id === rt.activeProjectId)
    : null;
  if (activeProject && (!authorizedIds || authorizedIds.has(activeProject.id))) {
    return activeProject;
  }
  if (authorizedIds) {
    const fallback = rt.db.listProjects().find((p) => authorizedIds.has(p.id));
    if (fallback) return fallback;
    return null;
  }
  return ensureDefaultPersonalProject(rt).catch(() => null);
}

async function collectPopupProjectFiles(
  root: string,
  limit = 160,
  protectedPatterns?: readonly string[]
): Promise<Array<{ name: string; relativePath: string }>> {
  const out: Array<{ name: string; relativePath: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0 && out.length < limit) {
    const current = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
      const fullPath = join(current.dir, entry.name);
      if (entry.isFile()) {
        if (collectMatchedProtectedPaths([fullPath], protectedPatterns).length > 0) continue;
        out.push({ name: entry.name, relativePath: relative(root, fullPath).replaceAll("\\", "/") });
      } else if (entry.isDirectory() && current.depth < 2) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
  return out;
}

export function registerLoomiPopup(
  rt: MainRuntime,
  setPopupReply: (sender: Electron.WebContents, id: string) => void
) {
  const popupReply = (
    sender: Electron.WebContents,
    result: import("@veloom/shared/LoomLite.js").LiteView,
    domain: "work" | "personal"
  ) => {
    // Concurrent main-window replies are never suitable fallbacks for this request.
    const id = "replyId" in result ? result.replyId : undefined;
    const reply = result.turns.find(
      (t) => t.id === id && t.role === "assistant_reply" && t.domain === domain
    );
    if (!reply)
      throw new Error(
        `回复暂不可见，请在 ${getLoomiDisplayName(rt.cachedPreferences.loomiAppearance)} 中核对。`
      );
    const turnCards = result.cards.filter((c) => c.turnId === id && c.state !== "dismissed");
    const risk = turnCards.find((c) => c.facets.sensitive)?.facets.sensitive;
    const actionable =
      turnCards.find((c) => c.facets.replyDrafts?.length || c.facets.filePlans?.length) ??
      turnCards.find((c) => c.workId) ??
      turnCards[0];
    const draft = actionable?.facets.replyDrafts?.[0];
    const plan = actionable?.facets.filePlans?.[0];
    const product =
      actionable?.facets.tables?.[0] ?? actionable?.facets.artifacts?.[0] ?? actionable?.facets.events?.[0];
    const target = actionable
      ? {
          cardId: actionable.id,
          workId: actionable.workId,
          productId: draft?.id ?? plan?.id ?? product?.id,
          label: draft
            ? "在主窗口审阅回信草稿"
            : plan
              ? "在主窗口审阅文件改动"
              : product
                ? "在主窗口查看成果"
                : actionable.workId
                  ? "在主窗口查看这项工作"
                  : "在主窗口查看记忆与依据",
        }
      : undefined;
    setPopupReply(sender, reply.id);
    return { text: reply.text, turnId: reply.id, domain, risk, ...(target ? { target } : {}) };
  };
  rt.clearLoomiExternalSelection = () => clearLoomiExternalSelection(rt);
  registerTypedIpc(rt, "veloom:loomi:getReplication", (_event, scope) => getLoomiReplication(rt, scope), {
    scope: "main-or-loomi",
  });
  registerTypedIpc(
    rt,
    "veloom:loomi:controlReplication",
    async (event, sessionId, action) => {
      const { ok, error, view, domain } = await controlLoomiReplication(
        rt,
        sessionId,
        action,
        event.sender === rt.loomiPopup?.webContents
      );
      return { ok, error, ...(view && domain ? { reply: popupReply(event.sender, view, domain) } : {}) };
    },
    { scope: "main-or-loomi" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:drop",
    (event, paths) => selectFiles(event.sender, filterAttestedNativeDropPaths(event.sender, paths)),
    {
      scope: "main-or-loomi",
    }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:stop",
    async (_event, requestId) => {
      await rt.loomCore.lite({ op: "stop", requestId }, true);
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:hide",
    () => {
      void cancelLoomiPopupSpeechSession(rt);
      clearLoomiExternalSelection(rt);
      rt.loomiPopup?.hide();
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:setPinned",
    (_event, pinned) => {
      rt.loomiPopupPinned = Boolean(pinned);
      return { pinned: rt.loomiPopupPinned };
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:context",
    async () => {
      const prefs = rt.cachedPreferences;
      const domain = prefs.agent?.defaultTodoDomain ?? "work";
      const project = await resolveAuthorizedPopupProject(rt, domain);
      const skills = await rt.configStore
        .listSkills(project?.path)
        .then((list) =>
          list.map((s) => ({
            name: s.name,
            description: s.description,
            engineScope: s.engineScope,
            managedPersonalId: s.managedPersonalId,
            kind: s.kind,
            targetFormat: s.targetFormat,
            shardCount: s.shards?.length,
            enabled: s.enabled,
            externallyModified: s.externallyModified,
            pendingRestoreApproval: s.pendingRestoreApproval,
          }))
        )
        .catch(() => []);
      const theme =
        prefs.theme === "dark"
          ? "dark"
          : prefs.theme === "light"
            ? "light"
            : nativeTheme.shouldUseDarkColors
              ? "dark"
              : "light";
      return {
        ...rt.loomCore.popupState(),
        enabled: rt.loomCore.loomiEnabled,
        locale: getActiveLocale(),
        platform: process.platform,
        importExternalSelection: Boolean(prefs.loomiImportExternalSelection),
        externalSelection: (() => {
          const selState = getPopupSelectionState(rt);
          return selState.activeSelection && selState.gate.canDeliver(selState.activeSelection.epoch)
            ? selState.activeSelection
            : null;
        })(),
        readsRecords: rt.loomCore.loomiReadsRecords,
        unavailable: rt.loomCore.loomiUnavailable,
        pinned: rt.loomiPopupPinned,
        skills,
        promptTemplates: prefs.promptTemplates ?? [],
        defaultProviderId: prefs.defaultProviderId,
        defaultModelId: prefs.defaultModelId ?? null,
        contentFontSize: prefs.contentFontSize,
        codeFontSize: prefs.codeFontSize,
        enterKeyMode: prefs.enterKeyMode,
        domain: prefs.agent?.defaultTodoDomain ?? "work",
        appearance: prefs.loomiAppearance,
        theme,
        project: project ? { id: project.id, name: project.name, path: project.path } : null,
      };
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:chat",
    async (_event, text, domain, options) => {
      const safeOptions = options
        ? {
            requestId: options.requestId,
            selectedSkillId: options.selectedSkillId,
            projectId: options.projectId,
            providerId: options.providerId,
            modelId: options.modelId,
            modeId: options.modeId,
            access: options.access,
            attachments: options.attachments,
            ...(options.privacyProtected !== undefined ? { privacyProtected: options.privacyProtected } : {}),
            ...(options.webSearch ? { webSearch: options.webSearch } : {}),
          }
        : undefined;
      const result = await rt.loomCore.lite({ ...safeOptions, op: "chat", text, domain }, true);
      return popupReply(_event.sender, result, domain);
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:createTodo",
    async (_event, input) => {
      const result = await rt.loomCore.lite(
        {
          op: "create",
          requestId: input.requestId,
          title: input.title,
          domain: input.domain,
          paths: input.paths,
        },
        true
      );
      // A matching title may belong to an older task. Only link the creation receipt.
      const workId = "workId" in result && typeof result.workId === "string" ? result.workId : undefined;
      return { workId, title: input.title };
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:open",
    (_event, target) => {
      if (!rt.openLoomiTarget || rt.isQuitting) throw new Error("主窗口暂不可用。");
      rt.openLoomiTarget(target);
      void cancelLoomiPopupSpeechSession(rt);
      rt.loomiPopup?.hide();
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:respondPermission",
    (_event, requestId, optionId, sessionId) => {
      const resolver = rt.pendingPermissions.get(requestId);
      if (!resolver) return { ok: false };
      if (
        sessionId &&
        resolver.sessionId !== sessionId &&
        resolvePoolEventSession(rt, resolver.sessionId) !== sessionId
      )
        return { ok: false };
      if (!rt.loomCore.isPopupLoomiSession(resolvePoolEventSession(rt, resolver.sessionId)))
        return { ok: false };
      rt.pendingPermissions.delete(requestId);
      resolver.resolve(optionId);
      sendEvent(rt, { type: "permission_resolved", sessionId: resolver.sessionId, requestId });
      return { ok: true };
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:respondElicitation",
    (_event, requestId, decision, sessionId) => {
      const resolver = rt.pendingElicitations.get(requestId);
      if (!resolver) return { ok: false };
      if (
        sessionId &&
        resolver.sessionId !== sessionId &&
        resolvePoolEventSession(rt, resolver.sessionId) !== sessionId
      )
        return { ok: false };
      if (!rt.loomCore.isPopupLoomiSession(resolvePoolEventSession(rt, resolver.sessionId)))
        return { ok: false };
      rt.pendingElicitations.delete(requestId);
      const safeDecision =
        decision &&
        (decision.action === "accept" || decision.action === "decline" || decision.action === "cancel")
          ? decision
          : ({ action: "cancel" } as const);
      resolver.resolve(safeDecision);
      sendEvent(rt, { type: "elicitation_resolved", sessionId: resolver.sessionId, requestId });
      return { ok: true };
    },
    { scope: "loomi-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:inspectReplication",
    (event, paths, projectId, purpose) =>
      inspectLoomiReplication(rt, event.sender, paths, projectId, purpose),
    { scope: "main-or-loomi" }
  );
  registerTypedIpc(
    rt,
    "veloom:loomi:listProjectFiles",
    async () => {
      const domain = rt.cachedPreferences.agent?.defaultTodoDomain ?? "work";
      const project = await resolveAuthorizedPopupProject(rt, domain);
      if (!project) return [];
      const protectedPatterns = rt.configStore.getPermissionPolicy
        ? (await rt.configStore.getPermissionPolicy().catch(() => null))?.protectedFilePatterns
        : undefined;
      return collectPopupProjectFiles(project.path, 160, protectedPatterns);
    },
    { scope: "loomi-only" }
  );
}

function createPopup(rt: MainRuntime) {
  installHostSessionCsp();
  const win = new BrowserWindow({
    // A macOS panel can accept text without activating Veloom's document windows.
    type: process.platform === "darwin" ? "panel" : undefined,
    width: 620,
    height: 440,
    show: false,
    paintWhenInitiallyHidden: true,
    focusable: !headlessSmoke(),
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      preload: join(rt.appRoot, "dist", "desktop", "preload.cjs"),
      additionalArguments: ["--veloom-loomi-popup"],
    },
  });
  rt.loomiPopup = win;
  guardSurfaceNavigation(win.webContents);
  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  const resetPopupSpeech = () => {
    rt.loomiPopupRecording = false;
    void cancelLoomiPopupSpeechSession(rt).catch(() => {});
  };
  win.on("blur", () => {
    if (
      !rt.pickingLoomiFile &&
      !rt.loomiPopupPinned &&
      !rt.loomiPopupRecording &&
      !rt.loomiSkillReviewOpen &&
      !win.isDestroyed()
    ) {
      win.hide();
    }
  });
  win.on("hide", () => {
    resetPopupSpeech();
    clearLoomiExternalSelection(rt);
  });
  win.on("close", (event) => {
    if (rt.isQuitting || rt.shutdown) return;
    event.preventDefault();
    win.hide();
  });
  win.on("closed", () => {
    resetPopupSpeech();
    clearLoomiExternalSelection(rt);
    if (rt.loomiPopup === win) rt.loomiPopup = null;
  });
  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (!isInPlace && isMainFrame) {
      resetPopupSpeech();
    }
  });
  win.webContents.on("render-process-gone", () => {
    resetPopupSpeech();
  });
  const devUrl = resolveTrustedDevUrl(app.isPackaged);
  const load = () => {
    if (win.isDestroyed()) return;
    if (devUrl) void win.loadURL(devUrl.split("#")[0] + "#loomi");
    else void win.loadFile(join(rt.appRoot, "dist", "ui", "index.html"), { hash: "loomi" });
  };
  attachWindowResilience(rt, win, { label: "LoomiPopup", devUrl, allowAutoReload: true, reloadTarget: load });
  load();
  return win;
}

function showAndFocusPopup(win: BrowserWindow): void {
  const isWayland = process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland";
  if (!isWayland) {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { x, y, width, height } = workArea;
    const bounds = win.getBounds();
    win.setPosition(
      Math.round(x + Math.max(0, width - bounds.width) / 2),
      Math.round(y + Math.max(36, Math.min(180, height * 0.18))),
      false
    );
  }
  if (headlessSmoke()) return;
  win.show();
  win.focus();
}

export function toggleLoomiPopup(rt: MainRuntime) {
  if (rt.isQuitting || rt.pickingLoomiFile) return;
  const state = getPopupSelectionState(rt);
  const win = rt.loomiPopup ?? createPopup(rt);
  if (win.isVisible() || state.opening) {
    void cancelLoomiPopupSpeechSession(rt);
    clearLoomiExternalSelection(rt);
    if (win.isVisible()) win.hide();
    return;
  }
  const epoch = state.gate.beginShow();
  state.activeSelection = null;
  sendTypedRendererEvent(win, "veloom:loomi:externalSelection", { epoch, snapshot: null });
  if (
    rt.cachedPreferences.loomiImportExternalSelection === true &&
    (process.platform === "darwin" || process.platform === "win32")
  ) {
    state.opening = true;
    void (async () => {
      try {
        const policy = await readComputerUsePolicy(rt.dataDir).catch(() => ({ appRules: [] }));
        const probe =
          process.platform === "darwin"
            ? await readMacExternalSelection({
                epoch,
                appRules: policy.appRules,
                selfPid: process.pid,
                selfBundleId: "com.veloom.desktop",
              })
            : await readWinExternalSelection({
                epoch,
                appRules: policy.appRules,
                selfPid: process.pid,
              });
        if (!state.gate.canDeliver(epoch) || rt.isQuitting || rt.pickingLoomiFile || win.isDestroyed()) {
          return;
        }
        state.opening = false;
        showAndFocusPopup(win);
        if (
          probe.snapshot &&
          state.gate.canDeliver(epoch) &&
          win.isVisible() &&
          rt.cachedPreferences.loomiImportExternalSelection === true
        ) {
          const snapshot = probe.snapshot;
          state.activeSelection = { epoch, snapshot };
          const push = () => {
            if (
              !win.isDestroyed() &&
              win.isVisible() &&
              state.gate.canDeliver(epoch) &&
              rt.cachedPreferences.loomiImportExternalSelection === true
            ) {
              sendTypedRendererEvent(win, "veloom:loomi:externalSelection", { epoch, snapshot });
            }
          };
          if (win.webContents.isLoading()) {
            win.webContents.once("did-finish-load", push);
          } else {
            push();
          }
        }
      } finally {
        if (state.gate.epoch === epoch) state.opening = false;
      }
    })();
    return;
  }
  showAndFocusPopup(win);
}
