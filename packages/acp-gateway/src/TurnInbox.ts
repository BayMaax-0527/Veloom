import { randomUUID } from "node:crypto";
import {
  parseReplicationCommand,
  type ReplaySelection,
  replaySelection,
} from "@veloom/shared/Replication.js";
import type {
  PromptAttachment,
  TurnInboxItem,
  TurnInboxItemKind,
  TurnInboxSnapshot,
} from "@veloom/shared/Types.js";

export type TurnInboxQueueTarget = "nextStep" | "nextTurn";
export type TurnInboxChangeListener = (snapshot: TurnInboxSnapshot) => void;

/**
 * Two-queue turn inbox inspired by DSH's `next-step` / `next-turn` split:
 * - `nextStep`: steers and context injections consumed at the next LLM step boundary.
 * - `nextTurn`: queued follow-up prompts consumed sequentially after the active turn completes.
 */
export class TurnInbox {
  private readonly nextStepQueue: TurnInboxItem[] = [];
  private readonly nextTurnQueue: TurnInboxItem[] = [];
  private readonly listeners = new Set<TurnInboxChangeListener>();
  private pendingClaims: TurnInboxItem[] = [];
  private lastClaimTarget: TurnInboxQueueTarget = "nextStep";
  private claimDiscarded = false;
  private clearGen = 0;

  constructor(onChange?: TurnInboxChangeListener) {
    if (onChange) this.listeners.add(onChange);
  }

  get clearGeneration(): number {
    return this.clearGen;
  }

