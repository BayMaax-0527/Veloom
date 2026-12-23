import { useEffect, useRef } from "react";
import type {
  AppPreferences,
  CanvasDraftRecord,
  ConversationOrganization,
  LoomRegistryState,
  MessageRecord,
  ProjectRecord,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  ScheduledTaskRecord,
  SessionRecord,
} from "../../../shared/src/Types.js";
import { DEFAULT_ORG, DEFAULT_PREFERENCES } from "./AppTypes.js";
import { partitionPrunableEmptySessions } from "./EmptySessionGuard.js";
import { loadPersistedWorkspace, loadSessionDraft } from "./WorkspaceSessionStorage.js";

export interface UseWorkspaceBootstrapParams {
  setOnboardingOpen: (open: boolean) => void;
  activeProjectId: string | null;
  activeProjectPath: string | undefined;
  searchQuery: string;
  activeSessionId: string | null;
  activeSessionRef: React.MutableRefObject<string | null>;
  pendingJumpSessionIdRef: React.MutableRefObject<string | null>;
  stickToBottomRef: React.MutableRefObject<boolean>;
  providers: ProviderInfo[];
  currentProviderId: ProviderId;
  refreshDrafts: () => Promise<void>;
  setPreferences: React.Dispatch<React.SetStateAction<AppPreferences>>;
  setProviders: React.Dispatch<React.SetStateAction<ProviderInfo[]>>;
  setDraftProviderId: React.Dispatch<React.SetStateAction<ProviderId>>;
  setDraftModelId: React.Dispatch<React.SetStateAction<string | null>>;
  setDraftThoughtLevel: React.Dispatch<React.SetStateAction<string | null>>;
  setProjects: React.Dispatch<React.SetStateAction<ProjectRecord[]>>;
  setLoomRegistry: React.Dispatch<React.SetStateAction<LoomRegistryState>>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  setScheduleTasks: React.Dispatch<React.SetStateAction<ScheduledTaskRecord[]>>;
  setSelectedScheduleTaskId: React.Dispatch<React.SetStateAction<string | null>>;
  setDrafts: React.Dispatch<React.SetStateAction<CanvasDraftRecord[]>>;
  setErrorText: React.Dispatch<React.SetStateAction<string | null>>;
  setProviderConfigs: React.Dispatch<React.SetStateAction<Partial<Record<ProviderId, ProviderConfigState>>>>;
  setLoadingConfig: React.Dispatch<React.SetStateAction<boolean>>;
  setSessions: React.Dispatch<React.SetStateAction<SessionRecord[]>>;
  setOrganization: React.Dispatch<React.SetStateAction<ConversationOrganization>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMessages: React.Dispatch<React.SetStateAction<MessageRecord[]>>;
  hydrateEphemeralGrounding?: (messages: MessageRecord[]) => MessageRecord[];
  setShowJumpBottom: React.Dispatch<React.SetStateAction<boolean>>;
  streamingSessionIds?: ReadonlySet<string>;
  hasDraftAttachments?: (projectId: string | null, sessionId: string | null) => boolean;
}

