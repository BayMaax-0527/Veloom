import { getLoomiDisplayName } from "@veloom/shared";
import { expandPromptTemplate } from "@veloom/shared/PromptTemplates.js";
import { FolderOpen, RotateCcw } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppState } from "../app/UseAppState.js";
import { useLocale, useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { AuthAlertPill } from "./AuthAlertPill.js";
import type { WelcomeProjectRun } from "./ChatWelcomeLaunchpadModel.js";
import {
  buildWelcomeQuickPills,
  selectCalmWelcomeGreeting,
  type WelcomeQuickPill,
} from "./ChatWelcomeModel.js";
import { ChatWelcomePills } from "./ChatWelcomePills.js";
import pillStyles from "./ChatWelcomePills.module.css";

const MAX_PROJECT_RUNS_CACHE = 50;
const projectRunsCache = new Map<string, WelcomeProjectRun[]>();

function rememberProjectRuns(key: string, runs: WelcomeProjectRun[]): void {
  if (projectRunsCache.has(key)) projectRunsCache.delete(key);
  while (projectRunsCache.size >= MAX_PROJECT_RUNS_CACHE) {
    const oldest = projectRunsCache.keys().next().value;
    if (oldest === undefined) break;
    projectRunsCache.delete(oldest);
  }
  projectRunsCache.set(key, runs);
}

let globalHeroVisitCounter = 0;

export interface ChatWelcomeHeroProps {
  app: AppState;
  composerSlot: React.ReactNode;
  onOpenAuthTarget: (target: { kind: "plugins"; pluginKey: string } | { kind: "loom_connectors" }) => void;
}

export function ChatWelcomeHero({ app, composerSlot, onOpenAuthTarget }: ChatWelcomeHeroProps) {
  const locale = useLocale();
  const { t } = useT();
  const {
    loom,
    ext,
    nav,
    prefs,
    stream,
    actions,
    projects,
    sessions,
    openSettings,
    activeProject,
    activeProjectId,
    activeSessionId,
    errorText,
    input,
    insertChatPrompt,
  } = app;

  const projectKey = activeProjectId ?? "__personal__";
  const [recentRuns, setRecentRuns] = useState<WelcomeProjectRun[]>(
    () => projectRunsCache.get(projectKey) ?? []
  );
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [rotationSeed, setRotationSeed] = useState(() => globalHeroVisitCounter++);
  const [lockedGreeting, setLockedGreeting] = useState<string | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;

  // Refresh recent scheduled runs quietly without frame-0 flash
  const latestRunId = stream?.latestScheduleRun?.run?.id ?? null;
  const lastFetchedRunIdRef = useRef<string | null>(latestRunId);
  useEffect(() => {
    lastFetchedRunIdRef.current = latestRunId;
    const cached = projectRunsCache.get(projectKey);
    if (cached) setRecentRuns(cached);
    else setRecentRuns([]);

    const listProjectRuns = tryGetVeloomClient()?.schedules?.listProjectRuns;
    if (!activeProjectId || typeof listProjectRuns !== "function") return;
    let cancelled = false;
    void listProjectRuns(activeProjectId)
      .catch(() => [])
      .then((runs) => {
        if (cancelled) return;
        const next = runs.slice(0, 8);
        rememberProjectRuns(projectKey, next);
        setRecentRuns(next);
      });
    return () => {
      cancelled = true;
    };
  }, [projectKey, activeProjectId, latestRunId]);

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

  const ownerName = loom?.loom2Snapshot?.options?.selection?.name ?? null;
  const greetingChoice = useMemo(
    () =>
      selectCalmWelcomeGreeting({
        ownerName,
        projectName: activeProject?.name ?? null,
        now: new Date(clockMs),
        rotationSeed,
        locale,
      }),
    [ownerName, activeProject?.name, clockMs, rotationSeed, locale]
  );

  // Keep headline steady while the user is typing
  const displayedText =
    lockedGreeting && greetingChoice.candidates.includes(lockedGreeting)
      ? lockedGreeting
      : greetingChoice.text;
  useEffect(() => {
    if (!inputRef.current.trim() || !lockedGreeting || !greetingChoice.candidates.includes(lockedGreeting)) {
      setLockedGreeting(greetingChoice.text);
    }
  }, [greetingChoice, lockedGreeting]);

  const loomiDisplayName = getLoomiDisplayName(prefs?.preferences?.loomiAppearance);
  const pills = useMemo(
    () =>
      buildWelcomeQuickPills({
        skills: ext?.skills ?? [],
        promptTemplates: prefs?.preferences?.promptTemplates ?? [],
        recentRuns,
        loomEnabled: Boolean(loom?.loomEnabled),
        pendingLoomiCount: loom?.pendingTodoCount ?? 0,
        loomiDisplayName,
        now: new Date(clockMs),
        locale,
      }),
    [
      ext?.skills,
      prefs?.preferences?.promptTemplates,
      recentRuns,
      loom?.loomEnabled,
      loom?.pendingTodoCount,
      loomiDisplayName,
      clockMs,
      locale,
    ]
  );

  const handleSelectPill = useCallback(
    (pill: WelcomeQuickPill) => {
      if (pill.kind === "schedule_run") {
        insertChatPrompt(pill.prompt, pill.runReference);
        return;
      }
      if (pill.kind === "loomi_pending") {
        void nav.setNavTab("loom");
        return;
      }
      if (pill.kind === "skill") {
        insertChatPrompt(`/${pill.skillName} `);
        return;
      }
      if (pill.kind === "template") {
        const expanded = expandPromptTemplate(pill.template, {
          projectName: activeProject?.name ?? undefined,
          now: new Date(),
        });
        insertChatPrompt(expanded.text);
      }
    },
    [activeProject?.name, insertChatPrompt, nav]
  );

  const showFreshInstallActions =
    (projects?.length ?? 0) === 0 && (sessions?.length ?? 0) === 0 && pills.length === 0;

  return (
    <div
      className="chat-hero-stage"
      data-has-cards={pills.length > 0 || showFreshInstallActions ? "true" : "false"}
    >
      <div className="chat-hero-stack">
        <div className="empty-state hero vl-hero-greeting-wrap">
          <h2 key={displayedText} className="vl-hero-greeting">
            {displayedText}
          </h2>
        </div>
        {errorText && (
          <div className="error-banner" role="alert">
            {errorText}
          </div>
        )}
        <AuthAlertPill
          refreshSignal={loom?.loom2RefreshSignal}
          pluginAuthProbes={ext?.pluginAuthProbes}
          onOpenTarget={onOpenAuthTarget}
        />
        {composerSlot}
        <ChatWelcomePills pills={pills} onSelect={handleSelectPill} />
        {showFreshInstallActions && (
          <div className={pillStyles.strip} role="region" aria-label={t("ah.welcome.pickProject")}>
            <button
              type="button"
              className={pillStyles.pill}
              onClick={() => void actions?.handlePickProject()}
            >
              <span className={pillStyles.icon} aria-hidden="true">
                <FolderOpen size={13.5} strokeWidth={1.8} />
              </span>
              <span className={pillStyles.label}>{t("ah.welcome.pickProject")}</span>
            </button>
            <button type="button" className={pillStyles.pill} onClick={() => openSettings?.("data")}>
              <span className={pillStyles.icon} aria-hidden="true">
                <RotateCcw size={13.5} strokeWidth={1.8} />
              </span>
              <span className={pillStyles.label}>{t("ah.welcome.restoreBackup")}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
