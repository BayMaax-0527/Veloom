import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileEntry } from "../../../shared/src/Types.js";
import {
  buildFallbackWelcomeGreetings,
  buildWelcomeContextSnapshot,
  selectDisplayWelcomeGreeting,
} from "../../../shared/src/WelcomeGreetingHelpers.js";
import type { AppState } from "../app/UseAppState.js";
import { CoreBriefStrip } from "./CoreBriefPanel.js";
import { AuthAlertPill } from "./AuthAlertPill.js";
import { ChatWelcomeLaunchpad } from "./ChatWelcomeLaunchpad.js";
import {
  buildWelcomeLaunchpadCards,
  welcomeReference,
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
    insertChatPrompt,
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
  const [lockedGreeting, setLockedGreeting] = useState<{ text: string; source: "llm" | "local" } | null>(null);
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
    }
  }, [projectKey, activeSessionId]);

  const effectiveCache = null;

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

  // Keep a headline steady while typing only if it is still available in the live scope.
  const allowedGreetings = useMemo(() => buildFallbackWelcomeGreetings(snapshot), [snapshot]);
  const displayedGreeting = lockedGreeting && allowedGreetings.includes(lockedGreeting.text)
    ? lockedGreeting : computedGreeting;
  useEffect(() => {
    if (!inputRef.current.trim() || !lockedGreeting || !allowedGreetings.includes(lockedGreeting.text)) {
      setLockedGreeting(computedGreeting);
    }
  }, [allowedGreetings, computedGreeting, lockedGreeting]);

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
        loom.setLoomHighlightedAnchorId(null);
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
      insertChatPrompt(prompt, welcomeReference(row));
    },
    [insertChatPrompt]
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
        <CoreBriefStrip home/>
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
