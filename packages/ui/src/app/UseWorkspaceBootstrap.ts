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
} from "@veloom/shared";
import type React from "react";
import { useEffect, useRef } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { DEFAULT_ORG, DEFAULT_PREFERENCES } from "./AppTypes.js";
import { sessionsListSeqRef, upsertSessionRecordsCache } from "./ChatSharedState.js";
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
  const sessions = getVeloomClient().sessions;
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
    activeProjectId,
    activeProjectPath,
    searchQuery,
    activeSessionId,
    activeSessionRef,
    providers,
    currentProviderId,
    messagesFetchSeqRef: explicitMessagesFetchSeqRef,
  } = params;

  const messagesFetchSeqRef = resolveSharedMessagesFetchSeqRef(activeSessionRef, explicitMessagesFetchSeqRef);
  const latestRef = useRef({ params, messagesFetchSeqRef });
  latestRef.current = { params, messagesFetchSeqRef };

  // Initial app data bootstrap
  useEffect(() => {
    let active = true;
    void (async () => {
      const client = getVeloomClient();
      const providersPromise = client.providers.list().catch((err) => {
        if (active) latestRef.current.params.setErrorText(String(err));
        return null;
      });
      const [projs, persistedPrefs] = await Promise.all([
        client.projects.list(),
        client.settings.getPreferences().catch((error) => {
          if (active) latestRef.current.params.setErrorText(String(error));
          return null;
        }),
      ]);
      if (!active) return;
      const cur = latestRef.current.params;
      const savedPrefs = persistedPrefs ?? DEFAULT_PREFERENCES;
      cur.setPreferences(savedPrefs);
      cur.setProjects(projs);
      if (projs.length > 0) {
        const savedProjectId = loadPersistedWorkspace().lastProjectId;
        const matched = savedProjectId ? projs.find((p) => p.id === savedProjectId) : null;
        cur.setActiveProjectId(matched?.id ?? projs[0].id);
      }
      const provs = await providersPromise;
      if (!active || !provs) return;
      const live = latestRef.current.params;
      live.setProviders(provs);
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
      live.setDraftProviderId(firstReady);
      if (preferredReady) {
        live.setDraftModelId(savedPrefs.defaultModelId);
        live.setDraftThoughtLevel(savedPrefs.defaultThoughtLevel);
      } else {
        live.setDraftModelId(null);
        live.setDraftThoughtLevel(null);
      }
      if (
        persistedPrefs &&
        !persistedPrefs.onboardingCompleted &&
        (!projs.length || !provs.some((p) => p.ready))
      ) {
        live.setOnboardingOpen(true);
      }
    })().catch((err) => {
      if (active) latestRef.current.params.setErrorText(String(err));
    });
    return () => {
      active = false;
    };
  }, []);

  // Schedules for active project
  useEffect(() => {
    if (!activeProjectId) {
      latestRef.current.params.setScheduleTasks([]);
      latestRef.current.params.setSelectedScheduleTaskId(null);
      return;
    }
    let cancelled = false;
    void getVeloomClient()
      .schedules.list(activeProjectId)
      .then((list) => {
        if (!cancelled) latestRef.current.params.setScheduleTasks(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeProjectId]);

  // Pending canvas drafts for active project
  useEffect(() => {
    const cur = latestRef.current.params;
    cur.setDrafts([]);
    if (activeProjectPath) {
      void cur.refreshDrafts().catch((error) => latestRef.current.params.setErrorText(String(error)));
    }
  }, [activeProjectPath]);

  // Active provider config (models + thought levels)
  const prevConfigProjectRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const prov = providers.find((p) => p.id === currentProviderId);
    const projectChanged =
      prevConfigProjectRef.current !== undefined && prevConfigProjectRef.current !== activeProjectId;
    prevConfigProjectRef.current = activeProjectId;
    if (!prov?.ready || projectChanged) {
      latestRef.current.params.setProviderConfigs((prev) => {
        const { [currentProviderId]: previous, ...otherProviders } = prev;
        return previous ? otherProviders : prev;
      });
    }
    if (!prov?.ready) {
      latestRef.current.params.setLoadingConfig(false);
      return;
    }
    let cancelled = false;
    latestRef.current.params.setLoadingConfig(true);
    getVeloomClient()
      .providers.getConfig(currentProviderId, activeSessionId, activeProjectId)
      .then((cfg) => {
        if (cancelled) return;
        const live = latestRef.current.params;
        live.setProviderConfigs((prev) => ({ ...prev, [currentProviderId]: cfg }));
        if (!activeSessionId) {
          live.setDraftModelId((m) => m ?? cfg.currentModelId);
          live.setDraftThoughtLevel((t) => t ?? cfg.currentThoughtLevel);
        }
      })
      .catch((error) => {
        if (!cancelled) latestRef.current.params.setErrorText(String(error));
      })
      .finally(() => {
        if (!cancelled) latestRef.current.params.setLoadingConfig(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProviderId, activeSessionId, activeProjectId, providers]);

  // Sessions & conversation organization for active project
  const prevSessionsProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const { params: cur, messagesFetchSeqRef: fetchSeqRef } = latestRef.current;
    if (!activeProjectId) {
      prevSessionsProjectRef.current = null;
      fetchSeqRef.current += 1;
      cur.setSessions([]);
      cur.setOrganization(DEFAULT_ORG);
      cur.setActiveSessionId(null);
      cur.setMessages([]);
      return;
    }
    const projectChanged = prevSessionsProjectRef.current !== activeProjectId;
    prevSessionsProjectRef.current = activeProjectId;
    if (projectChanged) {
      cur.setSessions((prev) => prev.filter((s) => s.projectId === activeProjectId));
    }
    const filteringByQuery = Boolean(searchQuery.trim());
    let cancelled = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const runFetch = () => {
      const listSeq = ++sessionsListSeqRef.current;
      void (async () => {
        try {
          const sessionsApi = getVeloomClient().sessions;
          const [rawList, org] = await Promise.all([
            sessionsApi.list(activeProjectId, searchQuery),
            sessionsApi.getOrganization(activeProjectId),
          ]);
          if (cancelled || listSeq !== sessionsListSeqRef.current) return;
          const live = latestRef.current.params;
          let list = rawList;
          if (!filteringByQuery) {
            const effectiveProtectedIds = new Set<string>(live.streamingSessionIds ?? []);
            if (live.protectedSessionIds) {
              for (const sid of live.protectedSessionIds) {
                effectiveProtectedIds.add(sid);
              }
            }
            const liveSendingKey = live.sendingKey;
            if (liveSendingKey && !liveSendingKey.startsWith("new:")) {
              effectiveProtectedIds.add(liveSendingKey);
            }
            if (live.activeSessionRef.current) effectiveProtectedIds.add(live.activeSessionRef.current);
            if (live.pendingJumpSessionIdRef.current) {
              effectiveProtectedIds.add(live.pendingJumpSessionIdRef.current);
            }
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
              hasDraftAttachments: live.hasDraftAttachments,
            });
            list = kept;
            for (const empty of prunable) {
              void sessionsApi.delete(empty.id).catch(() => {});
            }
          }
          upsertSessionRecordsCache(list);
          live.setSessions(list);
          live.setOrganization(org);
          const jumpTarget = live.pendingJumpSessionIdRef.current;
          const forceNewChat = Boolean(
            live.pendingNewChatProjectIdRef && live.pendingNewChatProjectIdRef.current === activeProjectId
          );
          if (forceNewChat && live.pendingNewChatProjectIdRef) {
            live.pendingNewChatProjectIdRef.current = null;
          }
          if (jumpTarget && list.some((s) => s.id === jumpTarget)) {
            live.pendingJumpSessionIdRef.current = null;
            live.setActiveSessionId(jumpTarget);
          } else if (forceNewChat) {
            live.setActiveSessionId((c) => (c && list.some((s) => s.id === c) ? c : null));
          } else {
            const persistedSessionId = loadPersistedWorkspace().lastSessionByProject?.[activeProjectId];
            live.setActiveSessionId((c) => {
              if (c && list.some((s) => s.id === c)) return c;
              // Never switch away from an open session or New Chat draft (c === null) when only searchQuery changed.
              if (!projectChanged) return c;
              if (persistedSessionId && list.some((s) => s.id === persistedSessionId))
                return persistedSessionId;
              return list[0]?.id ?? null;
            });
          }
        } catch (err) {
          if (cancelled) return;
          const live = latestRef.current.params;
          if (live.pendingNewChatProjectIdRef?.current === activeProjectId) {
            live.pendingNewChatProjectIdRef.current = null;
          }
          if (projectChanged) {
            fetchSeqRef.current += 1;
            live.setSessions([]);
            live.setOrganization(DEFAULT_ORG);
            live.activeSessionRef.current = null;
            live.setActiveSessionId(null);
            live.setMessages([]);
          }
          live.setErrorText(err instanceof Error ? err.message : String(err));
        }
      })();
    };
    if (!projectChanged && filteringByQuery) {
      debounceTimer = setTimeout(runFetch, 150);
    } else {
      runFetch();
    }
    return () => {
      cancelled = true;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
    };
  }, [activeProjectId, searchQuery]);

  // Messages for active session
  useEffect(() => {
    const { params: cur, messagesFetchSeqRef: fetchSeqRef } = latestRef.current;
    const seq = ++fetchSeqRef.current;
    if (!activeSessionId) {
      histories.delete(fetchSeqRef);
      cur.setMessages([]);
      return;
    }
    cur.stickToBottomRef.current = true;
    cur.setShowJumpBottom(false);
    let liveFlag = true;
    cur.setMessages((previous) => previous.filter((m) => m.sessionId === activeSessionId));
    void fetchTranscript(activeSessionId, fetchSeqRef)
      .then((result) => {
        const live = latestRef.current.params;
        if (liveFlag && seq === fetchSeqRef.current && live.activeSessionRef.current === activeSessionId) {
          const hydrated = live.hydrateEphemeralGrounding ? live.hydrateEphemeralGrounding(result) : result;
          live.setMessages((prev) =>
            hydrated.length || !prev.some((m) => m.id.startsWith("local-") && m.sessionId === activeSessionId)
              ? hydrated
              : prev
          );
        }
      })
      .catch(() => {});
    cur.setErrorText(null);
    return () => {
      liveFlag = false;
    };
  }, [activeSessionId]);
}
