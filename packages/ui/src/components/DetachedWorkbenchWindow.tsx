import { resolveLocalePreference, setActiveLocale } from "@veloom/shared/I18n.js";
import type {
  CanvasDraftRecord,
  EnterKeyMode,
  PromptAttachment,
  SidechatThread,
  SubagentSummary,
  ThemePreference,
} from "@veloom/shared/Types";
import type {
  DetachedWorkbenchWindowId,
  WorkbenchForwardTargetSessionMode,
  WorkbenchStateUpdatePayload,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { publishProjectPathChange } from "../app/ProjectPathChanges.js";
import { applySidechatStreamEvent } from "../app/UseAgentPowerTools.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import styles from "./DetachedWorkbenchWindow.module.css";
import { publishFileChanged } from "./FileChangeBus.js";
import { FloatingToastViewport, pushFloatingToast, ToastScopeProvider } from "./FloatingToast.js";
import { publishProjectFileDeleted } from "./SpaceViewHelpers.js";
import {
  RightWorkbenchPane,
  type WorkbenchDockSyncApi,
  type WorkbenchPaneTabActions,
} from "./RightWorkbenchPane.js";
import type {
  DetachedSendToAiTargetProps,
  DetachedSendToAiTargetSelection,
} from "./RightWorkbenchSendToAiPill.js";
import type { SidechatTabRequest, WorkbenchTabs } from "./RightWorkbenchTypes.js";
import { resolveTabDragIconKind } from "./TabStripTearOffHelpers.js";
import { useDetachedWindowDragHandle } from "./UseTabStripTearOff.js";
import {
  forwardWorkbenchActionToMainChat,
  markTerminalMigrating,
  prepareTabsForMigration,
  type WorkbenchDockContext,
} from "./UseWorkbenchDockSync.js";
import { resolveDefaultSendTarget } from "./WorkbenchDockRoutingHelpers.js";
import { publishWorkbenchFocus } from "./WorkbenchFocusEvents.js";

export interface DetachedWorkbenchWindowProps {
  windowId: DetachedWorkbenchWindowId;
}

interface DetachedGroupContext {
  projectId: string | null;
  projectRoot: string | null;
  projectName: string | null;
  activeSessionId: string | null;
}

function resolveTheme(pref: ThemePreference | undefined): "light" | "dark" {
  if (pref === "dark") return "dark";
  if (pref === "light") return "light";
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function detectPlatform(): "darwin" | "other" {
  if (typeof navigator === "undefined") return "other";
  return /mac/i.test(navigator.platform || navigator.userAgent) ? "darwin" : "other";
}

function buildForwardTargetFields(target: DetachedSendToAiTargetSelection): {
  targetSessionMode: WorkbenchForwardTargetSessionMode;
  sessionId: string | null;
  targetSessionTitle: string | null;
} {
  const cleanSessionId = target.sessionId?.trim() || null;
  const cleanLabel = target.label.trim().slice(0, 512) || null;
  if (target.mode === "new_chat" || (target.mode === "session" && !cleanSessionId)) {
    return {
      targetSessionMode: "new_chat",
      sessionId: null,
      targetSessionTitle: cleanLabel,
    };
  }
  return {
    targetSessionMode: target.mode,
    sessionId: cleanSessionId,
    targetSessionTitle: cleanLabel,
  };
}

export function DetachedWorkbenchWindow({ windowId }: DetachedWorkbenchWindowProps) {
  const { t } = useT();
  const [groupCtx, setGroupCtx] = useState<DetachedGroupContext>({
    projectId: null,
    projectRoot: null,
    projectName: null,
    activeSessionId: null,
  });
  const [enterKeyMode, setEnterKeyMode] = useState<EnterKeyMode>("enter");
  const [themePref, setThemePref] = useState<ThemePreference>("system");
  const [drafts, setDrafts] = useState<CanvasDraftRecord[]>([]);
  const [fileChangedSignal, setFileChangedSignal] = useState<{ filePath: string; seq: number } | null>(null);
  const [requestedWebUrl, setRequestedWebUrl] = useState<{ url: string; seq: number } | null>(null);
  const [requestedSidechat, setRequestedSidechat] = useState<SidechatTabRequest | null>(null);
  const [sidechats, setSidechats] = useState<SidechatThread[]>([]);
  const [subagents, setSubagents] = useState<SubagentSummary[]>([]);
  const [dragMeta, setDragMeta] = useState<{
    tabIds: string[];
    activeTitle: string | null;
    activeIconKind?: string;
  }>({ tabIds: [], activeTitle: null });
  const [dockContext, setDockContext] = useState<WorkbenchDockContext | null>(null);
  const [selectedTargetOverride, setSelectedTargetOverride] = useState<{
    projectId: string | null;
    target: DetachedSendToAiTargetSelection;
  } | null>(null);

  const fileChangeSeqRef = useRef(0);
  const webUrlSeqRef = useRef(0);
  const groupCtxRef = useRef(groupCtx);
  groupCtxRef.current = groupCtx;
  const tabsStateRef = useRef<WorkbenchTabs>({ tabs: [], activeTabId: "" });
  const dockSyncRef = useRef<WorkbenchDockSyncApi | null>(null);
  const tabActionsRef = useRef<WorkbenchPaneTabActions | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep native window title aligned with bound project
  useEffect(() => {
    document.title = groupCtx.projectName
      ? t("dr.wb.windowTitleWithProject", { project: groupCtx.projectName })
      : t("dr.wb.windowTitle");
  }, [groupCtx.projectName, t]);

  // Hydrate preferences (theme, typography scale, locale, enterKeyMode) + subscribe to locale changes
  useEffect(() => {
    let active = true;
    const settings = tryGetVeloomClient()?.settings;
    if (typeof settings?.getPreferences === "function") {
      void settings
        .getPreferences()
        .then((prefs) => {
          if (!active || !prefs) return;
          setThemePref(prefs.theme);
          document.documentElement.setAttribute("data-theme", resolveTheme(prefs.theme));
          if (typeof prefs.contentFontSize === "number") {
            document.documentElement.style.setProperty(
              "--vl-content-font-size",
              `calc(${prefs.contentFontSize}px * var(--vl-font-scale, 1))`
            );
          }
          if (typeof prefs.codeFontSize === "number") {
            document.documentElement.style.setProperty(
              "--vl-code-font-size",
              `calc(${prefs.codeFontSize}px * var(--vl-font-scale, 1))`
            );
          }
          if (prefs.enterKeyMode) setEnterKeyMode(prefs.enterKeyMode);
          const resolved = resolveLocalePreference(
            prefs.locale,
            typeof navigator !== "undefined" ? navigator.language : "zh-CN"
          );
          setActiveLocale(resolved);
          syncDocumentLocale(resolved);
        })
        .catch(() => {});
    }
    const unsubLocale = settings?.onLocaleChanged?.((payload) => {
      if (!active || !payload?.resolved) return;
      setActiveLocale(payload.resolved);
      syncDocumentLocale(payload.resolved);
    });
    return () => {
      active = false;
      unsubLocale?.();
    };
  }, []);

  // Track system dark/light changes when theme preference follows OS
  useEffect(() => {
    if (themePref !== "system") return;
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (ev: MediaQueryListEvent) => {
      document.documentElement.setAttribute("data-theme", ev.matches ? "dark" : "light");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themePref]);

  const refreshDrafts = useCallback(async () => {
    const root = groupCtx.projectRoot;
    const listDrafts = tryGetVeloomClient()?.files?.listDrafts;
    if (!root || typeof listDrafts !== "function") {
      setDrafts([]);
      return;
    }
    try {
      const list = await listDrafts(root);
      if (mountedRef.current && groupCtxRef.current.projectRoot === root) {
        setDrafts(Array.isArray(list) ? list : []);
      }
    } catch {
      // ignore transient draft list failure
    }
  }, [groupCtx.projectRoot]);

  useEffect(() => {
    void refreshDrafts();
  }, [refreshDrafts]);

  // Subscribe to workbench-relevant broadcast events on chat.onEvent + local veloom:open-web-url
  useEffect(() => {
    const unsubChat = tryGetVeloomClient()?.chat?.onEvent?.((ev) => {
      if (!mountedRef.current || !ev) return;
      if (ev.type === "theme_changed") {
        document.documentElement.setAttribute("data-theme", ev.resolvedTheme);
        return;
      }
      if (ev.type === "file_changed") {
        publishFileChanged(ev.filePath);
        setFileChangedSignal({ filePath: ev.filePath, seq: ++fileChangeSeqRef.current });
        return;
      }
      if (ev.type === "project_path_changed") {
        for (const c of ev.changes) {
          publishProjectPathChange({ root: ev.projectRoot, from: c.from, to: c.to, directory: true });
        }
        return;
      }
      if (ev.type === "project_file_deleted") {
        publishProjectFileDeleted({ root: ev.projectRoot, path: ev.path, directory: true });
        return;
      }
      if (ev.type === "draft_proposed" || ev.type === "draft_updated") {
        const root = groupCtxRef.current.projectRoot;
        const matchesProject = ev.draft.projectRoot
          ? sameWorkspacePath(ev.draft.projectRoot, root)
          : Boolean(ev.draft.filePath && root && isPathWithinRoot(ev.draft.filePath, root));
        if (!matchesProject) return;
        setDrafts((prev) => {
          if (ev.type === "draft_proposed") {
            return [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)];
          }
          return prev.some((d) => d.draftId === ev.draft.draftId)
            ? prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d))
            : [ev.draft, ...prev];
        });
        return;
      }
      if (ev.type === "workbench_focus") {
        const root = groupCtxRef.current.projectRoot;
        if (!root || !sameWorkspacePath(ev.projectRoot, root)) return;
        publishWorkbenchFocus({
          projectRoot: ev.projectRoot,
          view: ev.view,
          path: ev.path,
          relativePath: ev.relativePath,
          draftId: ev.draftId,
          anchor: ev.anchor,
        });
        return;
      }
      if (ev.type === "browser_download_updated") {
        window.dispatchEvent(
          new CustomEvent("veloom:browser-download", {
            detail: {
              id: ev.id,
              fileName: ev.fileName,
              savePath: ev.savePath,
              receivedBytes: ev.receivedBytes,
              totalBytes: ev.totalBytes,
              state: ev.state,
            },
          })
        );
        return;
      }
      if (ev.type === "browser_open_url" && typeof ev.url === "string") {
        setRequestedWebUrl({ url: ev.url, seq: ++webUrlSeqRef.current });
      }
    });

    const onOpenWebUrl = (e: Event) => {
      const url = (e as CustomEvent<{ url?: string }>).detail?.url;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        setRequestedWebUrl({ url, seq: ++webUrlSeqRef.current });
      }
    };
    window.addEventListener("veloom:open-web-url", onOpenWebUrl);

    return () => {
      unsubChat?.();
      window.removeEventListener("veloom:open-web-url", onOpenWebUrl);
    };
  }, []);

  // Hydrate & live-sync sidechats and subagents for the detached window's activeSessionId
  useEffect(() => {
    const sid = groupCtx.activeSessionId;
    const agent = tryGetVeloomClient()?.agent;
    if (!sid || !agent) {
      setSidechats([]);
      setSubagents([]);
      return;
    }
    let active = true;
    if (typeof agent.listSidechats === "function") {
      void agent
        .listSidechats(sid)
        .then((list) => {
          if (active && Array.isArray(list)) setSidechats(list);
        })
        .catch(() => {});
    }
    if (typeof agent.listSubagents === "function") {
      void agent
        .listSubagents(sid)
        .then((list) => {
          if (active && Array.isArray(list)) setSubagents(list);
        })
        .catch(() => {});
    }

    const unsubSidechat = agent.onSidechatEvent?.((event) => {
      if (!active) return;
      const parentSid =
        event.type === "thread_created" || event.type === "thread_updated"
          ? event.thread.parentSessionId
          : event.parentSessionId;
      if (parentSid !== sid) return;
      setSidechats((prev) => applySidechatStreamEvent(prev, event, sid));
    });

    const unsubSubagents = agent.onSubagentsUpdated?.((payload) => {
      if (!active || payload.parentSessionId !== sid) return;
      setSubagents(Array.isArray(payload.subagents) ? payload.subagents : []);
    });

    return () => {
      active = false;
      unsubSidechat?.();
      unsubSubagents?.();
    };
  }, [groupCtx.activeSessionId]);

  const handleRemoteGroupApplied = useCallback((payload: WorkbenchStateUpdatePayload) => {
    setGroupCtx((prev) => {
      const next: DetachedGroupContext = {
        projectId: payload.group.projectId,
        projectRoot: payload.group.projectRoot,
        projectName: payload.group.projectName,
        activeSessionId: payload.group.activeSessionId,
      };
      if (
        prev.projectId === next.projectId &&
        prev.projectRoot === next.projectRoot &&
        prev.projectName === next.projectName &&
        prev.activeSessionId === next.activeSessionId
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const handleTabsChange = useCallback((next: WorkbenchTabs) => {
    tabsStateRef.current = next;
    const detachableIds = next.tabs.filter((tab) => tab.kind !== "guide").map((tab) => tab.id);
    const nextIds = detachableIds.length > 0 ? detachableIds : next.tabs.map((tab) => tab.id);
    const activeTab =
      next.tabs.find((tab) => tab.id === next.activeTabId) ??
      next.tabs.find((tab) => tab.kind !== "guide") ??
      next.tabs[0];
    const activeTitle = activeTab && activeTab.kind !== "guide" ? activeTab.title : null;
    const activeIconKind =
      activeTab && activeTab.kind !== "guide" ? resolveTabDragIconKind(activeTab) : undefined;
    setDragMeta((prev) =>
      prev.tabIds.length === nextIds.length &&
      prev.tabIds.every((id, idx) => id === nextIds[idx]) &&
      prev.activeTitle === activeTitle &&
      prev.activeIconKind === activeIconKind
        ? prev
        : { tabIds: nextIds, activeTitle, activeIconKind }
    );
  }, []);

  const handleDockSyncChange = useCallback((sync: WorkbenchDockSyncApi) => {
    dockSyncRef.current = sync;
    setDockContext((prev) => (prev === sync.dockContext ? prev : sync.dockContext));
  }, []);

  const newChatLabel = t("dr.wb.newChatLabel");
  const recentSessions = dockContext?.recentSessions ?? [];
  const defaultSendTarget = useMemo<DetachedSendToAiTargetSelection>(
    () =>
      resolveDefaultSendTarget({
        projectId: groupCtx.projectId,
        mainNavTab: dockContext?.mainNavTab ?? null,
        mainProjectId: dockContext?.mainProjectId ?? null,
        mainActiveSessionId: dockContext?.mainActiveSessionId ?? null,
        mainActiveSessionTitle: dockContext?.mainActiveSessionTitle ?? null,
        originKind: dockContext?.originKind ?? null,
        originSessionId: dockContext?.originSessionId ?? null,
        recentSessions,
        newChatLabel,
      }),
    [
      groupCtx.projectId,
      dockContext?.mainNavTab,
      dockContext?.mainProjectId,
      dockContext?.mainActiveSessionId,
      dockContext?.mainActiveSessionTitle,
      dockContext?.originKind,
      dockContext?.originSessionId,
      recentSessions,
      newChatLabel,
    ]
  );

  useEffect(() => {
    if (!selectedTargetOverride) return;
    if (selectedTargetOverride.projectId !== groupCtx.projectId) {
      setSelectedTargetOverride(null);
      return;
    }
    if (selectedTargetOverride.target.mode !== "session" || !dockContext) return;
    const targetId = selectedTargetOverride.target.sessionId;
    if (!targetId || !dockContext.recentSessions.some((session) => session.id === targetId)) {
      setSelectedTargetOverride(null);
    }
  }, [selectedTargetOverride, groupCtx.projectId, dockContext]);

  const resolvedOverride = useMemo<DetachedSendToAiTargetSelection | null>(() => {
    if (!selectedTargetOverride || selectedTargetOverride.projectId !== groupCtx.projectId) {
      return null;
    }
    const { target } = selectedTargetOverride;
    if (target.mode === "new_chat") {
      return { mode: "new_chat", sessionId: null, label: newChatLabel };
    }
    if (target.mode === "session") {
      const targetId = target.sessionId;
      if (!targetId) return null;
      if (dockContext) {
        const matched = dockContext.recentSessions.find((session) => session.id === targetId);
        if (!matched) return null;
        return {
          mode: "session",
          sessionId: targetId,
          label: matched.title.trim() || target.label || newChatLabel,
        };
      }
    }
    return target;
  }, [selectedTargetOverride, groupCtx.projectId, dockContext, newChatLabel]);

  const effectiveTarget = resolvedOverride ?? defaultSendTarget;
  const effectiveTargetRef = useRef<DetachedSendToAiTargetSelection>(effectiveTarget);
  effectiveTargetRef.current = effectiveTarget;

  const handleSelectSendTarget = useCallback((next: DetachedSendToAiTargetSelection) => {
    effectiveTargetRef.current = next;
    setSelectedTargetOverride({ projectId: groupCtxRef.current.projectId, target: next });
  }, []);

  const mainSameProject = Boolean(
    dockContext && (dockContext.mainProjectId ?? null) === (groupCtx.projectId ?? null)
  );
  const detachedSendTarget = useMemo<DetachedSendToAiTargetProps>(
    () => ({
      targetMode: effectiveTarget.mode,
      targetSessionId: effectiveTarget.sessionId,
      targetLabel: effectiveTarget.label,
      mainActiveSessionId: dockContext?.mainActiveSessionId ?? null,
      mainSameProject,
      recentSessions,
      onSelectTarget: handleSelectSendTarget,
    }),
    [
      effectiveTarget.mode,
      effectiveTarget.sessionId,
      effectiveTarget.label,
      dockContext?.mainActiveSessionId,
      mainSameProject,
      recentSessions,
      handleSelectSendTarget,
    ]
  );

  const handleCloseEmptyDetachedWindow = useCallback(() => {
    void tryGetVeloomClient()
      ?.workbench?.closeEmptyWindow?.({ windowId })
      .catch(() => {});
  }, [windowId]);

  // Forward Send-to-AI / Attach / Insert Sidechat Reply actions to main window
  const handleAskAiForSelection = useCallback(
    async (promptText: string, reference?: PromptAttachment): Promise<boolean> => {
      const ctx = groupCtxRef.current;
      const targetFields = buildForwardTargetFields(effectiveTargetRef.current);
      const ok = await forwardWorkbenchActionToMainChat(
        {
          sourceWindowId: windowId,
          projectId: ctx.projectId,
          projectRoot: ctx.projectRoot,
          projectName: ctx.projectName,
          ...targetFields,
          focusMainWindow: true,
          action: {
            type: "send_selection",
            text: promptText,
            sourceLabel: reference?.name,
            filePath: reference?.path,
            relativePath: reference?.relativePath,
          },
        },
        { silentToast: true }
      );
      if (!ok) {
        pushFloatingToast(t("dr.wb.forwardFailed"), { scope: "right", tone: "error" });
      }
      return ok;
    },
    [windowId, t]
  );

  const handleAttachToMainChat = useCallback(
    async (attachment: PromptAttachment): Promise<boolean> => {
      const ctx = groupCtxRef.current;
      const targetFields = buildForwardTargetFields(effectiveTargetRef.current);
      const ok = await forwardWorkbenchActionToMainChat(
        {
          sourceWindowId: windowId,
          projectId: ctx.projectId,
          projectRoot: ctx.projectRoot,
          projectName: ctx.projectName,
          ...targetFields,
          focusMainWindow: true,
          action: {
            type: "attach_file",
            filePath: attachment.path ?? attachment.relativePath ?? attachment.name,
            relativePath: attachment.relativePath,
            name: attachment.name,
            attachment,
          },
        },
        { silentToast: true }
      );
      if (!ok) {
        pushFloatingToast(t("dr.wb.forwardFailed"), { scope: "right", tone: "error" });
      }
      return ok;
    },
    [windowId, t]
  );

  const handleInsertSidechatReply = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      const ctx = groupCtxRef.current;
      const targetFields = buildForwardTargetFields(effectiveTargetRef.current);
      const activeTab = tabsStateRef.current.tabs.find((tab) => tab.id === tabsStateRef.current.activeTabId);
      const sidechatId = activeTab?.kind === "sidechat" ? activeTab.sidechatId : "";
      const actionSessionId =
        (targetFields.targetSessionMode === "new_chat" ? null : targetFields.sessionId) ??
        ctx.activeSessionId ??
        undefined;
      void forwardWorkbenchActionToMainChat({
        sourceWindowId: windowId,
        projectId: ctx.projectId,
        projectRoot: ctx.projectRoot,
        projectName: ctx.projectName,
        ...targetFields,
        focusMainWindow: true,
        action: {
          type: "insert_sidechat_reply",
          sidechatId,
          text: clean,
          ...(actionSessionId ? { sessionId: actionSessionId } : {}),
        },
      });
    },
    [windowId]
  );

  const handleOpenInlineAiReply = useCallback(() => {
    const ctx = groupCtxRef.current;
    if (!ctx.activeSessionId) return;
    void forwardWorkbenchActionToMainChat(
      {
        sourceWindowId: windowId,
        projectId: ctx.projectId,
        projectRoot: ctx.projectRoot,
        projectName: ctx.projectName,
        sessionId: ctx.activeSessionId,
        targetSessionMode: "session",
        focusMainWindow: true,
        action: {
          type: "open_session",
          sessionId: ctx.activeSessionId,
          focusComposer: true,
        },
      },
      { silentToast: true }
    );
  }, [windowId]);

  const handleOpenSidechat = useCallback(
    async (replaceGuideId?: string) => {
      const sid = groupCtxRef.current.activeSessionId;
      const createSidechat = tryGetVeloomClient()?.agent?.createSidechat;
      if (!sid) {
        pushFloatingToast(t("apt.sidechat.noSessionToast"), { scope: "right", tone: "info" });
        return;
      }
      if (typeof createSidechat !== "function") return;
      try {
        const res = await createSidechat({ parentSessionId: sid });
        if (res?.ok && res.thread) {
          setSidechats((prev) =>
            prev.some((item) => item.id === res.thread!.id) ? prev : [...prev, res.thread!]
          );
          setRequestedSidechat({
            sidechatId: res.thread.id,
            sessionId: sid,
            title: res.thread.title,
            replaceGuideId,
            seq: Date.now(),
          });
        }
      } catch {
        // ignore sidechat creation failure
      }
    },
    [t]
  );

  // Chrome-aligned detached window keyboard shortcuts:
  // Cmd/Ctrl+W closes active tab, Cmd/Ctrl+Shift+W closes window, Cmd/Ctrl+T opens new tab,
  // Ctrl+Tab / Ctrl+Shift+Tab & Cmd/Ctrl+1..9 cycle/select tabs.
  useEffect(() => {
    const isMac = detectPlatform() === "darwin";
    const unsubCommand = tryGetVeloomClient()?.workbench?.onWindowCommand?.((payload) => {
      if (!mountedRef.current || payload?.windowId !== windowId) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      if (payload.command === "close_active_tab") {
        tabActionsRef.current?.closeActiveTab();
      } else if (payload.command === "new_tab") {
        tabActionsRef.current?.openNewTab();
      } else if (payload.command === "close_window") {
        void tryGetVeloomClient()
          ?.workbench?.requestCloseWindow?.({ windowId })
          .catch(() => {});
      }
    });

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing || ev.repeat) return;
      if (document.querySelector('[role="alertdialog"]')) return;
      const targetEl = ev.target instanceof HTMLElement ? ev.target : null;
      const inTerminal = Boolean(targetEl?.closest(".xterm"));
      const primaryMod = isMac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;

      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key === "Tab") {
        ev.preventDefault();
        tabActionsRef.current?.cycleTab(ev.shiftKey ? -1 : 1);
        return;
      }
      if (isMac && ev.metaKey && ev.altKey && !ev.ctrlKey && !ev.shiftKey) {
        if (ev.key === "ArrowRight") {
          ev.preventDefault();
          tabActionsRef.current?.cycleTab(1);
          return;
        }
        if (ev.key === "ArrowLeft") {
          ev.preventDefault();
          tabActionsRef.current?.cycleTab(-1);
          return;
        }
      }
      if (!primaryMod || ev.altKey) return;
      // On Windows/Linux, let Ctrl+W/Ctrl+T reach interactive terminal shells/vim unimpeded
      if (!isMac && inTerminal) return;

      const lower = ev.key.toLowerCase();
      if (lower === "w") {
        ev.preventDefault();
        if (ev.shiftKey) {
          void tryGetVeloomClient()
            ?.workbench?.requestCloseWindow?.({ windowId })
            .catch(() => {});
        } else {
          tabActionsRef.current?.closeActiveTab();
        }
        return;
      }
      if (lower === "t" && !ev.shiftKey) {
        ev.preventDefault();
        tabActionsRef.current?.openNewTab();
        return;
      }
      if (!ev.shiftKey && ev.key >= "1" && ev.key <= "9") {
        ev.preventDefault();
        const num = Number(ev.key);
        if (num === 9) tabActionsRef.current?.selectLastTab();
        else tabActionsRef.current?.selectTabByIndex(num - 1);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unsubCommand?.();
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [windowId]);

  // Unified Pointer-driven custom header drag handle via UseTabStripTearOff (avoids macOS app-region drag).
  // Plain window repositioning on desktop never triggers destructive dirty/BrowserBridge prompts;
  // dropping onto another window's tabstrip/edge flushes autosaves and runs dirty/BrowserBridge guards first.
  const {
    dragging: draggingWindow,
    handlePointerDown: handleDragPointerDown,
    handleSoleTabPointerDown,
    handleDoubleClick: handleDragDoubleClick,
  } = useDetachedWindowDragHandle({
    windowId,
    tabIds: dragMeta.tabIds,
    label: dragMeta.activeTitle || groupCtx.projectName || t("dr.wb.windowTitle"),
    iconKind: dragMeta.activeIconKind,
    onPrepareDockDrop: async (ids, dropTarget) => {
      const sync = dockSyncRef.current;
      if (!sync || ids.length === 0) return { ok: true };
      const isDockingDrop = Boolean(
        dropTarget?.active &&
          (dropTarget.mode === "tabstrip" || dropTarget.mode === "edge") &&
          dropTarget.targetWindowId !== windowId
      );
      if (isDockingDrop) {
        const prep = await prepareTabsForMigration(tabsStateRef.current.tabs, ids);
        return {
          ok: prep.ok,
          transferSnapshots: prep.transferSnapshots,
          migratedTerminalTabIds: prep.migratedTerminalTabIds,
          hadPrompt: prep.hadPrompt,
        };
      }
      const terminalIds = tabsStateRef.current.tabs
        .filter((tab) => tab.kind === "terminal" && ids.includes(tab.id))
        .map((tab) => tab.id);
      const snapshots = await sync.captureSnapshotsForTabs(ids);
      for (const id of terminalIds) markTerminalMigrating(id);
      return { ok: true, transferSnapshots: snapshots, migratedTerminalTabIds: terminalIds };
    },
  });

  const platform = detectPlatform();

  return (
    <ToastScopeProvider scope="right">
      <div
        className={styles.shell}
        data-testid="detached-workbench-window"
        data-window-id={windowId}
        data-platform={platform}
      >
        <div className={styles.body}>
          <RightWorkbenchPane
            windowId={windowId}
            detached
            detachedPlatform={platform}
            windowDragging={draggingWindow}
            onWindowDragPointerDown={handleDragPointerDown}
            onSoleTabWindowDragPointerDown={handleSoleTabPointerDown}
            onWindowDragDoubleClick={handleDragDoubleClick}
            tabActionsRef={tabActionsRef}
            suppressToastViewport
            onRemoteGroupApplied={handleRemoteGroupApplied}
            onDockSyncChange={handleDockSyncChange}
            onTabsChange={handleTabsChange}
            visible
            projectId={groupCtx.projectId}
            activeSessionId={groupCtx.activeSessionId}
            projectRoot={groupCtx.projectRoot}
            projectName={groupCtx.projectName}
            requestedWebUrl={requestedWebUrl}
            onConsumeRequestedWebUrl={() => setRequestedWebUrl(null)}
            requestedSidechat={requestedSidechat}
            onConsumeRequestedSidechat={() => setRequestedSidechat(null)}
            onOpenSidechat={(replaceGuideId) => void handleOpenSidechat(replaceGuideId)}
            sidechats={sidechats}
            onSendSidechatMessage={async (sidechatId, text) =>
              tryGetVeloomClient()?.agent?.sendSidechatMessage?.(sidechatId, text)
            }
            onStopSidechat={async (sidechatId) => tryGetVeloomClient()?.agent?.stopSidechat?.(sidechatId)}
            onInsertSidechatReply={handleInsertSidechatReply}
            enterKeyMode={enterKeyMode}
            subagentCollab={{
              subagents,
              onInterruptSubagent: async (agentId) =>
                tryGetVeloomClient()?.agent?.interruptSubagent?.(agentId),
              onSendSubagentMessage: async (agentId, text) =>
                tryGetVeloomClient()?.agent?.sendSubagentMessage?.(agentId, text),
            }}
            fileChangedSignal={fileChangedSignal}
            fullscreen={false}
            onToggleFullscreen={() => {}}
            onCollapse={handleCloseEmptyDetachedWindow}
            drafts={drafts}
            onRefreshDrafts={refreshDrafts}
            onOpenInlineAiReply={handleOpenInlineAiReply}
            onAskAiForSelection={handleAskAiForSelection}
            allowChatTodo={true}
            detachedSendTarget={detachedSendTarget}
            onAttachFileToChat={handleAttachToMainChat}
            onAttachImageToChat={handleAttachToMainChat}
          />
        </div>

        <FloatingToastViewport scope="right" />
        <FloatingToastViewport scope="app" />
        <ConfirmDialogHost />
      </div>
    </ToastScopeProvider>
  );
}
