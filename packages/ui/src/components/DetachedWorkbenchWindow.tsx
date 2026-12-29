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
  WorkbenchStateUpdatePayload,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { Folder, GripHorizontal, PanelRightClose } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { applySidechatStreamEvent } from "../app/UseAgentPowerTools.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import styles from "./DetachedWorkbenchWindow.module.css";
import { FloatingToastViewport, ToastScopeProvider } from "./FloatingToast.js";
import { RightWorkbenchPane, type WorkbenchDockSyncApi } from "./RightWorkbenchPane.js";
import type { SidechatTabRequest, WorkbenchTabs } from "./RightWorkbenchTypes.js";
import {
  forwardWorkbenchActionToMainChat,
  markTerminalMigrating,
  rollbackMigratingTerminals,
} from "./UseWorkbenchDockSync.js";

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
  const [draggingWindow, setDraggingWindow] = useState(false);

  const fileChangeSeqRef = useRef(0);
  const webUrlSeqRef = useRef(0);
  const groupCtxRef = useRef(groupCtx);
  groupCtxRef.current = groupCtx;
  const tabsStateRef = useRef<WorkbenchTabs>({ tabs: [], activeTabId: "" });
  const dockSyncRef = useRef<WorkbenchDockSyncApi | null>(null);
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
    const settings = window.veloom?.settings;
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
    if (!root || typeof window.veloom?.files?.listDrafts !== "function") {
      setDrafts([]);
      return;
    }
    try {
      const list = await window.veloom.files.listDrafts(root);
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
    const unsubChat = window.veloom?.chat?.onEvent?.((ev) => {
      if (!mountedRef.current || !ev) return;
      if (ev.type === "theme_changed") {
        document.documentElement.setAttribute("data-theme", ev.resolvedTheme);
        return;
      }
      if (ev.type === "file_changed") {
        setFileChangedSignal({ filePath: ev.filePath, seq: ++fileChangeSeqRef.current });
        return;
      }
      if (ev.type === "draft_proposed") {
        if (ev.draft.projectRoot !== groupCtxRef.current.projectRoot) return;
        setDrafts((prev) => [ev.draft, ...prev.filter((d) => d.draftId !== ev.draft.draftId)]);
        return;
      }
      if (ev.type === "draft_updated") {
        setDrafts((prev) => prev.map((d) => (d.draftId === ev.draft.draftId ? ev.draft : d)));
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
    const agent = window.veloom?.agent;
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
  }, []);

  const handleDockSyncChange = useCallback((sync: WorkbenchDockSyncApi) => {
    dockSyncRef.current = sync;
  }, []);

  const handleCloseEmptyDetachedWindow = useCallback(() => {
    void window.veloom?.workbench?.closeEmptyWindow?.({ windowId }).catch(() => {});
  }, [windowId]);

  // Forward Send-to-AI / Attach / Insert Sidechat Reply actions to main window
  const handleAskAiForSelection = useCallback(
    async (promptText: string, reference?: PromptAttachment): Promise<boolean> => {
      const ctx = groupCtxRef.current;
      return forwardWorkbenchActionToMainChat({
        sourceWindowId: windowId,
        projectId: ctx.projectId,
        projectRoot: ctx.projectRoot,
        projectName: ctx.projectName,
        sessionId: ctx.activeSessionId,
        focusMainWindow: true,
        action: {
          type: "send_selection",
          text: promptText,
          sourceLabel: reference?.name,
          filePath: reference?.path,
          relativePath: reference?.relativePath,
        },
      });
    },
    [windowId]
  );

  const handleAttachToMainChat = useCallback(
    (attachment: PromptAttachment) => {
      const ctx = groupCtxRef.current;
      void forwardWorkbenchActionToMainChat({
        sourceWindowId: windowId,
        projectId: ctx.projectId,
        projectRoot: ctx.projectRoot,
        projectName: ctx.projectName,
        sessionId: ctx.activeSessionId,
        focusMainWindow: true,
        action: {
          type: "attach_file",
          filePath: attachment.path ?? attachment.relativePath ?? attachment.name,
          relativePath: attachment.relativePath,
          name: attachment.name,
          attachment,
        },
      });
    },
    [windowId]
  );

  const handleInsertSidechatReply = useCallback(
    (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      const ctx = groupCtxRef.current;
      const activeTab = tabsStateRef.current.tabs.find((tab) => tab.id === tabsStateRef.current.activeTabId);
      const sidechatId = activeTab?.kind === "sidechat" ? activeTab.sidechatId : "";
      void forwardWorkbenchActionToMainChat({
        sourceWindowId: windowId,
        projectId: ctx.projectId,
        projectRoot: ctx.projectRoot,
        projectName: ctx.projectName,
        sessionId: ctx.activeSessionId,
        focusMainWindow: true,
        action: {
          type: "insert_sidechat_reply",
          sidechatId,
          text: clean,
          sessionId: ctx.activeSessionId ?? undefined,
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

  const handleOpenSidechat = useCallback(async (replaceGuideId?: string) => {
    const sid = groupCtxRef.current.activeSessionId;
    const createSidechat = window.veloom?.agent?.createSidechat;
    if (!sid || typeof createSidechat !== "function") return;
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
  }, []);

  // Pointer-driven custom header drag handle (avoids macOS -webkit-app-region: drag swallowing pointerup)
  const handleDragPointerDown = useCallback<React.PointerEventHandler<HTMLButtonElement>>(
    (e) => {
      if (e.button !== 0) return;
      const api = window.veloom?.workbench;
      if (!api?.dragStart || !api?.dragEnd) return;

      const target = e.currentTarget;
      const pointerId = e.pointerId;
      const startX = e.screenX;
      const startY = e.screenY;
      const offsetX = e.clientX;
      const offsetY = e.clientY;
      let started = false;
      let finished = false;
      let rafId: number | null = null;
      let latestScreenX = startX;
      let latestScreenY = startY;

      try {
        target.setPointerCapture(pointerId);
      } catch {
        // ignore synthetic test pointer events without active pointer id
      }

      const cleanupListeners = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown);
        try {
          if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
        } catch {
          // ignore
        }
        setDraggingWindow(false);
      };

      const finishDrag = async (cancelled: boolean) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        if (!started) return;
        const allTabIds = tabsStateRef.current.tabs.map((tab) => tab.id);
        const terminalIds = tabsStateRef.current.tabs
          .filter((tab) => tab.kind === "terminal")
          .map((tab) => tab.id);
        let transferSnapshots = {};
        if (!cancelled && dockSyncRef.current) {
          transferSnapshots = await dockSyncRef.current.captureSnapshotsForTabs(allTabIds);
          for (const id of terminalIds) markTerminalMigrating(id);
        }
        try {
          const res = await api.dragEnd({
            sourceWindowId: windowId,
            cancelled,
            cursorScreenPoint: { x: latestScreenX, y: latestScreenY },
            transferSnapshots: cancelled ? undefined : transferSnapshots,
          });
          if (cancelled || (res.action !== "docked" && res.action !== "merged")) {
            rollbackMigratingTerminals(terminalIds);
          }
        } catch {
          rollbackMigratingTerminals(terminalIds);
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (finished) return;
        latestScreenX = ev.screenX;
        latestScreenY = ev.screenY;
        if (!started) {
          if (Math.hypot(ev.screenX - startX, ev.screenY - startY) < 4) return;
          started = true;
          setDraggingWindow(true);
          const tabIds = tabsStateRef.current.tabs.map((tab) => tab.id);
          const label = groupCtxRef.current.projectName || t("dr.wb.windowTitle");
          void api
            .dragStart({
              sourceWindowId: windowId,
              mode: "window",
              tabIds,
              label,
              cursorScreenPoint: { x: ev.screenX, y: ev.screenY },
              windowOffset: { x: offsetX, y: offsetY },
            })
            .catch(() => {});
        }
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            if (finished) return;
            void api.moveWindow?.({
              windowId,
              x: Math.round(latestScreenX - offsetX),
              y: Math.round(latestScreenY - offsetY),
            });
            void api.dragMove?.({
              sourceWindowId: windowId,
              cursorScreenPoint: { x: latestScreenX, y: latestScreenY },
            });
          });
        }
      };

      const onPointerUp = () => {
        void finishDrag(false);
      };
      const onPointerCancel = () => {
        void finishDrag(true);
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          void finishDrag(true);
        }
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown);
    },
    [windowId, t]
  );

  const platform = detectPlatform();
  const projectBadgeLabel = groupCtx.projectName || t("dr.wb.noProjectBadge");
  const projectBadgeAria = groupCtx.projectName
    ? t("dr.wb.projectBadgeAria", { project: groupCtx.projectName })
    : t("dr.wb.noProjectBadge");

  return (
    <ToastScopeProvider scope="right">
      <div className={styles.shell} data-testid="detached-workbench-window" data-window-id={windowId}>
        <header
          className={styles.header}
          data-platform={platform}
          role="toolbar"
          aria-label={t("dr.wb.detachedToolbarAria")}
        >
          <span
            className={styles.projectBadge}
            role="note"
            data-testid="detached-project-badge"
            data-empty={!groupCtx.projectName ? "true" : undefined}
            aria-label={projectBadgeAria}
            title={groupCtx.projectRoot || projectBadgeLabel}
          >
            <Folder size={12} aria-hidden="true" />
            <span className={styles.projectName}>{projectBadgeLabel}</span>
          </span>

          <button
            type="button"
            className={styles.dragHandle}
            data-testid="detached-window-drag-handle"
            data-dragging={draggingWindow ? "true" : undefined}
            title={t("dr.wb.dockDragHandle")}
            aria-label={t("dr.wb.dockDragHandle")}
            onPointerDown={handleDragPointerDown}
          >
            <GripHorizontal size={14} aria-hidden="true" />
          </button>

          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.dockButton}
              data-testid="detached-dock-to-main-btn"
              title={t("dr.wb.dockToMainTooltip")}
              aria-label={t("dr.wb.dockToMain")}
              onClick={() => void dockSyncRef.current?.dockToMain()}
            >
              <PanelRightClose size={13} aria-hidden="true" />
              <span>{t("dr.wb.dockToMain")}</span>
            </button>
          </div>
        </header>

        <div className={styles.body}>
          <RightWorkbenchPane
            windowId={windowId}
            detached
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
              window.veloom?.agent?.sendSidechatMessage?.(sidechatId, text)
            }
            onStopSidechat={async (sidechatId) => window.veloom?.agent?.stopSidechat?.(sidechatId)}
            onInsertSidechatReply={handleInsertSidechatReply}
            enterKeyMode={enterKeyMode}
            subagentCollab={{
              subagents,
              onInterruptSubagent: async (agentId) => window.veloom?.agent?.interruptSubagent?.(agentId),
              onSendSubagentMessage: async (agentId, text) =>
                window.veloom?.agent?.sendSubagentMessage?.(agentId, text),
            }}
            fileChangedSignal={fileChangedSignal}
            fullscreen={false}
            onToggleFullscreen={() => {}}
            onCollapse={handleCloseEmptyDetachedWindow}
            drafts={drafts}
            onRefreshDrafts={refreshDrafts}
            onOpenInlineAiReply={handleOpenInlineAiReply}
            onAskAiForSelection={handleAskAiForSelection}
            allowChatTodo={false}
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
