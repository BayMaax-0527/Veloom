import type { LiteDomain, LiteRequest, LiteView } from "@veloom/shared/LoomLite.js";

export const LOOMI_TRIGGER_BRIEF_EVENT = "veloom:trigger-loomi-brief";

export interface LoomiTriggerBriefDetail {
  domain?: LiteDomain;
  meetingOriginalId?: string;
  personQuery?: string;
}

export type PublishPreMeetingBriefResult = LiteView & {
  publishedBriefTurnId?: string;
};

type ExpandMemoryListener = () => void;

const expandMemoryListeners = new Set<ExpandMemoryListener>();
let pendingExpandMemory = false;
let pendingBriefTrigger: LoomiTriggerBriefDetail | null = null;
let briefListenerCount = 0;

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

export function dispatchTriggerLoomiBrief(detail: LoomiTriggerBriefDetail = {}): void {
  if (briefListenerCount > 0) {
    pendingBriefTrigger = null;
    window.dispatchEvent(new CustomEvent<LoomiTriggerBriefDetail>(LOOMI_TRIGGER_BRIEF_EVENT, { detail }));
    return;
  }
  pendingBriefTrigger = detail;
}

export function subscribeTriggerLoomiBrief(cb: (detail: LoomiTriggerBriefDetail) => void): () => void {
  briefListenerCount += 1;
  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<LoomiTriggerBriefDetail | undefined>).detail ?? {};
    pendingBriefTrigger = null;
    cb(detail);
  };
  window.addEventListener(LOOMI_TRIGGER_BRIEF_EVENT, onEvent);
  if (pendingBriefTrigger) {
    const next = pendingBriefTrigger;
    pendingBriefTrigger = null;
    cb(next);
  }
  return () => {
    briefListenerCount = Math.max(0, briefListenerCount - 1);
    window.removeEventListener(LOOMI_TRIGGER_BRIEF_EVENT, onEvent);
  };
}

export async function publishLoomiPreMeetingBrief(
  lite: (req: LiteRequest) => Promise<LiteView>,
  detail: LoomiTriggerBriefDetail
): Promise<PublishPreMeetingBriefResult> {
  const req = {
    op: "publishPreMeetingBrief",
    ...(detail.domain ? { domain: detail.domain } : {}),
    ...(detail.meetingOriginalId ? { meetingOriginalId: detail.meetingOriginalId } : {}),
    ...(detail.personQuery ? { personQuery: detail.personQuery } : {}),
  };
  return (await lite(req as unknown as LiteRequest)) as PublishPreMeetingBriefResult;
}

export function scrollLoomiTurnIntoView(turnId: string, root: ParentNode | null = document): void {
  if (!root || !turnId) return;
  const nodes = root.querySelectorAll<HTMLElement>("[data-turn-id]");
  const target = Array.from(nodes).find((el) => el.dataset.turnId === turnId);
  if (!target || typeof target.scrollIntoView !== "function") return;
  const reduced =
    typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
}

export async function focusPublishedLoomiBriefTurn(
  agent: {
    windowAnchor: unknown;
    returnToLatest: () => Promise<void>;
    refresh: () => Promise<void>;
    jumpToTurn: (target: { turnId: string }) => Promise<{ found: boolean }>;
  },
  res: PublishPreMeetingBriefResult,
  root: ParentNode | null = document
): Promise<boolean> {
  const turnId = res.publishedBriefTurnId;
  if (!turnId) return false;
  const inLatest = res.turns.some((item) => item.id === turnId);
  if (inLatest) {
    if (agent.windowAnchor) await agent.returnToLatest();
    else await agent.refresh();
    requestAnimationFrame(() => scrollLoomiTurnIntoView(turnId, root));
  } else {
    await agent.jumpToTurn({ turnId });
  }
  return true;
}

export function resetLoomiMemoryEventState(): void {
  pendingExpandMemory = false;
  pendingBriefTrigger = null;
}
