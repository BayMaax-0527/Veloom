import type React from "react";
import { useEffect, useRef } from "react";
import type {
  AppPreferences,
  CanvasDraftRecord,
  ConversationOrganization,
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

const activeSendingSessionCounts = new Map<string, number>();

export function markSessionSending(sessionId: string): void {
  if (!sessionId) return;
  activeSendingSessionCounts.set(sessionId, (activeSendingSessionCounts.get(sessionId) ?? 0) + 1);
}

export function unmarkSessionSending(sessionId: string): void {
  if (!sessionId) return;
  const current = activeSendingSessionCounts.get(sessionId) ?? 0;
  if (current <= 1) activeSendingSessionCounts.delete(sessionId);
  else activeSendingSessionCounts.set(sessionId, current - 1);
}

export function isSessionSending(sessionId: string): boolean {
  return (activeSendingSessionCounts.get(sessionId) ?? 0) > 0;
}

const histories = new WeakMap<
  React.MutableRefObject<number>,
  { id: string; token: string; messages: MessageRecord[] }
>();
export async function fetchTranscript(id: string, ref: React.MutableRefObject<number>) {
  const sessions = window.veloom.sessions;
  if (!("getMessagesSince" in sessions) || !sessions.getMessagesSince) return sessions.getMessages(id);
  const seq = ref.current;
  const prev = histories.get(ref);
  const base = prev?.id === id ? prev : null;
  const result = await sessions.getMessagesSince(id, base?.token ?? null);
  const messages = result.append && base ? base.messages.concat(result.rows) : result.rows;
  if (seq === ref.current) histories.set(ref, { id, token: result.token, messages });
  return messages;
}
const sharedMessagesFetchSeqBySessionRef = new WeakMap<
  React.MutableRefObject<string | null>,
  React.MutableRefObject<number>
>();

export function resolveSharedMessagesFetchSeqRef(
  activeSessionRef: React.MutableRefObject<string | null> | undefined,
  explicitRef?: React.MutableRefObject<number>
): React.MutableRefObject<number> {
  if (explicitRef) return explicitRef;
  if (!activeSessionRef || typeof activeSessionRef !== "object") {
    return { current: 0 };
  }
  let seqRef = sharedMessagesFetchSeqBySessionRef.get(activeSessionRef);
  if (!seqRef) {
    seqRef = { current: 0 };
    sharedMessagesFetchSeqBySessionRef.set(activeSessionRef, seqRef);
  }
  return seqRef;
}

export interface UseWorkspaceBootstrapParams {
  setOnboardingOpen: (open: boolean) => void;
  activeProjectId: string | null;
  activeProjectPath: string | undefined;
  searchQuery: string;
  activeSessionId: string | null;
  activeSessionRef: React.MutableRefObject<string | null>;
  pendingJumpSessionIdRef: React.MutableRefObject<string | null>;
  pendingNewChatProjectIdRef?: React.MutableRefObject<string | null>;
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
  protectedSessionIds?: ReadonlySet<string>;
  sendingKey?: string | null;
  messagesFetchSeqRef?: React.MutableRefObject<number>;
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
    pendingNewChatProjectIdRef,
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
    protectedSessionIds,
    sendingKey,
    messagesFetchSeqRef: explicitMessagesFetchSeqRef,
    hasDraftAttachments,
  } = params;

  const messagesFetchSeqRef = resolveSharedMessagesFetchSeqRef(activeSessionRef, explicitMessagesFetchSeqRef);

  // Initial app data bootstrap
  useEffect(() => {
    let active = true;
    void (async () => {
      const providers = window.veloom.providers.list().catch((err) => {
        if (active) setErrorText(String(err));
        return null;
      });
      const [projs, persistedPrefs] = await Promise.all([
        window.veloom.projects.list(),
        window.veloom.settings.getPreferences().catch((error) => {
          if (active) setErrorText(String(error));
          return null;
        }),
      ]);
      if (!active) return;
      const savedPrefs = persistedPrefs ?? DEFAULT_PREFERENCES;
      setPreferences(savedPrefs);
      setProjects(projs);
      if (projs.length > 0) {
        const savedProjectId = loadPersistedWorkspace().lastProjectId;
        const matched = savedProjectId ? projs.find((p) => p.id === savedProjectId) : null;
        setActiveProjectId(matched?.id ?? projs[0].id);
      }
      const provs = await providers;
      if (!active || !provs) return;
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
      } else {
        setDraftModelId(null);
        setDraftThoughtLevel(null);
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
  const emptySessionGuardsRef = useRef({
    streamingSessionIds,
    protectedSessionIds,
    sendingKey,
    hasDraftAttachments,
  });
  emptySessionGuardsRef.current = {
    streamingSessionIds,
    protectedSessionIds,
    sendingKey,
    hasDraftAttachments,
  };
  useEffect(() => {
    if (!activeProjectId) {
      prevSessionsProjectRef.current = null;
      messagesFetchSeqRef.current += 1;
      setSessions([]);
      setOrganization(DEFAULT_ORG);
      setActiveSessionId(null);
      setMessages([]);
      return;
    }
    const projectChanged = prevSessionsProjectRef.current !== activeProjectId;
    prevSessionsProjectRef.current = activeProjectId;
    if (projectChanged) {
      setSessions((prev) => prev.filter((s) => s.projectId === activeProjectId));
    }
    const filteringByQuery = Boolean(searchQuery.trim());
    let cancelled = false;
    void (async () => {
      try {
        const [rawList, org] = await Promise.all([
          window.veloom.sessions.list(activeProjectId, searchQuery),
          window.veloom.sessions.getOrganization(activeProjectId),
        ]);
        if (cancelled) return;
        let list = rawList;
        if (!filteringByQuery) {
          const effectiveProtectedIds = new Set<string>(
            emptySessionGuardsRef.current.streamingSessionIds ?? []
          );
          if (emptySessionGuardsRef.current.protectedSessionIds) {
            for (const sid of emptySessionGuardsRef.current.protectedSessionIds) {
              effectiveProtectedIds.add(sid);
            }
          }
          const liveSendingKey = emptySessionGuardsRef.current.sendingKey;
          if (liveSendingKey && !liveSendingKey.startsWith("new:")) {
            effectiveProtectedIds.add(liveSendingKey);
          }
          if (activeSessionRef.current) effectiveProtectedIds.add(activeSessionRef.current);
          if (pendingJumpSessionIdRef.current) effectiveProtectedIds.add(pendingJumpSessionIdRef.current);
          for (const sid of activeSendingSessionCounts.keys()) {
            effectiveProtectedIds.add(sid);
          }
          const { kept, prunable } = partitionPrunableEmptySessions(activeProjectId, rawList, {
            protectedSessionIds: effectiveProtectedIds,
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
        const forceNewChat = Boolean(
          pendingNewChatProjectIdRef && pendingNewChatProjectIdRef.current === activeProjectId
        );
        if (forceNewChat && pendingNewChatProjectIdRef) {
          pendingNewChatProjectIdRef.current = null;
        }
        if (jumpTarget && list.some((s) => s.id === jumpTarget)) {
          pendingJumpSessionIdRef.current = null;
          setActiveSessionId(jumpTarget);
        } else if (forceNewChat) {
          setActiveSessionId((cur) => (cur && list.some((s) => s.id === cur) ? cur : null));
        } else {
          const persistedSessionId = loadPersistedWorkspace().lastSessionByProject?.[activeProjectId];
          setActiveSessionId((cur) => {
            if (cur && list.some((s) => s.id === cur)) return cur;
            // Do not kick the user out of an open chat session just because sidebar search filtered the list
            if (!projectChanged && filteringByQuery && cur) return cur;
            if (persistedSessionId && list.some((s) => s.id === persistedSessionId))
              return persistedSessionId;
            return list[0]?.id ?? null;
          });
        }
      } catch (err) {
        if (cancelled) return;
        if (pendingNewChatProjectIdRef?.current === activeProjectId) {
          pendingNewChatProjectIdRef.current = null;
        }
        if (projectChanged) {
          messagesFetchSeqRef.current += 1;
          setSessions([]);
          setOrganization(DEFAULT_ORG);
          activeSessionRef.current = null;
          setActiveSessionId(null);
          setMessages([]);
        }
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, searchQuery]);

  // Messages for active session
  useEffect(() => {
    const seq = ++messagesFetchSeqRef.current;
    if (!activeSessionId) {
      histories.delete(messagesFetchSeqRef);
      setMessages([]);
      return;
    }
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    let live = true;
    setMessages((previous) => previous.filter((m) => m.sessionId === activeSessionId));
    void fetchTranscript(activeSessionId, messagesFetchSeqRef)
      .then((result) => {
        if (live && seq === messagesFetchSeqRef.current && activeSessionRef.current === activeSessionId) {
          const hydrated = params.hydrateEphemeralGrounding
            ? params.hydrateEphemeralGrounding(result)
            : result;
          setMessages((prev) =>
            hydrated.length || !prev.some((m) => m.id.startsWith("local-") && m.sessionId === activeSessionId)
              ? hydrated
              : prev
          );
        }
      })
      .catch(() => {});
    setErrorText(null);
    return () => {
      live = false;
    };
  }, [activeSessionId]);
}
