import type React from "react";
import type { UseChatActionsParams } from "./UseChatActions.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AppPreferences,
  CanvasDraftRecord,
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskRecord,
  SessionRecord,
} from "@veloom/shared";
import {
  buildInlineAiStatusMap,
  type AppNavTab,
  type InlineAiTaskState,
  type LiveTurnState,
} from "./AppTypes.js";
import { patchPersistedWorkspace } from "./WorkspaceSessionStorage.js";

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

  useEffect(() => {
    setDraftModeId(preferences.defaultModesByProvider?.[draftProviderId] ?? null);
  }, [draftProviderId, preferences.defaultModesByProvider]);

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
    void window.veloom.quickInbox?.setActiveProject(activeProjectId).catch(() => {});
  }, [activeProjectId]);

  const lastActiveSessionRef = useRef<SessionRecord | null>(null);
  const activeSession = useMemo(() => {
    const matched = sessions.find((s) => s.id === activeSessionId) ?? null;
    if (matched) {
      lastActiveSessionRef.current = matched;
      return matched;
    }
    if (activeSessionId && lastActiveSessionRef.current?.id === activeSessionId) {
      return lastActiveSessionRef.current;
    }
    if (!activeSessionId) lastActiveSessionRef.current = null;
    return null;
  }, [sessions, activeSessionId]);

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
    const list = await window.veloom.files.listDrafts(root);
    if (activeProjectPathRef.current === root) setDrafts(list);
  }, [activeProjectPathRef]);

  const thisProjectDrafts = useMemo(
    () =>
      drafts.filter(
        (draft) =>
          draft.status === "pending" &&
          activeProjectPath &&
          (draft.projectRoot
            ? draft.projectRoot === activeProjectPath
            : draft.filePath?.startsWith(activeProjectPath.replace(/\/$/, "") + "/"))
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
  refreshLoomOverview: () => Promise<void>;
  reloadExtensions: () => Promise<void>;
  refreshDrafts: () => Promise<void>;
}

export async function syncAppStateAfterRestore(input: AppStateRestoreSyncInput): Promise<void> {
  try {
    const [freshPrefs, freshProjects] = await Promise.all([
      window.veloom.settings.getPreferences(),
      window.veloom.projects.list(),
    ]);
    input.setPreferences(freshPrefs);
    input.setProjects(freshProjects);
    await input.refreshProviders();
    const targetProjectId =
      (input.activeProjectId && freshProjects.some((p) => p.id === input.activeProjectId)
        ? input.activeProjectId
        : freshProjects[0]?.id) ?? null;
    if (targetProjectId !== input.activeProjectId) {
      input.setActiveProjectId(targetProjectId);
    }
    if (targetProjectId) {
      const [freshSessions, freshOrg, freshSchedules] = await Promise.all([
        window.veloom.sessions.list(targetProjectId, input.searchQueryRef.current),
        window.veloom.sessions.getOrganization(targetProjectId),
        window.veloom.schedules.list(targetProjectId),
      ]);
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
        const freshMsgs = await window.veloom.sessions.getMessages(targetSessionId);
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
      input.refreshLoomOverview(),
      input.reloadExtensions(),
      input.refreshDrafts(),
    ]);
  } catch {
    // ignore transient refresh failure during restore
  }
}
