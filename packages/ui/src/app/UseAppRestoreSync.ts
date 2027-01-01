import type {
  AppPreferences,
  CanvasDraftRecord,
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskRecord,
  SessionRecord,
} from "@veloom/shared";
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  type AppNavTab,
  buildInlineAiStatusMap,
  FALLBACK_PROVIDER_LABELS,
  type InlineAiTaskState,
  type LiveTurnState,
  resolveProviderDisplayLabel,
} from "./AppTypes.js";
import {
  bumpRestoreGeneration,
  clearSessionRecordCache,
  getCachedSessionRecord,
  upsertSessionRecordsCache,
  useSessionRecordCacheVersion,
} from "./ChatSharedState.js";
import {
  formatDraftPreviewTitle,
  isPureEmptyDefaultSession,
  makeChatDraftScopeKey,
  sessionHasDraft,
} from "./EmptySessionGuard.js";
import type { UseChatActionsParams } from "./UseChatActions.js";
import { clearSessionDraft, patchPersistedWorkspace } from "./WorkspaceSessionStorage.js";

type EmptySessionRightPaneCleaner = (sessionId: string) => void;
const emptySessionRightPaneCleaners = new Set<EmptySessionRightPaneCleaner>();

export function registerEmptySessionRightPaneCleaner(cleaner: EmptySessionRightPaneCleaner): () => void {
  emptySessionRightPaneCleaners.add(cleaner);
  return () => {
    emptySessionRightPaneCleaners.delete(cleaner);
  };
}

export function useDraftProviderDefaults(preferences: AppPreferences) {
  const [draftProviderId, setDraftProviderId] = useState<ProviderId>("antigravity");
  const [draftModelId, setDraftModelId] = useState<string | null>(null);
  const [draftThoughtLevel, setDraftThoughtLevel] = useState<string | null>(null);
  const [draftModeId, setDraftModeId] = useState<string | null>(null);
  const [draftLoomRef, setDraftLoomRef] = useState<boolean>(false);
  const [providerConfigs, setProviderConfigs] = useState<Partial<Record<ProviderId, ProviderConfigState>>>(
    {}
  );
  const [loadingConfig, setLoadingConfig] = useState(false);

  useEffect(() => {
    setDraftLoomRef(Boolean(preferences.defaultLoomReferenceEnabled));
  }, [preferences.defaultLoomReferenceEnabled]);

  const defaultMode = preferences.defaultModesByProvider?.[draftProviderId] ?? null;
  useEffect(() => {
    setDraftModeId(defaultMode);
  }, [defaultMode]);

  return {
    draftProviderId,
    setDraftProviderId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevel,
    setDraftThoughtLevel,
    draftModeId,
    setDraftModeId,
    draftLoomRef,
    setDraftLoomRef,
    providerConfigs,
    setProviderConfigs,
    loadingConfig,
    setLoadingConfig,
  };
}

export function useSyncDraftProvider({
  preferences,
  activeSessionId,
  input,
  attachments,
  quickInput,
  quickAttachments,
  quickSources,
  setDraftProviderId,
  setDraftModelId,
  setDraftThoughtLevel,
  setDraftModeId,
}: UseChatActionsParams) {
  // Keep the first empty composer in sync when onboarding changes the default.
  // A provider refresh alone must not reset an intentional manual selection.
  const defaultChoice = JSON.stringify([
    preferences?.defaultProviderId,
    preferences?.defaultModelId,
    preferences?.defaultThoughtLevel,
  ]);
  const previousChoice = useRef(defaultChoice);
  useLayoutEffect(() => {
    if (previousChoice.current === defaultChoice) return;
    previousChoice.current = defaultChoice;
    const target = preferences.defaultProviderId;
    if (
      !target ||
      activeSessionId ||
      input ||
      attachments.length ||
      quickInput ||
      quickAttachments.length ||
      quickSources.length
    )
      return;
    setDraftProviderId(target);
    setDraftModelId(preferences.defaultModelId);
    setDraftThoughtLevel(preferences.defaultThoughtLevel);
    setDraftModeId(preferences.defaultModesByProvider?.[target] ?? null);
  }, [
    defaultChoice,
    activeSessionId,
    input,
    attachments,
    quickInput,
    quickAttachments,
    quickSources,
    preferences,
    setDraftProviderId,
    setDraftModelId,
    setDraftThoughtLevel,
    setDraftModeId,
  ]);

  return { defaultChoice, previousChoice };
}

