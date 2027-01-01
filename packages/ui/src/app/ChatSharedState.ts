import type { SessionRecord } from "@veloom/shared";
import { useSyncExternalStore } from "react";

// Shared monotonic sequence counter across workspace bootstrap, stream turn completion,
// refreshSessions, and reorder callbacks so stale list responses never overwrite newer filters.
export const sessionsListSeqRef = { current: 0 };

// Independent session record cache updated by session_updated, updateConfig, and list merges
// so activeSession stays fresh even when filtered out by sidebar search.
const sessionRecordMap = new Map<string, SessionRecord>();
let sessionCacheVersion = 0;
const sessionCacheListeners = new Set<() => void>();

function notifySessionCache(): void {
  sessionCacheVersion += 1;
  for (const listener of sessionCacheListeners) listener();
}

export function upsertSessionRecordCache(record: SessionRecord | null | undefined): void {
  if (!record?.id) return;
  const prev = sessionRecordMap.get(record.id);
  if (prev === record) return;
  sessionRecordMap.set(record.id, record);
  notifySessionCache();
}

export function upsertSessionRecordsCache(records: readonly SessionRecord[]): void {
  let changed = false;
  for (const record of records) {
    if (!record?.id) continue;
    if (sessionRecordMap.get(record.id) !== record) {
      sessionRecordMap.set(record.id, record);
      changed = true;
    }
  }
  if (changed) notifySessionCache();
}

export function removeSessionRecordCache(sessionId: string): void {
  if (sessionRecordMap.delete(sessionId)) {
    notifySessionCache();
  }
}

export function clearSessionRecordCache(): void {
  if (sessionRecordMap.size > 0) {
    sessionRecordMap.clear();
    notifySessionCache();
  }
}

export function getCachedSessionRecord(sessionId: string | null | undefined): SessionRecord | null {
  if (!sessionId) return null;
  return sessionRecordMap.get(sessionId) ?? null;
}

export function subscribeSessionRecordCache(listener: () => void): () => void {
  sessionCacheListeners.add(listener);
  return () => {
    sessionCacheListeners.delete(listener);
  };
}

export function useSessionRecordCacheVersion(): number {
  return useSyncExternalStore(
    subscribeSessionRecordCache,
    () => sessionCacheVersion,
    () => sessionCacheVersion
  );
}

// Monotonic restore counter bumped on app_state_restored so agent workflow hooks re-sync
// even when activeSessionId is unchanged after a point-in-time rollback.
let restoreGeneration = 0;
const restoreListeners = new Set<() => void>();

export function bumpRestoreGeneration(): void {
  restoreGeneration += 1;
  for (const listener of restoreListeners) listener();
}

export function getRestoreGeneration(): number {
  return restoreGeneration;
}

export function subscribeRestoreGeneration(listener: () => void): () => void {
  restoreListeners.add(listener);
  return () => {
    restoreListeners.delete(listener);
  };
}

export function useRestoreGeneration(): number {
  return useSyncExternalStore(subscribeRestoreGeneration, getRestoreGeneration, getRestoreGeneration);
}

// Tracks whether the Quick Chat transcript panel is currently mounted and visible so
// useChatScroll and useAppAgentRuntime (markSessionSeen) work outside navTab === "chat".
let quickTranscriptActiveCount = 0;
const quickTranscriptListeners = new Set<() => void>();

export function enterQuickTranscriptActive(): () => void {
  quickTranscriptActiveCount += 1;
  if (quickTranscriptActiveCount === 1) {
    for (const listener of quickTranscriptListeners) listener();
  }
  return () => {
    quickTranscriptActiveCount = Math.max(0, quickTranscriptActiveCount - 1);
    if (quickTranscriptActiveCount === 0) {
      for (const listener of quickTranscriptListeners) listener();
    }
  };
}

export function getQuickTranscriptActive(): boolean {
  return quickTranscriptActiveCount > 0;
}

export function subscribeQuickTranscriptActive(listener: () => void): () => void {
  quickTranscriptListeners.add(listener);
  return () => {
    quickTranscriptListeners.delete(listener);
  };
}

export function useQuickTranscriptActive(): boolean {
  return useSyncExternalStore(
    subscribeQuickTranscriptActive,
    getQuickTranscriptActive,
    getQuickTranscriptActive
  );
}

// Tracks per-turn / per-block disclosure state across live -> persisted MessageTimeline handoff.
const turnDisclosureCache = new Map<string, boolean>();
const MAX_DISCLOSURE_ENTRIES = 256;

export function setTurnDisclosureState(key: string, open: boolean): void {
  if (turnDisclosureCache.has(key)) turnDisclosureCache.delete(key);
  turnDisclosureCache.set(key, open);
  if (turnDisclosureCache.size > MAX_DISCLOSURE_ENTRIES) {
    const oldest = turnDisclosureCache.keys().next().value;
    if (oldest !== undefined) turnDisclosureCache.delete(oldest);
  }
}

export function getTurnDisclosureState(key: string): boolean | undefined {
  return turnDisclosureCache.get(key);
}
