import type {
  LiteDomain,
  LitePreMeetingBriefView,
  LiteUpcomingMeetingSummary,
} from "@veloom/shared/LoomLite.js";

export interface LoomiBriefChatPayload {
  domain?: LiteDomain;
  meeting?: LiteUpcomingMeetingSummary | null;
  query?: string;
}

export interface LoomiBriefRightPanePayload {
  domain?: LiteDomain;
  meeting?: LiteUpcomingMeetingSummary | null;
  query?: string;
  initialBrief?: LitePreMeetingBriefView | null;
}

type ChatListener = (payload: LoomiBriefChatPayload) => void;
type RightPaneListener = (payload: LoomiBriefRightPanePayload) => void;
type ExpandMemoryListener = () => void;

const chatListeners = new Set<ChatListener>();
const rightPaneListeners = new Set<RightPaneListener>();
const expandMemoryListeners = new Set<ExpandMemoryListener>();

let pendingChatPayload: LoomiBriefChatPayload | null = null;
let pendingRightPanePayload: LoomiBriefRightPanePayload | null = null;
let pendingExpandMemory = false;

export function openLoomiBriefInChat(payload: LoomiBriefChatPayload = {}): void {
  if (chatListeners.size > 0) {
    pendingChatPayload = null;
    for (const listener of chatListeners) {
      listener(payload);
    }
    return;
  }
  pendingChatPayload = payload;
}

export function subscribeLoomiBriefInChat(cb: ChatListener): () => void {
  chatListeners.add(cb);
  if (pendingChatPayload) {
    const next = pendingChatPayload;
    pendingChatPayload = null;
    cb(next);
  }
  return () => {
    chatListeners.delete(cb);
  };
}

export function openLoomiBriefInRightPane(payload: LoomiBriefRightPanePayload): void {
  if (rightPaneListeners.size > 0) {
    pendingRightPanePayload = null;
    for (const listener of rightPaneListeners) {
      listener(payload);
    }
    return;
  }
  pendingRightPanePayload = payload;
}

export function subscribeLoomiBriefInRightPane(cb: RightPaneListener): () => void {
  rightPaneListeners.add(cb);
  if (pendingRightPanePayload) {
    const next = pendingRightPanePayload;
    pendingRightPanePayload = null;
    cb(next);
  }
  return () => {
    rightPaneListeners.delete(cb);
  };
}

export function requestExpandLoomiMemorySection(): void {
  if (expandMemoryListeners.size > 0) {
    pendingExpandMemory = false;
    for (const listener of expandMemoryListeners) {
      listener();
    }
    return;
  }
  pendingExpandMemory = true;
}

export function consumeExpandLoomiMemorySection(): boolean {
  const flag = pendingExpandMemory;
  pendingExpandMemory = false;
  return flag;
}

export function subscribeExpandLoomiMemorySection(cb: ExpandMemoryListener): () => void {
  expandMemoryListeners.add(cb);
  return () => {
    expandMemoryListeners.delete(cb);
  };
}

export function resetLoomiBriefEventState(): void {
  pendingChatPayload = null;
  pendingRightPanePayload = null;
  pendingExpandMemory = false;
}
