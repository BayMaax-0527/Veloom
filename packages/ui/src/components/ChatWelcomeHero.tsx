import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { pushFloatingToast } from "./FloatingToast.js";
import {
  buildWelcomeLaunchpadCards,
  hasWelcomeLibrary,
  verifiedWelcomeReference,
  welcomeDocuments,
  welcomeReference,
  type WelcomeCardRow,
  type WelcomeLaunchpadCard,
  type WelcomeProjectRun,
} from "./ChatWelcomeLaunchpadModel.js";

const projectAuxCache = new Map<string, { runs: WelcomeProjectRun[]; files: FileEntry[] }>();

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
  const [lockedGreeting, setLockedGreeting] = useState<{ text: string; source: "llm" | "local" } | null>(
    null
  );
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
  const docs = useMemo(() => welcomeDocuments(loom.loom2Snapshot), [loom.loom2Snapshot]);
  const library = hasWelcomeLibrary(loom.loom2Snapshot);

  const snapshot = useMemo(
    () =>
      buildWelcomeContextSnapshot({
        selfAnchor: loom.loom2Snapshot?.selfAnchor ?? null,
        actions: loom.loom2Actions,
        docs,
        activities: loom.loom2Snapshot?.activities ?? [],
        projectName: activeProject?.name ?? null,
        recentRuns: auxData.runs,
        now: new Date(clockMs),
      }),
    [
      loom.loom2Snapshot?.selfAnchor,
      docs,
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
  const displayedGreeting =
    lockedGreeting && allowedGreetings.includes(lockedGreeting.text) ? lockedGreeting : computedGreeting;
  useEffect(() => {
    if (!inputRef.current.trim() || !lockedGreeting || !allowedGreetings.includes(lockedGreeting.text)) {
      setLockedGreeting(computedGreeting);
    }
  }, [allowedGreetings, computedGreeting, lockedGreeting]);

  const cards = useMemo(
    () =>
      buildWelcomeLaunchpadCards({
        actions: loom.loom2Actions,
        docs,
        recentRuns: auxData.runs,
        recentFiles: auxData.files,
        now: new Date(clockMs),
      }),
    [loom.loom2Actions, docs, auxData.runs, auxData.files, clockMs]
  );

  const openLoom = useCallback(
    async (id: string | null) => {
      if (!(await nav.setNavTab("loom"))) return;
      if (library) {
        loom.setLoomDocRoleFilter("all");
        loom.setLoomDocSearchQuery("");
      }
      loom.setLoomSubView(library || id ? "docs" : "graph");
      loom.setLoomDocReturnTarget(library ? "list" : "graph");
      loom.setLoomSelectedDocId(id);
      loom.setLoomHighlightedAnchorId(null);
    },
    [nav, loom, library]
  );

  const handleOpenHeader = useCallback(
    (target: WelcomeLaunchpadCard["headerTarget"]) => {
      if (target === "todo") {
        void nav.setNavTab("todo");
      } else if (target === "loom") {
        void openLoom(null);
      } else if (target === "schedules") {
        setScheduleView("history");
        setSelectedScheduleTaskId(null);
        setSelectedScheduleRunId(null);
        void nav.setNavTab("schedules");
      } else if (target === "space") {
        void nav.setNavTab("space");
      }
    },
    [nav, openLoom, setScheduleView, setSelectedScheduleTaskId, setSelectedScheduleRunId]
  );

  const handleOpenRow = useCallback(
    (row: WelcomeCardRow) => {
      const target = row.target;
      if (target.kind === "todo") {
        void nav.setNavTab("todo").then((ok) => {
          if (ok) loom.focusTodoAction(target.actionId);
        });
      } else if (target.kind === "loom_doc") {
        void openLoom(target.docId);
      } else if (target.kind === "schedule_run") {
        setScheduleView("history");
        setSelectedScheduleTaskId(null);
        setSelectedScheduleRunId(target.runId);
        void nav.setNavTab("schedules");
      } else if (target.kind === "space_file") {
        void nav.openSpaceFile(target.relativePath);
      }
    },
    [nav, loom, openLoom, setScheduleView, setSelectedScheduleTaskId, setSelectedScheduleRunId]
  );

  // A pending read belongs to this visit, even if the user leaves and comes back to the same draft.
  const visit = useRef(0);
  useLayoutEffect(
    () => () => {
      visit.current++;
    },
    [activeProjectId, activeSessionId, loom.loom2Snapshot?.options.revision]
  );
  const handleInsertPrompt = useCallback(
    async (prompt: string, row: WelcomeCardRow) => {
      const target = row.target;
      if (target.kind !== "loom_doc") return insertChatPrompt(prompt);
      const reference = welcomeReference(row);
      const selected = docs.find((d) => d.docId === target.docId);
      if (!reference || !selected) return;
      if (!library) return insertChatPrompt(prompt, reference);
      if (
        !reference.library ||
        !selected.citation ||
        selected.citation.scope !== row.citation?.scope ||
        selected.citation.revision !== reference.library.revision
      )
        return;

      const ticket = visit.current;
      let verified: ReturnType<typeof verifiedWelcomeReference> | undefined;
      try {
        verified = verifiedWelcomeReference(row, await window.veloom.loom2.core.overview());
      } catch {
        // A failed read is not permission to fall back to the cached title or to a plain text draft.
      }
      if (
        ticket !== visit.current ||
        app.activeSessionRef.current !== activeSessionId ||
        nav.displayedProjectId.current !== activeProjectId
      )
        return;
      if (!verified) {
        pushFloatingToast("未能确认文档版本或读取范围，本次未带入对话。请核对后重试。");
        void loom.refreshLoom2State();
        return;
      }
      insertChatPrompt(prompt, verified);
    },
    [
      activeProjectId,
      activeSessionId,
      app.activeSessionRef,
      docs,
      insertChatPrompt,
      library,
      loom,
      nav.displayedProjectId,
    ]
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
        <CoreBriefStrip home />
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
