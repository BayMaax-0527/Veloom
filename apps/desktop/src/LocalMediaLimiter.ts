export class AsyncSemaphore {
  readonly capacity: number;
  private active = 0;
  private readonly queue: Array<{
    resolve: (release: () => void) => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
  }> = [];

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) {
        next.cleanup();
        this.active += 1;
        next.resolve(this.makeRelease());
      }
    };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("操作已取消"));
    }
    if (this.active < this.capacity) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        entry.cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("操作已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const sofficeSemaphore = new AsyncSemaphore(2);
export const ocrSemaphore = new AsyncSemaphore(2);
export const officeWorkerSemaphore = new AsyncSemaphore(3);

export const HARDENED_PDFJS_OPTIONS = {
  disableFontFace: true,
  useSystemFonts: true,
  verbosity: 0,
} as const;
