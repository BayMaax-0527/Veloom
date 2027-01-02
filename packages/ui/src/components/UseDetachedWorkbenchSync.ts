import { resolveLocalePreference, setActiveLocale } from "@veloom/shared/I18n.js";
import type { EnterKeyMode, SidechatThread, SubagentSummary, ThemePreference } from "@veloom/shared/Types";
import type { DetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { type MutableRefObject, useEffect, useMemo, useState } from "react";
import { applySidechatStreamEvent } from "../app/UseAgentPowerTools.js";
import { syncDocumentLocale } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import type { WorkbenchPaneTabActions } from "./RightWorkbenchPane.js";
import type { PlanPreviewRequest, WorkbenchTabs } from "./RightWorkbenchTypes.js";

export function resolveDetachedTheme(pref: ThemePreference | undefined): "light" | "dark" {
  if (pref === "dark") return "dark";
  if (pref === "light") return "light";
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function detectDetachedPlatform(): "darwin" | "other" {
  if (typeof navigator === "undefined") return "other";
  return /mac/i.test(navigator.platform || navigator.userAgent) ? "darwin" : "other";
}

export function applyDetachedTypographyAndTheme(params: {
  theme: ThemePreference;
  contentFontSize?: number;
  codeFontSize?: number;
}): void {
  document.documentElement.setAttribute("data-theme", resolveDetachedTheme(params.theme));
  if (typeof params.contentFontSize === "number") {
    document.documentElement.style.setProperty(
      "--vl-content-font-size",
      `calc(${params.contentFontSize}px * var(--vl-font-scale, 1))`
    );
  }
  if (typeof params.codeFontSize === "number") {
    document.documentElement.style.setProperty(
      "--vl-code-font-size",
      `calc(${params.codeFontSize}px * var(--vl-font-scale, 1))`
    );
  }
}

export function useDetachedWorkbenchPreferences() {
  const [enterKeyMode, setEnterKeyMode] = useState<EnterKeyMode>("enter");
  const [themePref, setThemePref] = useState<ThemePreference>("system");
  const [loomEnabled, setLoomEnabled] = useState(false);

  useEffect(() => {
    let active = true;
    const client = tryGetVeloomClient();
    const settings = client?.settings;
    if (typeof settings?.getPreferences === "function") {
      void settings
        .getPreferences()
        .then((prefs) => {
          if (!active || !prefs) return;
          setThemePref(prefs.theme);
          applyDetachedTypographyAndTheme({
            theme: prefs.theme,
            contentFontSize: prefs.contentFontSize,
            codeFontSize: prefs.codeFontSize,
          });
          if (prefs.enterKeyMode) setEnterKeyMode(prefs.enterKeyMode);
          if (typeof prefs.loomEnabled === "boolean") setLoomEnabled(prefs.loomEnabled);
          const resolved = resolveLocalePreference(
            prefs.locale,
            typeof navigator !== "undefined" ? navigator.language : "zh-CN"
          );
          setActiveLocale(resolved);
          syncDocumentLocale(resolved);
        })
        .catch(() => {});
    }
    if (typeof client?.loom2?.core?.overview === "function") {
      void client.loom2.core
        .overview()
        .then((state) => {
          if (active && typeof state?.options?.enabled === "boolean") {
            setLoomEnabled(state.options.enabled);
          }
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

  return {
    enterKeyMode,
    setEnterKeyMode,
    themePref,
    setThemePref,
    loomEnabled,
    setLoomEnabled,
  };
}

export function useDetachedWorkbenchMultiSessionState(params: {
  activeSessionId: string | null;
  tabSessionIds: readonly string[];
  tabsStateRef: MutableRefObject<WorkbenchTabs>;
}) {
  const { activeSessionId, tabSessionIds, tabsStateRef } = params;
  const [sidechats, setSidechats] = useState<SidechatThread[]>([]);
  const [subagents, setSubagents] = useState<SubagentSummary[]>([]);
  const [activePlanReview, setActivePlanReview] = useState<PlanPreviewRequest | null>(null);
  const [resolvedPlanReview, setResolvedPlanReview] = useState<{
    sessionId: string;
    reviewId: string;
    status: PlanPreviewRequest["status"];
  } | null>(null);

  const trackedSessionIds = useMemo(() => {
    const set = new Set<string>();
    if (activeSessionId) set.add(activeSessionId);
    for (const sid of tabSessionIds) {
      if (sid) set.add(sid);
    }
    return [...set].sort();
  }, [activeSessionId, tabSessionIds]);

  useEffect(() => {
    const agent = tryGetVeloomClient()?.agent;
    if (trackedSessionIds.length === 0 || !agent) {
      setSidechats([]);
      setSubagents([]);
      setActivePlanReview(null);
      return;
    }
    const trackedSet = new Set(trackedSessionIds);
    let active = true;
    const subagentsBySession = new Map<string, SubagentSummary[]>();
    const rebuildSubagents = () => {
      const merged = new Map<string, SubagentSummary>();
      for (const list of subagentsBySession.values()) {
        for (const item of list) merged.set(item.id, item);
      }
      setSubagents([...merged.values()]);
    };

    if (typeof agent.listSidechats === "function") {
      void Promise.all(
        trackedSessionIds.map((sid) => agent.listSidechats(sid).catch(() => [] as SidechatThread[]))
      ).then((lists) => {
        if (!active) return;
        const merged = new Map<string, SidechatThread>();
        for (const list of lists) {
          if (!Array.isArray(list)) continue;
          for (const thread of list) merged.set(thread.id, thread);
        }
        setSidechats([...merged.values()]);
      });
    }
    if (typeof agent.listSubagents === "function") {
      void Promise.all(
        trackedSessionIds.map(async (sid) => ({
          sid,
          list: await agent.listSubagents(sid).catch(() => [] as SubagentSummary[]),
        }))
      ).then((entries) => {
        if (!active) return;
        for (const entry of entries) {
          if (Array.isArray(entry.list)) subagentsBySession.set(entry.sid, entry.list);
        }
        rebuildSubagents();
      });
    }
    if (typeof agent.getWorkflowState === "function") {
      for (const sid of trackedSessionIds) {
        void agent
          .getWorkflowState(sid)
          .then((snap) => {
            if (!active || !snap) return;
            if (snap.pendingPlanReview) {
              setActivePlanReview({
                reviewId: snap.pendingPlanReview.id,
                sessionId: snap.sessionId,
                summary: snap.pendingPlanReview.summary,
                planMarkdown: snap.pendingPlanReview.planMarkdown,
                status: snap.pendingPlanReview.status,
                seq: Date.now(),
              });
            } else {
              const existingPlanTab = tabsStateRef.current.tabs.find(
                (tab): tab is Extract<typeof tab, { kind: "plan_preview" }> =>
                  tab.kind === "plan_preview" && tab.sessionId === sid && tab.status === "pending"
              );
              if (existingPlanTab && !snap.planMode) {
                setResolvedPlanReview({
                  sessionId: sid,
                  reviewId: existingPlanTab.reviewId,
                  status: "approved",
                });
              }
            }
          })
          .catch(() => {});
      }
    }

    const unsubSidechat = agent.onSidechatEvent?.((event) => {
      if (!active) return;
      const parentSid =
        event.type === "thread_created" || event.type === "thread_updated"
          ? event.thread.parentSessionId
          : event.parentSessionId;
      if (!parentSid || !trackedSet.has(parentSid)) return;
      setSidechats((prev) => applySidechatStreamEvent(prev, event, parentSid));
    });

    const unsubSubagents = agent.onSubagentsUpdated?.((payload) => {
      if (!active || !trackedSet.has(payload.parentSessionId)) return;
      subagentsBySession.set(
        payload.parentSessionId,
        Array.isArray(payload.subagents) ? payload.subagents : []
      );
      rebuildSubagents();
    });

    const unsubWorkflow = agent.onWorkflowUpdated?.((snap) => {
      if (!active || !snap || !trackedSet.has(snap.sessionId)) return;
      if (snap.pendingPlanReview) {
        setActivePlanReview({
          reviewId: snap.pendingPlanReview.id,
          sessionId: snap.sessionId,
          summary: snap.pendingPlanReview.summary,
          planMarkdown: snap.pendingPlanReview.planMarkdown,
          status: snap.pendingPlanReview.status,
          seq: Date.now(),
        });
      } else {
        setActivePlanReview((prev) => (prev?.sessionId === snap.sessionId ? null : prev));
        const pendingTab = tabsStateRef.current.tabs.find(
          (tab): tab is Extract<typeof tab, { kind: "plan_preview" }> =>
            tab.kind === "plan_preview" && tab.sessionId === snap.sessionId && tab.status === "pending"
        );
        if (pendingTab) {
          setResolvedPlanReview({
            sessionId: snap.sessionId,
            reviewId: pendingTab.reviewId,
            status: snap.planMode ? "rejected" : "approved",
          });
        }
      }
    });

    return () => {
      active = false;
      unsubSidechat?.();
      unsubSubagents?.();
      unsubWorkflow?.();
    };
  }, [trackedSessionIds, tabsStateRef]);

  return {
    sidechats,
    setSidechats,
    subagents,
    activePlanReview,
    resolvedPlanReview,
  };
}

export function useDetachedWorkbenchShortcuts(params: {
  windowId: DetachedWorkbenchWindowId;
  mountedRef: MutableRefObject<boolean>;
  tabActionsRef: MutableRefObject<WorkbenchPaneTabActions | null>;
}) {
  const { windowId, mountedRef, tabActionsRef } = params;
  useEffect(() => {
    const isMac = detectDetachedPlatform() === "darwin";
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
  }, [windowId, mountedRef, tabActionsRef]);
}
