import { DEFAULT_NEW_SESSION_TITLE, type SessionRecord } from "@veloom/shared/CoreTypes.js";

export function makeChatDraftScopeKey(projectId: string | null, sessionId: string | null): string {
  return JSON.stringify([projectId, sessionId]);
}

export function sessionHasDraft(
  projectId: string | null,
  sessionId: string | null,
  readDraftText: (scopeKey: string) => string,
  hasDraftAttachments?: (projectId: string | null, sessionId: string | null) => boolean
): boolean {
  const key = makeChatDraftScopeKey(projectId, sessionId);
  if (readDraftText(key).trim().length > 0) return true;
  return Boolean(hasDraftAttachments?.(projectId, sessionId));
}

/**
 * Returns true only for an untouched default "新对话" with zero persisted messages
 * (any sent message, error turn, failed execution, user draft, pin, group, rename,
 * archive, branch, or linked action prevents pruning).
 */
export function isPureEmptyDefaultSession(
  session: SessionRecord,
  opts: {
    hasDraft: boolean;
    isActiveTurn: boolean;
  }
): boolean {
  if (session.messageCount !== 0) return false;
  if (opts.hasDraft || opts.isActiveTurn) return false;
  if (session.title.trim() !== DEFAULT_NEW_SESSION_TITLE) return false;
  if (session.pinned || session.archived || session.groupId) return false;
  if (session.linkedActionId || session.parentSessionId) return false;
  return true;
}

export function partitionPrunableEmptySessions(
  projectId: string,
  sessions: readonly SessionRecord[],
  opts: {
    protectedSessionIds?: ReadonlySet<string>;
    readDraftText: (scopeKey: string) => string;
    hasDraftAttachments?: (projectId: string | null, sessionId: string | null) => boolean;
  }
): { kept: SessionRecord[]; prunable: SessionRecord[] } {
  const kept: SessionRecord[] = [];
  const prunable: SessionRecord[] = [];
  for (const session of sessions) {
    const isProtected = Boolean(opts.protectedSessionIds?.has(session.id));
    const hasDraft = sessionHasDraft(projectId, session.id, opts.readDraftText, opts.hasDraftAttachments);
    if (isPureEmptyDefaultSession(session, { hasDraft, isActiveTurn: isProtected })) {
      prunable.push(session);
    } else {
      kept.push(session);
    }
  }
  return { kept, prunable };
}

export function formatDraftPreviewTitle(rawText: string): string {
  const firstLine = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
}