export function useWorkspaceSessionSync(
  navTab: AppNavTab,
  activeProjectId: string | null,
  activeSessionId: string | null,
  sessions: SessionRecord[]
) {
  useEffect(() => {
    patchPersistedWorkspace({ navTab });
  }, [navTab]);

  useEffect(() => {
    if (activeProjectId) patchPersistedWorkspace({ lastProjectId: activeProjectId });
    void tryGetVeloomClient()
      ?.quickInbox?.setActiveProject(activeProjectId)
      .catch(() => {});
  }, [activeProjectId]);

  const cacheVersion = useSessionRecordCacheVersion();
  const lastActiveSessionRef = useRef<SessionRecord | null>(null);
  const activeSession = useMemo(() => {
    void cacheVersion;
    const matched = sessions.find((s) => s.id === activeSessionId) ?? null;
    if (matched) {
      upsertSessionRecordsCache([matched]);
      lastActiveSessionRef.current = matched;
      return matched;
    }
    if (activeSessionId) {
      const cached = getCachedSessionRecord(activeSessionId);
      if (cached) {
        lastActiveSessionRef.current = cached;
        return cached;
      }
      if (lastActiveSessionRef.current?.id === activeSessionId) {
        return lastActiveSessionRef.current;
      }
    }
    if (!activeSessionId) lastActiveSessionRef.current = null;
    return null;
  }, [sessions, activeSessionId, cacheVersion]);

  useEffect(() => {
    if (activeProjectId && activeSessionId && activeSession?.projectId === activeProjectId) {
      patchPersistedWorkspace({ projectSession: { projectId: activeProjectId, sessionId: activeSessionId } });
    }
  }, [activeProjectId, activeSessionId, activeSession?.projectId]);

  return activeSession;
}

