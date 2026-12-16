import { Worker } from "node:worker_threads";
import { check, readableError } from "../../../packages/context-loom/src/core/Contracts.js";
import type { HostJob, HostResult, Response, ToHost, WireApi } from "./CoreWire.js";

const DEFAULT_RPC_TIMEOUT_MS = 90_000;
const BEGIN_MAX_IDLE_MS = 180_000;
const BEGIN_MAX_WALL_MS = 16 * 60_000;

/** The main process never opens the database, including during backup/restore. */
export class CoreWorkerClient {
  private readonly worker: Worker;
  private pending = new Map<number, (reply: Response) => void>();
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private activeBeginWatchdog?: { id: number; refresh: () => void };
  private calls = new Map<number, AbortController>();
  private sequence = 0;
  private fault = "";
  private stopping?: Promise<void>;
  constructor(
    root: string,
    readonly onService: (job: HostJob, signal: AbortSignal) => Promise<HostResult>,
    readonly onProgress: (event: Extract<ToHost, { type: "changed" }>) => void,
    readonly onFault: (message: string) => void,
    bundle = new URL("./CoreWorker.cjs", import.meta.url)
  ) {
    // The storage pipeline needs only its database root. Don't copy provider secrets or preloads from the host.
    this.worker = new Worker(bundle, { workerData: { root }, env: {}, execArgv: [], name: "VeloomLoom" });
    this.worker.on("message", (msg: ToHost) => {
      this.activeBeginWatchdog?.refresh();
      if (msg.type === "request") void this.respond(msg);
      else if (msg.type === "interrupt") {
        this.calls.get(msg.id)?.abort();
        this.calls.delete(msg.id);
      } else if (msg.type === "changed") this.onProgress(msg);
      else this.pending.get(msg.id)?.(msg);
    });
    this.worker.on("error", (error) => this.fail(readableError(error)));
    this.worker.on("exit", () => this.fail("脉络存储服务已关闭"));
  }
  private async respond(job: HostJob) {
    const controller = new AbortController();
    this.calls.set(job.id, controller);
    const reply: Response = { type: "answer", id: job.id };
    try {
      reply.result = await this.onService(job, controller.signal);
    } catch (e) {
      reply.error = readableError(e) || "读取或模型调用失败";
    } finally {
      this.calls.delete(job.id);
      this.activeBeginWatchdog?.refresh();
    }
    if (this.fault || controller.signal.aborted) return;
    try {
      this.worker.postMessage(reply);
    } catch {
      try {
        this.worker.postMessage({ type: "answer", id: job.id, error: "服务响应无法传递，已保留断点" });
      } catch {
        /* Worker already exited or closed port */
      }
    }
  }

  private clearRpcTimer(id: number) {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    if (this.activeBeginWatchdog?.id === id) {
      this.activeBeginWatchdog = undefined;
    }
  }

  private fail(reason: string, terminateHungWorker = false) {
    if (this.fault) return;
    this.fault = reason;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.activeBeginWatchdog = undefined;
    for (const handler of this.calls.values()) handler.abort();
    this.calls.clear();
    for (const [id, handler] of this.pending) handler({ type: "answer", id, error: reason });
    if (terminateHungWorker) {
      void this.worker.terminate().catch(() => {});
    }
    if (!this.stopping) this.onFault(reason);
  }

  call<K extends keyof WireApi>(
    operation: K,
    ...args: Parameters<WireApi[K]>
  ): Promise<Awaited<ReturnType<WireApi[K]>>> {
    return new Promise((resolve, reject) => {
      check(!this.fault && !this.stopping, this.fault || "脉络已关闭");
      const id = ++this.sequence;
      const startedAt = Date.now();
      const armWatchdog = () => {
        const prev = this.timers.get(id);
        if (prev) clearTimeout(prev);
        const remainingWall =
          operation === "begin"
            ? Math.max(1000, BEGIN_MAX_WALL_MS - (Date.now() - startedAt))
            : DEFAULT_RPC_TIMEOUT_MS;
        const waitMs =
          operation === "begin" ? Math.min(BEGIN_MAX_IDLE_MS, remainingWall) : DEFAULT_RPC_TIMEOUT_MS;
        const timer = setTimeout(() => {
          if (operation === "begin" && this.calls.size > 0 && Date.now() - startedAt < BEGIN_MAX_WALL_MS) {
            armWatchdog();
            return;
          }
          this.fail("脉络存储服务响应超时，正在自动恢复", true);
        }, waitMs);
        timer.unref?.();
        this.timers.set(id, timer);
      };
      if (operation !== "stop") {
        armWatchdog();
        if (operation === "begin") {
          this.activeBeginWatchdog = { id, refresh: armWatchdog };
        }
      }
      this.pending.set(id, (reply) => {
        this.clearRpcTimer(id);
        this.pending.delete(id);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as Awaited<ReturnType<WireApi[K]>>);
      });
      try {
        this.worker.postMessage({ type: "job", id, operation, args });
      } catch (error) {
        this.clearRpcTimer(id);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async close() {
    if (this.stopping) return this.stopping;
    if (this.fault) return;
    for (const handler of this.calls.values()) handler.abort();
    this.calls.clear();
    const done = this.call("stop").catch(() => {});
    const timeout = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 5000);
      t.unref?.();
    });
    this.stopping = Promise.race([done, timeout]).finally(async () => {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      this.activeBeginWatchdog = undefined;
      await this.worker.terminate().catch(() => {});
    });
    return this.stopping;
  }
}
