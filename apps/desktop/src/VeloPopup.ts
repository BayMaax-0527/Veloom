import { getVeloDisplayName } from "@veloom/shared";
import { selectFiles } from "./VeloFiles.js";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { BrowserWindow, nativeTheme, screen } from "electron";
import { attachWindowResilience } from "./CrashGuard.js";
import { sendEvent, type MainRuntime } from "./MainRuntime.js";
import { installHostSessionCsp } from "./MainWindow.js";
import { registerTypedIpc } from "./SecureIpc.js";
import { ensureDefaultPersonalProject } from "./VeloSessionPool.js";

async function collectPopupProjectFiles(
  root: string,
  limit = 160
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
        out.push({ name: entry.name, relativePath: relative(root, fullPath).replaceAll("\\", "/") });
      } else if (entry.isDirectory() && current.depth < 2) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
  return out;
}

export function registerVeloPopup(rt: MainRuntime) {
  registerTypedIpc(rt, "veloom:velo:drop", (event, paths) => selectFiles(event.sender, paths), {
    scope: "main-or-velo",
  });
  registerTypedIpc(
    rt,
    "veloom:velo:stop",
    async (_event, requestId) => {
      await rt.loomCore.lite({ op: "stop", requestId }, true);
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:hide",
    () => {
      rt.veloPopupRecording = false;
      rt.veloPopup?.hide();
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:setPinned",
    (_event, pinned) => {
      rt.veloPopupPinned = Boolean(pinned);
      return { pinned: rt.veloPopupPinned };
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:context",
    async () => {
      const prefs = rt.cachedPreferences;
      const project =
        (rt.activeProjectId ? rt.db.listProjects().find((p) => p.id === rt.activeProjectId) : null) ??
        (await ensureDefaultPersonalProject(rt).catch(() => null));
      const skills = await rt.configStore
        .listSkills(project?.path)
        .then((list) => list.slice(0, 60).map((s) => ({ name: s.name, description: s.description })))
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
        enabled: rt.loomCore.veloEnabled,
        readsRecords: rt.loomCore.veloReadsRecords,
        unavailable: rt.loomCore.veloUnavailable,
        pinned: rt.veloPopupPinned,
        skills,
        defaultModelId: prefs.defaultModelId ?? null,
        contentFontSize: prefs.contentFontSize,
        codeFontSize: prefs.codeFontSize,
        enterKeyMode: prefs.enterKeyMode,
        domain: prefs.agent?.defaultTodoDomain ?? "work",
        appearance: prefs.veloAppearance,
        theme,
        project: project ? { id: project.id, name: project.name, path: project.path } : null,
      };
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:chat",
    async (_event, text, domain, options) => {
      const safeOptions = options
        ? {
            requestId: options.requestId,
            projectId: options.projectId,
            providerId: options.providerId,
            modelId: options.modelId,
            attachments: options.attachments,
          }
        : undefined;
      const result = await rt.loomCore.lite({ ...safeOptions, op: "chat", text, domain }, true);
      // Concurrent main-window replies are never suitable fallbacks for this request.
      const id = "replyId" in result ? result.replyId : undefined;
      const reply = result.turns.find(
        (t) => t.id === id && t.role === "assistant_reply" && t.domain === domain
      );
      if (!reply)
        throw new Error(
          `回复暂不可见，请在 ${getVeloDisplayName(rt.cachedPreferences.veloAppearance)} 中核对。`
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
      return { text: reply.text, risk, ...(target ? { target } : {}) };
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:createTodo",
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
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:open",
    (_event, target) => {
      if (!rt.openVeloTarget || rt.isQuitting) throw new Error("主窗口暂不可用。");
      rt.openVeloTarget(target);
      rt.veloPopupRecording = false;
      rt.veloPopup?.hide();
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:respondPermission",
    (_event, requestId, optionId, sessionId) => {
      const resolver = rt.pendingPermissions.get(requestId);
      if (!resolver) return { ok: false };
      if (sessionId && resolver.sessionId !== sessionId) return { ok: false };
      if (!rt.loomCore.isPopupVeloSession(resolver.sessionId)) return { ok: false };
      rt.pendingPermissions.delete(requestId);
      resolver.resolve(optionId);
      sendEvent(rt, { type: "permission_resolved", sessionId: resolver.sessionId, requestId });
      return { ok: true };
    },
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:respondElicitation",
    (_event, requestId, decision, sessionId) => {
      const resolver = rt.pendingElicitations.get(requestId);
      if (!resolver) return { ok: false };
      if (sessionId && resolver.sessionId !== sessionId) return { ok: false };
      if (!rt.loomCore.isPopupVeloSession(resolver.sessionId)) return { ok: false };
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
    { scope: "velo-only" }
  );
  registerTypedIpc(
    rt,
    "veloom:velo:listProjectFiles",
    async () => {
      const project =
        (rt.activeProjectId ? rt.db.listProjects().find((p) => p.id === rt.activeProjectId) : null) ??
        (await ensureDefaultPersonalProject(rt).catch(() => null));
      if (!project) return [];
      return collectPopupProjectFiles(project.path);
    },
    { scope: "velo-only" }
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
      additionalArguments: ["--veloom-velo-popup"],
    },
  });
  rt.veloPopup = win;
  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  win.on("blur", () => {
    if (!rt.pickingVeloFile && !rt.veloPopupPinned && !rt.veloPopupRecording && !win.isDestroyed()) {
      win.hide();
    }
  });
  win.on("close", (event) => {
    if (rt.isQuitting || rt.shutdown) return;
    event.preventDefault();
    win.hide();
  });
  win.on("closed", () => {
    if (rt.veloPopup === win) rt.veloPopup = null;
  });
  const devUrl = process.env.VELOOM_DEV_URL;
  const load = () => {
    if (win.isDestroyed()) return;
    if (devUrl) void win.loadURL(devUrl.split("#")[0] + "#velo");
    else void win.loadFile(join(rt.appRoot, "dist", "ui", "index.html"), { hash: "velo" });
  };
  attachWindowResilience(rt, win, { label: "VeloPopup", devUrl, allowAutoReload: true, reloadTarget: load });
  load();
  return win;
}

export function toggleVeloPopup(rt: MainRuntime) {
  if (rt.isQuitting || rt.pickingVeloFile) return;
  const win = rt.veloPopup ?? createPopup(rt);
  if (win.isVisible()) {
    win.hide();
    return;
  }
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = workArea;
  const bounds = win.getBounds();
  win.setPosition(
    Math.round(x + Math.max(0, width - bounds.width) / 2),
    Math.round(y + Math.max(36, Math.min(180, height * 0.18))),
    false
  );
  win.show();
  win.focus();
}