export function useWorkspaceBootstrap(params: UseWorkspaceBootstrapParams): void {
  const {
    setOnboardingOpen,
    activeProjectId,
    activeProjectPath,
    searchQuery,
    activeSessionId,
    activeSessionRef,
    pendingJumpSessionIdRef,
    stickToBottomRef,
    providers,
    currentProviderId,
    refreshDrafts,
    setPreferences,
    setProviders,
    setDraftProviderId,
    setDraftModelId,
    setDraftThoughtLevel,
    setProjects,
    setLoomRegistry,
    setActiveProjectId,
    setScheduleTasks,
    setSelectedScheduleTaskId,
    setDrafts,
    setErrorText,
    setProviderConfigs,
    setLoadingConfig,
    setSessions,
    setOrganization,
    setActiveSessionId,
    setMessages,
    setShowJumpBottom,
    streamingSessionIds,
    hasDraftAttachments,
  } = params;

  // Initial app data bootstrap
  useEffect(() => {
    let active = true;
    void (async () => {
      const [provs, projs, persistedPrefs] = await Promise.all([
        window.veloom.providers.list(),
        window.veloom.projects.list(),
        window.veloom.settings.getPreferences().catch((error) => {
          if (active) setErrorText(String(error));
          return null;
        }),
      ]);
      if (!active) return;
      const savedPrefs = persistedPrefs ?? DEFAULT_PREFERENCES;
      setPreferences(savedPrefs);
      setProviders(provs);
      const visibleProvs = provs.filter((p) => !p.hidden);
      const preferredReady =
        savedPrefs.defaultProviderId &&
        visibleProvs.some(
          (p) => p.id === savedPrefs.defaultProviderId && (p.ready || p.credentialsUnavailable)
        )
          ? savedPrefs.defaultProviderId
          : null;
      const firstReady =
        preferredReady ?? visibleProvs.find((p) => p.ready)?.id ?? visibleProvs[0]?.id ?? "antigravity";
      setDraftProviderId(firstReady);
      if (preferredReady) {
        setDraftModelId(savedPrefs.defaultModelId);
        setDraftThoughtLevel(savedPrefs.defaultThoughtLevel);
      }
      setProjects(projs);
      setLoomRegistry({ activeLoomId: null, looms: [] });
      if (projs.length > 0) {
        const savedProjectId = loadPersistedWorkspace().lastProjectId;
        const matched = savedProjectId ? projs.find((p) => p.id === savedProjectId) : null;
        setActiveProjectId(matched?.id ?? projs[0].id);
      }
      if (
        persistedPrefs &&
        !persistedPrefs.onboardingCompleted &&
        (!projs.length || !provs.some((p) => p.ready))
      ) {
        setOnboardingOpen(true);
      }
    })().catch((err) => {
      if (active) setErrorText(String(err));
    });
    return () => {
      active = false;
    };
  }, []);

  // Schedules for active project
  useEffect(() => {
    if (!activeProjectId) {
      setScheduleTasks([]);
      setSelectedScheduleTaskId(null);
      return;
    }
    let cancelled = false;
    void window.veloom.schedules
      .list(activeProjectId)
      .then((list) => {
        if (!cancelled) setScheduleTasks(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectId]);

  // Pending canvas drafts for active project
  useEffect(() => {
    setDrafts([]);
    if (activeProjectPath) void refreshDrafts().catch((error) => setErrorText(String(error)));
  }, [activeProjectPath]);

  // Active provider config (models + thought levels)
  const prevConfigProjectRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const prov = providers.find((p) => p.id === currentProviderId);
    const projectChanged =
      prevConfigProjectRef.current !== undefined && prevConfigProjectRef.current !== activeProjectId;
    prevConfigProjectRef.current = activeProjectId;
    if (!prov?.ready || projectChanged) {
      setProviderConfigs((prev) => {
        const { [currentProviderId]: previous, ...otherProviders } = prev;
        return previous ? otherProviders : prev;
      });
    }
    if (!prov?.ready) {
      setLoadingConfig(false);
      return;
    }
    let cancelled = false;
    setLoadingConfig(true);
    window.veloom.providers
      .getConfig(currentProviderId, activeSessionId, activeProjectId)
      .then((cfg) => {
        if (cancelled) return;
        setProviderConfigs((prev) => ({ ...prev, [currentProviderId]: cfg }));
        if (!activeSessionId) {
          setDraftModelId((m) => m ?? cfg.currentModelId);
          setDraftThoughtLevel((t) => t ?? cfg.currentThoughtLevel);
        }
      })
      .catch((error) => {
        if (!cancelled) setErrorText(String(error));
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProviderId, activeSessionId, activeProjectId, providers]);

  // Sessions & conversation organization for active project
  const prevSessionsProjectRef = useRef<string | null>(null);
  const emptySessionGuardsRef = useRef({ streamingSessionIds, hasDraftAttachments });
  emptySessionGuardsRef.current = { streamingSessionIds, hasDraftAttachments };
  useEffect(() => {
    if (!activeProjectId) {
      prevSessionsProjectRef.current = null;
      setSessions([]);
      setOrganization(DEFAULT_ORG);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    const projectChanged = prevSessionsProjectRef.current !== activeProjectId;
    prevSessionsProjectRef.current = activeProjectId;
    const filteringByQuery = Boolean(searchQuery.trim());
    let cancelled = false;
    void (async () => {
      const [rawList, org] = await Promise.all([
        window.veloom.sessions.list(activeProjectId, searchQuery),
        window.veloom.sessions.getOrganization(activeProjectId),
      ]);
      if (cancelled) return;
      let list = rawList;
      if (!filteringByQuery) {
        const { kept, prunable } = partitionPrunableEmptySessions(activeProjectId, rawList, {
          protectedSessionIds: emptySessionGuardsRef.current.streamingSessionIds,
          readDraftText: (scopeKey) => {
            try {
              const [pid, sid] = JSON.parse(scopeKey) as [string | null, string | null];
              return loadSessionDraft(pid, sid);
            } catch {
              return "";
            }
          },
          hasDraftAttachments: emptySessionGuardsRef.current.hasDraftAttachments,
        });
        list = kept;
        for (const empty of prunable) {
          void window.veloom.sessions.delete(empty.id).catch(() => {});
        }
      }
      setSessions(list);
      setOrganization(org);
      const jumpTarget = pendingJumpSessionIdRef.current;
      if (jumpTarget && list.some((s) => s.id === jumpTarget)) {
        pendingJumpSessionIdRef.current = null;
        setActiveSessionId(jumpTarget);
      } else {
        const persistedSessionId = loadPersistedWorkspace().lastSessionByProject?.[activeProjectId];
        setActiveSessionId((cur) => {
          if (cur && list.some((s) => s.id === cur)) return cur;
          // Do not kick the user out of an open chat session just because sidebar search filtered the list
          if (!projectChanged && filteringByQuery && cur) return cur;
          if (persistedSessionId && list.some((s) => s.id === persistedSessionId)) return persistedSessionId;
          return list[0]?.id ?? null;
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, searchQuery]);

  // Messages for active session
  useEffect(() => {
    if (!activeSessionId) {
      setMessages([]);
      return;
    }
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    let live = true;
    setMessages((previous) => previous.filter((m) => m.sessionId === activeSessionId));
    void window.veloom.sessions.getMessages(activeSessionId).then((result) => {
      if (live && activeSessionRef.current === activeSessionId) {
        const hydrated = params.hydrateEphemeralGrounding ? params.hydrateEphemeralGrounding(result) : result;
        setMessages((prev) =>
          hydrated.length || !prev.some((m) => m.id.startsWith("local-") && m.sessionId === activeSessionId)
            ? hydrated
            : prev
        );
      }
    });
    setErrorText(null);
    return () => {
      live = false;
    };
  }, [activeSessionId]);
}
