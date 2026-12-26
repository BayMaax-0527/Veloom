function normalizeOriginKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase().slice(0, 128) || "unknown";
  }
}

export type LlmRequestPriority = "foreground" | "background";

interface Waiter {
  priority: LlmRequestPriority;
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface OriginSlot {
  active: number;
  foregroundQueue: Waiter[];
  backgroundQueue: Waiter[];
}

export class OriginConcurrencyLimiter {
  readonly maxConcurrentPerOrigin: number;
  private readonly slots = new Map<string, OriginSlot>();

  constructor(maxConcurrentPerOrigin = 4) {
    this.maxConcurrentPerOrigin = Math.max(1, Math.min(32, Math.floor(maxConcurrentPerOrigin)));
  }

  private getSlot(originKey: string): OriginSlot {
    let slot = this.slots.get(originKey);
    if (!slot) {
      slot = { active: 0, foregroundQueue: [], backgroundQueue: [] };
      this.slots.set(originKey, slot);
    }
    return slot;
  }

  private createRelease(originKey: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const slot = this.slots.get(originKey);
      if (!slot) return;
      slot.active = Math.max(0, slot.active - 1);
      while (slot.active < this.maxConcurrentPerOrigin) {
        const next = slot.foregroundQueue.shift() ?? slot.backgroundQueue.shift();
        if (!next) break;
        next.cleanup();
        slot.active += 1;
        next.resolve(this.createRelease(originKey));
      }
      if (slot.active === 0 && slot.foregroundQueue.length === 0 && slot.backgroundQueue.length === 0) {
        this.slots.delete(originKey);
      }
    };
  }

  acquire(
    rawUrl: string,
    priority: LlmRequestPriority = "foreground",
    signal?: AbortSignal
  ): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("请求已取消"));
    }
    const originKey = normalizeOriginKey(rawUrl);
    const slot = this.getSlot(originKey);
    if (slot.active < this.maxConcurrentPerOrigin) {
      slot.active += 1;
      return Promise.resolve(this.createRelease(originKey));
    }

    return new Promise<() => void>((resolve, reject) => {
      const queue = priority === "foreground" ? slot.foregroundQueue : slot.backgroundQueue;
      const waiter: Waiter = {
        priority,
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        waiter.cleanup();
        if (slot.active === 0 && slot.foregroundQueue.length === 0 && slot.backgroundQueue.length === 0) {
          this.slots.delete(originKey);
        }
        reject(signal?.reason instanceof Error ? signal.reason : new Error("请求已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  }

  async run<T>(
    rawUrl: string,
    fn: () => Promise<T>,
    options?: { priority?: LlmRequestPriority; signal?: AbortSignal }
  ): Promise<T> {
    const release = await this.acquire(rawUrl, options?.priority ?? "foreground", options?.signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  stats(rawUrl: string): { active: number; queuedForeground: number; queuedBackground: number } {
    const slot = this.slots.get(normalizeOriginKey(rawUrl));
    if (!slot) return { active: 0, queuedForeground: 0, queuedBackground: 0 };
    return {
      active: slot.active,
      queuedForeground: slot.foregroundQueue.length,
      queuedBackground: slot.backgroundQueue.length,
    };
  }
}

export function createLlmConcurrencyLimiter(maxConcurrentPerOrigin = 4): OriginConcurrencyLimiter {
  return new OriginConcurrencyLimiter(maxConcurrentPerOrigin);
}

export const globalLlmConcurrencyLimiter = createLlmConcurrencyLimiter(4);