export function useProjectDraftState(
  activeProjectPath: string | undefined,
  activeProjectPathRef: React.MutableRefObject<string | undefined>
) {
  const [drafts, setDrafts] = useState<CanvasDraftRecord[]>([]);
  const [inlineAiTasksByFile, setInlineAiTasksByFile] = useState<Record<string, InlineAiTaskState>>({});

  const refreshDrafts = useCallback(async () => {
    const root = activeProjectPathRef.current;
    if (!root) return;
    const list = await getVeloomClient().files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, [activeProjectPathRef]);

  const thisProjectDrafts = useMemo(
    () =>
      drafts.filter(
        (draft) =>
          draft.status === "pending" &&
          activeProjectPath &&
          (draft.projectRoot
            ? sameWorkspacePath(draft.projectRoot, activeProjectPath)
            : isPathWithinRoot(draft.filePath, activeProjectPath))
      ),
    [drafts, activeProjectPath]
  );

  return {
    drafts,
    setDrafts,
    inlineAiTasksByFile,
    setInlineAiTasksByFile,
    refreshDrafts,
    thisProjectDrafts,
  };
}

export function useInlineAiStatusSummary(
  thisProjectDrafts: CanvasDraftRecord[],
  inlineAiTasksByFile: Record<string, InlineAiTaskState>,
  liveTurns: Record<string, LiveTurnState>
) {
  const inlineAiStatusByFile = useMemo(
    () => buildInlineAiStatusMap(thisProjectDrafts, inlineAiTasksByFile, liveTurns),
    [thisProjectDrafts, inlineAiTasksByFile, liveTurns]
  );

  const hasAnyInlineAiRunning = useMemo(
    () => Object.values(inlineAiStatusByFile).some((s) => s.phase === "running"),
    [inlineAiStatusByFile]
  );

  return { inlineAiStatusByFile, hasAnyInlineAiRunning };
}

export function useEmptySessionGuard(params: {
  activeProjectId: string | null;
  activeSessionId: string | null;
  navTab: AppNavTab;
  sessions: SessionRecord[];
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  input: string;
  attachments: PromptAttachment[];
  readScopedDraft: (scopeKey: string) => string;
  writeScopedDraft: (scopeKey: string, text: string) => void;
  hasDraftAttachments: (projectId: string | null, sessionId: string | null) => boolean;
  clearDraftAttachments: (projectId: string | null, sessionId: string | null) => void;
  clearSessionRightPane?: (sessionId: string) => void;
  streamingSessionIds: ReadonlySet<string>;
  sendingKey?: string | null;
}) {
  const {
    activeProjectId,
    activeSessionId,
    navTab,
    sessions,
    setSessions,
    input,
    attachments,
    readScopedDraft,
    writeScopedDraft,
    hasDraftAttachments,
    clearDraftAttachments,
    clearSessionRightPane,
    streamingSessionIds,
    sendingKey = null,
  } = params;

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const prevOwnerRef = useRef<{ projectId: string | null; sessionId: string | null; navTab: AppNavTab }>({
    projectId: activeProjectId,
    sessionId: activeSessionId,
    navTab,
  });
  useEffect(() => {
    const prev = prevOwnerRef.current;
    prevOwnerRef.current = { projectId: activeProjectId, sessionId: activeSessionId, navTab };
    const leftSession =
      prev.sessionId &&
      (prev.sessionId !== activeSessionId ||
        prev.projectId !== activeProjectId ||
        (prev.navTab === "chat" && navTab !== "chat"));
    if (!leftSession || !prev.projectId || !prev.sessionId) return;
    const candidate = sessionsRef.current.find(
      (s) => s.id === prev.sessionId && s.projectId === prev.projectId
    );
    if (!candidate) return;
    const hasDraft = sessionHasDraft(prev.projectId, prev.sessionId, readScopedDraft, hasDraftAttachments);
    const isActiveTurn = streamingSessionIds.has(prev.sessionId) || sendingKey === prev.sessionId;
    if (!isPureEmptyDefaultSession(candidate, { hasDraft, isActiveTurn })) return;
    setSessions((list) => list.filter((s) => s.id !== prev.sessionId));
    clearSessionDraft(prev.projectId, prev.sessionId);
    if (clearSessionRightPane) {
      clearSessionRightPane(prev.sessionId);
    } else {
      for (const cleaner of emptySessionRightPaneCleaners) {
        cleaner(prev.sessionId);
      }
    }
    void getVeloomClient()
      .sessions.delete(prev.sessionId)
      .catch(() => {});
  }, [
    activeProjectId,
    activeSessionId,
    navTab,
    readScopedDraft,
    hasDraftAttachments,
    clearSessionRightPane,
    setSessions,
    streamingSessionIds,
    sendingKey,
  ]);

  const unsentDraftTitle = useMemo<string | null>(() => {
    if (!activeProjectId) return null;
    const text =
      activeSessionId === null ? input : readScopedDraft(makeChatDraftScopeKey(activeProjectId, null));
    const hasFiles =
      activeSessionId === null ? attachments.length > 0 : hasDraftAttachments(activeProjectId, null);
    if (!text.trim() && !hasFiles) return null;
    return formatDraftPreviewTitle(text);
  }, [activeProjectId, activeSessionId, input, attachments, readScopedDraft, hasDraftAttachments]);

  const discardUnsentDraft = useCallback(() => {
    if (!activeProjectId) return;
    writeScopedDraft(makeChatDraftScopeKey(activeProjectId, null), "");
    clearDraftAttachments(activeProjectId, null);
  }, [activeProjectId, writeScopedDraft, clearDraftAttachments]);

  return { unsentDraftTitle, discardUnsentDraft };
}

export function useProviderLabels(providers: ProviderInfo[], currentProviderId: ProviderId) {
  const activeEngineLabel = useMemo(() => {
    const matched = providers.find((p) => p.id === currentProviderId);
    return matched?.label ?? FALLBACK_PROVIDER_LABELS[currentProviderId] ?? currentProviderId;
  }, [providers, currentProviderId]);

  const getProviderLabel = useCallback(
    (providerId: ProviderId | null | undefined) => resolveProviderDisplayLabel(providers, providerId),
    [providers]
  );

  return { activeEngineLabel, getProviderLabel };
}

export function useQuickSuggestionInput(
  actualQuickInput: string,
  quickSuggestion: string | undefined,
  dismissQuick: () => void,
  updateQuickInput: React.Dispatch<React.SetStateAction<string>>
) {
  const quickInput = actualQuickInput || quickSuggestion || "";
  const setQuickInput = useCallback<typeof updateQuickInput>(
    (change) => {
      if (quickSuggestion) dismissQuick();
      updateQuickInput((prev) =>
        typeof change === "function" ? change(prev || quickSuggestion || "") : change
      );
    },
    [updateQuickInput, quickSuggestion, dismissQuick]
  );
  return { quickInput, setQuickInput };
}

export function buildShellStyle(nav: {
  columns: { left: number; right: number };
  rightbarDocked: boolean;
  quickDocked: boolean;
}): React.CSSProperties {
  return {
    "--vl-sidebar-width": `${nav.columns.left}px`,
    "--vl-right-width": nav.rightbarDocked || nav.quickDocked ? `${nav.columns.right}px` : "0px",
  } as React.CSSProperties;
}

export function pickPublicOverlays<
  T extends {
    togglePalette: unknown;
    toggleSettings: unknown;
    quickOpen: unknown;
    quickShowTranscript: unknown;
    quickPinned: unknown;
  },
>(
  overlays: T
): Omit<T, "togglePalette" | "toggleSettings" | "quickOpen" | "quickShowTranscript" | "quickPinned"> {
  const {
    togglePalette: _togglePalette,
    toggleSettings: _toggleSettings,
    quickOpen: _quickOpen,
    quickShowTranscript: _quickShowTranscript,
    quickPinned: _quickPinned,
    ...publicOverlays
  } = overlays;
  return publicOverlays;
}

export interface AppStateRestoreSyncInput {
  activeProjectId: string | null;
  activeSessionRef: React.MutableRefObject<string | null>;
  searchQueryRef: React.MutableRefObject<string>;
  setPreferences: React.Dispatch<React.SetStateAction<AppPreferences>>;
  setProjects: React.Dispatch<React.SetStateAction<ProjectRecord[]>>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setOrganization: React.Dispatch<React.SetStateAction<ConversationOrganization>>;
  setScheduleTasks: React.Dispatch<React.SetStateAction<ScheduledTaskRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  refreshProviders: () => Promise<void>;
  refreshLoom2State: (projectId?: string | null) => Promise<void>;
  reloadExtensions: () => Promise<void>;
  refreshDrafts: () => Promise<void>;
}

export async function syncAppStateAfterRestore(input: AppStateRestoreSyncInput): Promise<void> {
  try {
    const client = getVeloomClient();
    clearSessionRecordCache();
    bumpRestoreGeneration();
    const [freshPrefs, freshProjects] = await Promise.all([
      client.settings.getPreferences(),
      client.projects.list(),
    ]);
    input.setPreferences(freshPrefs);
    input.setProjects(freshProjects);
    await input.refreshProviders();
    const targetProjectId =
      (input.activeProjectId && freshProjects.some((p) => p.id === input.activeProjectId)
        ? input.activeProjectId
        : freshProjects[0]?.id) ?? null;
    if (targetProjectId !== input.activeProjectId) {
      // Delegate cross-project session/message reload to UseWorkspaceBootstrap so we don't race it.
      input.setActiveProjectId(targetProjectId);
    } else if (targetProjectId) {
      const [freshSessions, freshOrg, freshSchedules] = await Promise.all([
        client.sessions.list(targetProjectId, input.searchQueryRef.current),
        client.sessions.getOrganization(targetProjectId),
        client.schedules.list(targetProjectId),
      ]);
      upsertSessionRecordsCache(freshSessions);
      input.setSessions(freshSessions);
      input.setOrganization(freshOrg);
      input.setScheduleTasks(freshSchedules);
      const targetSessionId =
        (input.activeSessionRef.current && freshSessions.some((s) => s.id === input.activeSessionRef.current)
          ? input.activeSessionRef.current
          : freshSessions[0]?.id) ?? null;
      if (targetSessionId !== input.activeSessionRef.current) {
        input.activeSessionRef.current = targetSessionId;
        input.setActiveSessionId(targetSessionId);
      }
      if (targetSessionId) {
        const freshMsgs = await client.sessions.getMessages(targetSessionId);
        if (input.activeSessionRef.current === targetSessionId) input.setMessages(freshMsgs);
      } else {
        input.setMessages([]);
      }
    } else {
      input.setSessions([]);
      input.setActiveSessionId(null);
      input.setMessages([]);
      input.setScheduleTasks([]);
    }
    await Promise.all([
      input.refreshLoom2State(targetProjectId),
      input.reloadExtensions(),
      input.refreshDrafts(),
    ]);
    bumpRestoreGeneration();
  } catch {
    // ignore transient refresh failure during restore
  }
}