  onChange(listener: TurnInboxChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get hasPending(): boolean {
    return this.nextStepQueue.length > 0 || this.nextTurnQueue.length > 0;
  }

  get hasNextStep(): boolean {
    return this.nextStepQueue.length > 0;
  }

  get hasUserSteer(): boolean {
    return this.nextStepQueue.some((item) => item.kind === "steer");
  }

  get hasNextTurn(): boolean {
    return this.nextTurnQueue.length > 0;
  }

  steer(text: string, source?: string, attachments?: readonly PromptAttachment[]): TurnInboxItem {
    return this.enqueue("nextStep", "steer", text, source, attachments);
  }

  followup(
    text: string,
    source?: string,
    attachments?: readonly PromptAttachment[],
    replay?: ReplaySelection
  ): TurnInboxItem {
    return this.enqueue("nextTurn", "followup", text, source, attachments, replay);
  }

  inject(text: string, source?: string): TurnInboxItem {
    return this.enqueue("nextStep", "inject", text, source);
  }

  /**
   * Claims all queued `nextStep` items in FIFO order for the upcoming model step.
   * Call `settleClaims()` once the model step consumes them, or `returnClaims()` if
   * the step never opened (e.g. cancelled before dispatch).
   */
  claimStep(): TurnInboxItem[] {
    if (this.nextStepQueue.length === 0) return [];
    this.claimDiscarded = false;
    const claimed = this.nextStepQueue.splice(0, this.nextStepQueue.length);
    this.pendingClaims = [...this.pendingClaims, ...claimed];
    this.lastClaimTarget = "nextStep";
    this.notify();
    return claimed.map((item) => ({ ...item }));
  }

  /**
   * Claims the head item from `nextTurn` in FIFO order for a subsequent chat turn.
   */
  claimTurn(): TurnInboxItem | null {
    if (this.nextTurnQueue.length === 0) return null;
    this.claimDiscarded = false;
    const item = this.nextTurnQueue.shift()!;
    this.pendingClaims = [...this.pendingClaims, item];
    this.lastClaimTarget = "nextTurn";
    this.notify();
    return { ...item };
  }

  /**
   * Marks previously claimed items as consumed so a subsequent `returnClaims()` is a no-op.
   * When `ids` are provided, only those claimed items are settled so concurrent claims remain tracked.
   */
  settleClaims(ids?: readonly string[]): void {
    if (ids && ids.length > 0) {
      const settledIds = new Set(ids);
      this.pendingClaims = this.pendingClaims.filter((item) => !settledIds.has(item.id));
      if (this.pendingClaims.length === 0) this.claimDiscarded = false;
      return;
    }
    this.pendingClaims = [];
    this.claimDiscarded = false;
  }

  /**
   * Restores claimed items to the head of a queue in order without duplicating IDs.
   * When called with no arguments, restores any unsettled claim batch unless `clear()` discarded it.
   */
  returnClaims(items?: readonly TurnInboxItem[], target?: TurnInboxQueueTarget): TurnInboxItem[] {
    if (!items && this.claimDiscarded) {
      this.pendingClaims = [];
      return [];
    }
    const sourceItems = items ? [...items] : this.pendingClaims.splice(0, this.pendingClaims.length);
    if (items && items.length > 0 && this.pendingClaims.length > 0) {
      const returnedIds = new Set(items.map((item) => item.id));
      this.pendingClaims = this.pendingClaims.filter((item) => !returnedIds.has(item.id));
    }
    if (sourceItems.length === 0) return [];
    const destination = target ?? this.lastClaimTarget;
    const existingIds = new Set<string>([
      ...this.nextStepQueue.map((item) => item.id),
      ...this.nextTurnQueue.map((item) => item.id),
    ]);
    const unique = sourceItems.filter((item) => {
      if (existingIds.has(item.id)) return false;
      existingIds.add(item.id);
      return true;
    });
    if (unique.length === 0) return [];
    const queue = destination === "nextStep" ? this.nextStepQueue : this.nextTurnQueue;
    queue.unshift(...unique.map((item) => ({ ...item })));
    this.notify();
    return unique.map((item) => ({ ...item }));
  }

  /**
   * Removes queued items matching `predicate` from the specified queue(s) (default both)
   * and returns the removed items in FIFO order.
   */
  drainWhere(predicate: (item: TurnInboxItem) => boolean, target?: TurnInboxQueueTarget): TurnInboxItem[] {
    const removed: TurnInboxItem[] = [];
    const drainQueue = (queue: TurnInboxItem[]) => {
      for (let i = 0; i < queue.length; ) {
        if (predicate(queue[i]!)) {
          removed.push(...queue.splice(i, 1));
        } else {
          i += 1;
        }
      }
    };
    if (!target || target === "nextStep") drainQueue(this.nextStepQueue);
    if (!target || target === "nextTurn") drainQueue(this.nextTurnQueue);
    if (removed.length > 0) this.notify();
    return removed.map((item) => ({ ...item }));
  }

  replace(id: string, rawText: string): TurnInboxItem | null {
    const text = rawText.trim();
    const updateIn = (queue: TurnInboxItem[]): TurnInboxItem | null => {
      const idx = queue.findIndex((item) => item.id === id);
      if (idx < 0) return null;
      const existing = queue[idx]!;
      if (!text && !(existing.attachments && existing.attachments.length > 0)) {
        throw new Error("TurnInbox item text must not be empty");
      }
      const updated: TurnInboxItem = { ...existing, text };
      if (existing.replay && !replaySelection(text, existing.replay)) delete updated.replay;
      queue[idx] = updated;
      this.notify();
      return { ...updated, ...(updated.attachments ? { attachments: [...updated.attachments] } : {}) };
    };
    return updateIn(this.nextTurnQueue) ?? updateIn(this.nextStepQueue);
  }

  promoteToSteer(id: string): TurnInboxItem | null {
    const turnIdx = this.nextTurnQueue.findIndex((item) => item.id === id);
    if (turnIdx < 0) return null;
    const candidate = this.nextTurnQueue[turnIdx];
    if (!candidate) return null;
    // Replication / replay commands require their own skill context and turn setup; never inject mid-turn.
    if (candidate.replay || parseReplicationCommand(candidate.text)) {
      return null;
    }
    const [existing] = this.nextTurnQueue.splice(turnIdx, 1);
    if (!existing) return null;
    const promoted: TurnInboxItem = {
      ...existing,
      kind: "steer",
      createdAt: Date.now(),
    };
    this.nextStepQueue.push(promoted);
    this.notify();
    return { ...promoted, ...(promoted.attachments ? { attachments: [...promoted.attachments] } : {}) };
  }

  /**
   * Demotes unconsumed user `nextStep` steers to the head of `nextTurn` when a turn
   * ends via cancellation or error so they never hijack the next unrelated turn or
   * remain frozen in PendingSteerBubbles on an idle session.
   */
  demoteUnconsumedSteers(): TurnInboxItem[] {
    if (this.nextStepQueue.length === 0) return [];
    const leftover = this.nextStepQueue.splice(0, this.nextStepQueue.length);
    const demoted: TurnInboxItem[] = [];
    for (const item of leftover) {
      if (item.source === "todo-reminder") continue;
      if (item.kind === "steer") {
        demoted.push({ ...item, kind: "followup" });
      }
    }
    if (demoted.length > 0) {
      this.nextTurnQueue.unshift(...demoted);
    }
    this.notify();
    return demoted.map((item) => ({
      ...item,
      ...(item.attachments ? { attachments: [...item.attachments] } : {}),
    }));
  }

  remove(id: string): boolean {
    const stepIdx = this.nextStepQueue.findIndex((item) => item.id === id);
    if (stepIdx >= 0) {
      this.nextStepQueue.splice(stepIdx, 1);
      this.notify();
      return true;
    }
    const turnIdx = this.nextTurnQueue.findIndex((item) => item.id === id);
    if (turnIdx >= 0) {
      this.nextTurnQueue.splice(turnIdx, 1);
      this.notify();
      return true;
    }
    return false;
  }

  clear(): boolean {
    const hadItems = this.nextStepQueue.length > 0 || this.nextTurnQueue.length > 0;
    this.clearGen += 1;
    this.claimDiscarded = true;
    this.pendingClaims = [];
    this.nextStepQueue.length = 0;
    this.nextTurnQueue.length = 0;
    if (hadItems) this.notify();
    return hadItems;
  }

  snapshot(): TurnInboxSnapshot {
    return {
      nextStep: this.nextStepQueue.map((item) => ({
        ...item,
        ...(item.attachments ? { attachments: [...item.attachments] } : {}),
      })),
      nextTurn: this.nextTurnQueue.map((item) => ({
        ...item,
        ...(item.attachments ? { attachments: [...item.attachments] } : {}),
      })),
    };
  }

  private enqueue(
    target: TurnInboxQueueTarget,
    kind: TurnInboxItemKind,
    rawText: string,
    source?: string,
    attachments?: readonly PromptAttachment[],
    replay?: ReplaySelection
  ): TurnInboxItem {
    const text = rawText.trim();
    const validAttachments = attachments && attachments.length > 0 ? [...attachments] : undefined;
    if (!text && !validAttachments) {
      throw new Error("TurnInbox item text must not be empty");
    }
    const item: TurnInboxItem = {
      id: randomUUID(),
      kind,
      text,
      ...(validAttachments ? { attachments: validAttachments } : {}),
      ...(replay && replaySelection(text, replay) ? { replay } : {}),
      createdAt: Date.now(),
      ...(source ? { source } : {}),
    };
    const queue = target === "nextStep" ? this.nextStepQueue : this.nextTurnQueue;
    queue.push(item);
    this.notify();
    return { ...item, ...(validAttachments ? { attachments: [...validAttachments] } : {}) };
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Listener errors must never destabilize inbox mutations.
      }
    }
  }
}

export function formatTurnInboxItemsForModel(items: readonly TurnInboxItem[]): string {
  return items
    .map((item) => {
      if (item.kind === "inject") {
        return `<system_reminder>\n${item.text}\n</system_reminder>`;
      }
      return item.text;
    })
    .filter(Boolean)
    .join("\n\n");
}
