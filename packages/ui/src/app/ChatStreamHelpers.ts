import type { TimelineBlock } from "@veloom/shared";
import { applyStreamEventToBlocks } from "@veloom/shared/Timeline.js";
import type { LiveTurnState } from "./AppTypes.js";

export const BROWSER_OPEN_BURST_WINDOW_MS = 5_000;
export const BROWSER_OPEN_MAX_BURST = 4;
export const BROWSER_OPEN_DEDUPE_MS = 800;

export function isSafeBrowserOpenUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function mergeEphemeralGroundingBlocks(
  existing: TimelineBlock[],
  extra: TimelineBlock[]
): TimelineBlock[] {
  const extraByProvider = new Map<string, TimelineBlock>();
  for (const blk of extra) {
    if (blk.type === "web_grounding") extraByProvider.set(blk.grounding.provider, blk);
  }
  const replaced = new Set<string>();
  const merged = existing.map((blk) => {
    if (blk.type === "web_grounding" && !blk.grounding.persistAllowed) {
      const replacement = extraByProvider.get(blk.grounding.provider);
      if (replacement) {
        replaced.add(blk.grounding.provider);
        return replacement;
      }
    }
    return blk;
  });
  for (const blk of extra) {
    if (blk.type !== "web_grounding" || !replaced.has(blk.grounding.provider)) {
      merged.push(blk);
    }
  }
  return merged;
}

export const MAX_EPHEMERAL_GROUNDING_ENTRIES = 200;
export const MAX_SESSION_USAGES_ENTRIES = 200;
export const MAX_COMMANDS_BY_SESSION_ENTRIES = 100;

export type QueuedStreamDelta = { type: "text_delta" | "thought_delta"; text: string };

export function setBoundedRecordEntry<T>(
  prev: Record<string, T>,
  key: string,
  value: T,
  maxEntries: number
): Record<string, T> {
  const next: Record<string, T> = {};
  const keys = Object.keys(prev).filter((k) => k !== key);
  const keepFrom = Math.max(0, keys.length - Math.max(0, maxEntries - 1));
  for (let i = keepFrom; i < keys.length; i += 1) {
    const k = keys[i]!;
    next[k] = prev[k]!;
  }
  next[key] = value;
  return next;
}

export function reconcileStreamingSessionIds(
  prev: ReadonlySet<string>,
  liveTurns: Record<string, unknown>
): ReadonlySet<string> {
  const keys = Object.keys(liveTurns);
  if (keys.length === prev.size) {
    let identical = true;
    for (let i = 0; i < keys.length; i += 1) {
      if (!prev.has(keys[i]!)) {
        identical = false;
        break;
      }
    }
    if (identical) return prev;
  }
  return new Set(keys);
}

export function createPendingDeltaQueue() {
  const map = new Map<string, QueuedStreamDelta[]>();

  return {
    enqueue(sessionId: string, type: "text_delta" | "thought_delta", text: string): void {
      let queue = map.get(sessionId);
      if (!queue) {
        queue = [];
        map.set(sessionId, queue);
      }
      const last = queue[queue.length - 1];
      if (last && last.type === type) {
        last.text += text;
      } else {
        queue.push({ type, text });
      }
    },
    delete(sessionId: string): void {
      map.delete(sessionId);
    },
    clear(): void {
      map.clear();
    },
    applyForSession(turns: Record<string, LiveTurnState>, sessionId: string): Record<string, LiveTurnState> {
      const queued = map.get(sessionId);
      if (!queued || queued.length === 0) return turns;
      map.delete(sessionId);
      const curRef = turns[sessionId];
      if (!curRef) return turns;
      let nextBlocks = curRef.blocks;
      for (const delta of queued) {
        nextBlocks = applyStreamEventToBlocks(nextBlocks, { ...delta, sessionId });
      }
      return { ...turns, [sessionId]: { ...curRef, blocks: nextBlocks } };
    },
    applyAll(turns: Record<string, LiveTurnState>): Record<string, LiveTurnState> {
      if (map.size === 0) return turns;
      let nextTurns = turns;
      let changed = false;
      for (const [sid, queued] of map.entries()) {
        if (queued.length === 0) continue;
        const curRef = nextTurns[sid];
        if (!curRef) continue;
        let nextBlocks = curRef.blocks;
        for (const delta of queued) {
          nextBlocks = applyStreamEventToBlocks(nextBlocks, { ...delta, sessionId: sid });
        }
        if (!changed) {
          nextTurns = { ...nextTurns };
          changed = true;
        }
        nextTurns[sid] = { ...curRef, blocks: nextBlocks };
      }
      map.clear();
      return nextTurns;
    },
  };
}
