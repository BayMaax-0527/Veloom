import type { LoomActionItem } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushAllAutoSaves } from "../components/AutoSaveRegistry.js";
import { type LoomWorkspaceSnapshot, progressText, toSnapshot } from "../components/CoreOverview.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import { formatIpcError } from "./ErrorMessages.js";

const CLOSED_TODO_STATUSES = new Set<LoomActionItem["status"]>([
  "completed",
  "completed_manually",
  "dismissed",
  "rejected_as_wrong",
  "cancelled_source_deleted",
]);

function isOpenTodoStatus(status: LoomActionItem["status"]): boolean {
  return !CLOSED_TODO_STATUSES.has(status);
}

function isTodoSnoozed(action: LoomActionItem, nowMs: number): boolean {
  if (!action.snoozedUntil) return false;
  const ts = Date.parse(action.snoozedUntil);
  return Number.isFinite(ts) && ts > nowMs;
}

export interface UseLoomStateParams {
  activeProjectId: string | null;
  navTab: AppNavTab;
  loomEnabledPreference?: boolean;
  recordVisitRef: React.MutableRefObject<() => void>;
  onSelectChatWithPrompt: (prompt: string) => void;
  setSessionToast: (msg: string | null) => void;
}

export function useLoomState(params: UseLoomStateParams) {
  const { activeProjectId, navTab, loomEnabledPreference, setSessionToast } = params;

  const [loom2Snapshot, setLoom2Snapshot] = useState<LoomWorkspaceSnapshot | null>(null);
  const [loom2Actions, setLoom2Actions] = useState<LoomActionItem[]>([]);
  const [todoNowMs, setTodoNowMs] = useState(Date.now);
  const latestLoomRequest = useRef(0);
  const [loom2Error, setLoom2Error] = useState("");
  const [loom2Loading, setLoom2Loading] = useState(false);
  const [loom2RunningCycle, setLoom2RunningCycle] = useState(false);
  const setLoom2Feedback = useCallback((next: { tone: "info" | "error"; text: string } | null) => {
    if (!next?.text) return;
    pushFloatingToast(next.text, { tone: next.tone === "error" ? "error" : "info" });
  }, []);
  const [loom2RefreshSignal, setLoom2RefreshSignal] = useState(0);

  const loomEnabled = loom2Snapshot?.options.enabled ?? Boolean(loomEnabledPreference);

  const refreshLoom2State = useCallback(async (_projectIdOverride?: string | null) => {
    const request = ++latestLoomRequest.current;
    const loom2 = tryGetVeloomClient()?.loom2;
    if (!loom2) {
      setLoom2Snapshot(null);
      setLoom2Actions([]);
      return;
    }
    setLoom2Loading(true);
    try {
      const snap = toSnapshot(await loom2.core.overview());
      if (latestLoomRequest.current !== request) return;
      setLoom2Snapshot(snap);
      setLoom2Error("");
      setLoom2Actions(snap.actions.filter((a) => a.status !== "deleted"));
    } catch (e) {
      if (latestLoomRequest.current !== request) return;
      setLoom2Error(formatIpcError(e, t("ah.loom.loadStateFailed")));
      setLoom2Snapshot(null);
      setLoom2Actions([]);
    } finally {
      if (latestLoomRequest.current === request) setLoom2Loading(false);
    }
  }, []);

  // A directory or account may have disappeared while another app was active.
  // Recheck the projection only. This never runs extraction or contacts the model.
  useEffect(() => {
    const refresh = () => {
      void refreshLoom2State();
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refreshLoom2State]);

  const lastTab = useRef(navTab);
  useEffect(() => {
    if (navTab !== lastTab.current && (navTab === "todo" || navTab === "loom" || navTab === "chat")) {
      void refreshLoom2State();
    }
    lastTab.current = navTab;
  }, [navTab, refreshLoom2State]);

  const handleRunLoom2FastCycle = useCallback(async () => {
    if (loom2RunningCycle || !(await flushAllAutoSaves("loom"))) return;
    setLoom2RunningCycle(true);
    try {
      const report = await getVeloomClient().loom2.core.run();
      if (report.status === "completed") {
        setLoom2Feedback({ tone: "info", text: progressText(report) });
      } else if (report.status !== "partial" || navTab !== "loom") {
        setLoom2Feedback({ tone: report.status === "failed" ? "error" : "info", text: progressText(report) });
      }
    } catch (e) {
      setLoom2Feedback({ tone: "error", text: formatIpcError(e, t("ah.loom.updateFailed")) });
    } finally {
      await refreshLoom2State();
      setLoom2RunningCycle(false);
    }
  }, [loom2RunningCycle, navTab, refreshLoom2State, setLoom2Feedback]);

  useEffect(() => {
    let timer: number | undefined;
    const updateClock = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setTodoNowMs(now);
      let next = Infinity;
      for (const action of loom2Actions) {
        if (!action.snoozedUntil || !isOpenTodoStatus(action.status)) continue;
        const expiry = Date.parse(action.snoozedUntil);
        if (expiry > now && expiry < next) next = expiry;
      }
      if (Number.isFinite(next)) timer = window.setTimeout(updateClock, Math.min(next - now, 2_147_483_647));
    };
    updateClock();
    window.addEventListener("focus", updateClock);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", updateClock);
    };
  }, [loom2Actions]);

  const pendingTodoCount = useMemo(
    () => loom2Actions.filter((a) => isOpenTodoStatus(a.status) && !isTodoSnoozed(a, todoNowMs)).length,
    [loom2Actions, todoNowMs]
  );

  useEffect(() => {
    const onTodoMutated = () => {
      void refreshLoom2State(activeProjectId);
    };
    window.addEventListener("veloom:todo-mutated", onTodoMutated);
    return () => window.removeEventListener("veloom:todo-mutated", onTodoMutated);
  }, [activeProjectId, refreshLoom2State]);

  const confirmDiscardLoomDirty = useCallback(async (): Promise<boolean> => {
    return flushAllAutoSaves("loom");
  }, []);

  const handleDistillContentToLoom = useCallback(
    async (snippet: string, sourceLabel: string) => {
      try {
        const domainScope =
          activeProjectId && loom2Snapshot?.options.selection.personalProjectIds?.includes(activeProjectId)
            ? "personal"
            : "work";
        const saved = await getVeloomClient().quickInbox.submit({
          projectId: activeProjectId ?? undefined,
          domainScope,
          text: sourceLabel + "\n" + snippet,
        });
        if (!saved.ok) throw new Error(saved.error || t("ah.loom.captureFailedShort"));
        setSessionToast(
          loom2Snapshot?.options.selection.captures
            ? t("ah.loom.capturedWillDistill")
            : t("ah.loom.capturedScopeOff")
        );
      } catch (error) {
        setSessionToast(formatIpcError(error, t("ah.loom.captureFailed")));
      }
    },
    [activeProjectId, loom2Snapshot, setSessionToast]
  );

  const handleCreateTodoFromMessage = useCallback(
    async (snippet: string, sourceLabel: string, domainScope: "work" | "personal") => {
      const firstLine = snippet
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*|^\s*[-*•]\s*|\*\*/g, "").trim())
        .find((line) => line.length > 0);
      const rawTitle = firstLine || sourceLabel || t("ah.loom.defaultFollowUpTitle");
      const title = rawTitle.length > 48 ? `${rawTitle.slice(0, 47)}…` : rawTitle;
      const notes = snippet.trim().slice(0, 1500);
      try {
        await getVeloomClient().loom2.createManualTodo({
          title,
          domainScope,
          notes,
        });
        await refreshLoom2State();
        setSessionToast(
          t("ah.loom.convertedToTodo", {
            domain: t(domainScope === "personal" ? "ah.personal" : "ah.work"),
            title,
          })
        );
      } catch (err) {
        setSessionToast(
          err instanceof Error
            ? t("ah.loom.createTodoFailedDetail", { detail: err.message })
            : t("ah.loom.createTodoFailed")
        );
      }
    },
    [refreshLoom2State, setSessionToast]
  );

  return {
    loomEnabled,
    loom2Snapshot,
    loom2Actions,
    loom2Loading,
    loom2Error,
    loom2RunningCycle,
    loom2RefreshSignal,
    setLoom2RefreshSignal,
    pendingTodoCount,
    refreshLoom2State,
    handleRunLoom2FastCycle,
    confirmDiscardLoomDirty,
    handleDistillContentToLoom,
    handleCreateTodoFromMessage,
  };
}
