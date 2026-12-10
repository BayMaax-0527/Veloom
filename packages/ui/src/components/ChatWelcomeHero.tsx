import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry, LoomWelcomeGreetingCache } from "../../../shared/src/Types.js";
import {
  buildWelcomeContextSnapshot,
  selectDisplayWelcomeGreeting,
  shouldRefreshWelcomeGreeting,
} from "../../../shared/src/WelcomeGreetingHelpers.js";
import type { AppState } from "../app/UseAppState.js";
import { AuthAlertPill } from "./AuthAlertPill.js";
import { ChatWelcomeLaunchpad } from "./ChatWelcomeLaunchpad.js";
import {
  buildWelcomeLaunchpadCards,
  type WelcomeCardRow,
  type WelcomeLaunchpadCard,
  type WelcomeProjectRun,
} from "./ChatWelcomeLaunchpadModel.js";

const projectAuxCache = new Map<
  string,
  { runs: WelcomeProjectRun[]; files: FileEntry[] }
>();

let globalHeroVisitCounter = 0;

export interface ChatWelcomeHeroProps {
  app: AppState;
  composerSlot: React.ReactNode;
  onOpenAuthTarget: (target: { kind: "plugins"; pluginKey: string } | { kind: "loom_connectors" }) => void;
}

export function ChatWelcomeHero({ app, composerSlot, onOpenAuthTarget }: ChatWelcomeHeroProps) {
  const {
    loom,
    ext,
    nav,
    stream,
    activeProject,
    activeProjectId,
    activeSessionId,
    errorText,
    input,
    setInput,
    setScheduleView,
    setSelectedScheduleTaskId,
    setSelectedScheduleRunId,
  } = app;

  const projectKey = activeProjectId ?? "__personal__";
  const [auxData, setAuxData] = useState<{ runs: WelcomeProjectRun[]; files: FileEntry[] }>(
    () => projectAuxCache.get(projectKey) ?? { runs: [], files: [] }
  );
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [rotationSeed, setRotationSeed] = useState(() => globalHeroVisitCounter++);
  const [liveGreetingOverride, setLiveGreetingOverride] = useState<LoomWelcomeGreetingCache | null>(null);
  const [lockedGreeting, setLockedGreeting] = useState<{ text: string; source: "llm" | "local" } | null>(null);
  const requestedDigestRef = useRef<string | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;

  // Refresh auxiliary project signals (recent scheduled runs + workspace files) quietly without frame-0 flash
  const latestRunId = stream.latestScheduleRun?.run.id ?? null;
  useEffect(() => {
    const cached = projectAuxCache.get(projectKey);
    if (cached) setAuxData(cached);
    else setAuxData({ runs: [], files: [] });

    let cancelled = false;
    const runsPromise: Promise<WelcomeProjectRun[]> =
      activeProjectId && typeof window.veloom?.schedules?.listProjectRuns === "function"
        ? window.veloom.schedules.listProjectRuns(activeProjectId).catch(() => [])
        : Promise.resolve([]);
    const filesPromise: Promise<FileEntry[]> =
      activeProject?.path && typeof window.veloom?.files?.listProjectFiles === "function"
        ? window.veloom.files.listProjectFiles(activeProject.path, false).catch(() => [])
        : Promise.resolve([]);

    void Promise.all([runsPromise, filesPromise]).then(([runs, files]) => {
      if (cancelled) return;
      const next = { runs: runs.slice(0, 8), files: files.slice(0, 30) };
      projectAuxCache.set(projectKey, next);
      setAuxData(next);
    });
    return () => {
      cancelled = true;
    };
  }, [projectKey, activeProjectId, activeProject?.path, latestRunId]);

  // Keep time period accurate if user leaves New Chat open across hours
  useEffect(() => {
    const timer = window.setInterval(() => setClockMs(Date.now()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Rotate calmly on fresh session/project entry
  const prevEntryKeyRef = useRef(`${projectKey}:${activeSessionId ?? "draft"}`);
  useEffect(() => {
    const nextKey = `${projectKey}:${activeSessionId ?? "draft"}`;
    if (nextKey !== prevEntryKeyRef.current) {
      prevEntryKeyRef.current = nextKey;
      setRotationSeed(++globalHeroVisitCounter);
      setLockedGreeting(null);
      requestedDigestRef.current = null;
    }
  }, [projectKey, activeSessionId]);

  const effectiveCache = useMemo(() => {
    const fromSnap = loom.loom2Snapshot?.welcomeGreeting ?? null;
    if (!liveGreetingOverride) return fromSnap;
    if (!fromSnap) return liveGreetingOverride;
    return liveGreetingOverride.generatedAt >= fromSnap.generatedAt ? liveGreetingOverride : fromSnap;
  }, [loom.loom2Snapshot?.welcomeGreeting, liveGreetingOverride]);

  const snapshot = useMemo(
    () =>
      buildWelcomeContextSnapshot({
        selfAnchor: loom.loom2Snapshot?.selfAnchor ?? null,
        actions: loom.loom2Actions,
        docs: loom.loom2Snapshot?.docs ?? [],
        activities: loom.loom2Snapshot?.activities ?? [],
        projectName: activeProject?.name ?? null,
        recentRuns: auxData.runs,
        now: new Date(clockMs),
      }),
    [
      loom.loom2Snapshot?.selfAnchor,
      loom.loom2Snapshot?.docs,
      loom.loom2Snapshot?.activities,
      loom.loom2Actions,
      activeProject?.name,
      auxData.runs,
      clockMs,
    ]
  );

  const computedGreeting = useMemo(
    () =>
      selectDisplayWelcomeGreeting({
        cache: effectiveCache,
        snapshot,
        rotationSeed,
        nowMs: clockMs,
      }),
    [effectiveCache, snapshot, rotationSeed, clockMs]
  );

  // Zero mid-typing twitch: once we have shown an LLM greeting (or user started typing), keep headline calm
  useEffect(() => {
    setLockedGreeting((prev) => {
      if (!prev) return computedGreeting;
      if (inputRef.current.trim().length > 0) return prev;
      if (prev.source === "llm") return prev;
      if (computedGreeting.source === "llm" || computedGreeting.text !== prev.text) {
        return computedGreeting;
      }
      return prev;
    });
  }, [computedGreeting]);

  const displayedGreeting = lockedGreeting ?? computedGreeting;

  // Trigger silent background refresh only when stale/missing and not yet requested for this digest
  useEffect(() => {
    if (!loom.loom2Snapshot) return;
    if (typeof window.veloom?.loom2?.refreshWelcomeGreeting !== "function") return;
    if (!shouldRefreshWelcomeGreeting(effectiveCache, snapshot, clockMs)) return;
    if (requestedDigestRef.current === snapshot.contextDigest) return;
    requestedDigestRef.current = snapshot.contextDigest;

    let cancelled = false;
    void window.veloom.loom2
      .refreshWelcomeGreeting(activeProjectId ?? null)
      .then((nextCache) => {
        if (cancelled || !nextCache) return;
        if (nextCache.source === "llm" && nextCache.candidates.length > 0) {
          setLiveGreetingOverride(nextCache);
        }
      })
      .catch(() => {
        // Silent background degradation
      });
    return () => {
      cancelled = true;
    };
  }, [loom.loom2Snapshot, effectiveCache, snapshot, clockMs, activeProjectId]);

  const cards = useMemo(
    () =>
      buildWelcomeLaunchpadCards({
        actions: loom.loom2Actions,
        docs: loom.loom2Snapshot?.docs ?? [],
        recentRuns: auxData.runs,
        recentFiles: auxData.files,
        now: new Date(clockMs),
      }),
    [loom.loom2Actions, loom.loom2Snapshot?.docs, auxData.runs, auxData.files, clockMs]
  );

  const handleOpenHeader = useCallback(
    (target: WelcomeLaunchpadCard["headerTarget"]) => {
      if (target === "todo") {
        void nav.setNavTab("todo");
      } else if (target === "loom") {
        loom.setLoomSubView("graph");
        loom.setLoomSelectedDocId(null);
        void nav.setNavTab("loom");
      } else if (target === "schedules") {
        setScheduleView("history");
        setSelectedScheduleTaskId(null);
        setSelectedScheduleRunId(null);
        void nav.setNavTab("schedules");
      } else if (target === "space") {
        void nav.setNavTab("space");
      }
    },
    [nav, loom, setScheduleView, setSelectedScheduleTaskId, setSelectedScheduleRunId]
  );

  const handleOpenRow = useCallback(
    (row: WelcomeCardRow) => {
      const target = row.target;
      if (target.kind === "todo") {
        void nav.setNavTab("todo").then((ok) => {
          if (ok) loom.focusTodoAction(target.actionId);
        });
      } else if (target.kind === "loom_doc") {
        loom.setLoomSubView("docs");
        loom.setLoomDocReturnTarget("graph");
        loom.setLoomSelectedDocId(target.docId);
        void nav.setNavTab("loom");
      } else if (target.kind === "schedule_run") {
        setScheduleView("history");
        setSelectedScheduleTaskId(null);
        setSelectedScheduleRunId(target.runId);
        void nav.setNavTab("schedules");
      } else if (target.kind === "space_file") {
        void nav.openSpaceFile(target.relativePath);
      }
    },
    [nav, loom, setScheduleView, setSelectedScheduleTaskId, setSelectedScheduleRunId]
  );

  const handleInsertPrompt = useCallback(
    (prompt: string, row: WelcomeCardRow) => {
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${prompt}` : prompt));
      if (row.target.kind === "loom_doc" && !app.activeSession?.loomReferenceEnabled && !app.draftLoomRef) {
        void app.actions.handleToggleLoomReference();
      }
    },
    [setInput, app.activeSession?.loomReferenceEnabled, app.draftLoomRef, app.actions]
  );

  return (
    <div className="chat-hero-stage" data-has-cards={cards.length > 0 ? "true" : "false"}>
      <div className="chat-hero-stack">
        <div className="empty-state hero vl-hero-greeting-wrap">
          <h2 key={displayedGreeting.text} className="vl-hero-greeting">
            {displayedGreeting.text}
          </h2>
        </div>
        {errorText && <div className="error-banner">{errorText}</div>}
        <AuthAlertPill
          refreshSignal={loom.loom2RefreshSignal}
          pluginAuthProbes={ext.pluginAuthProbes}
          onOpenTarget={onOpenAuthTarget}
        />
        {composerSlot}
        <ChatWelcomeLaunchpad
          cards={cards}
          onOpenHeader={handleOpenHeader}
          onOpenRow={handleOpenRow}
          onInsertPrompt={handleInsertPrompt}
        />
      </div>
    </div>
  );
}
