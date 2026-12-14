import { Worker } from "node:worker_threads";
import { check, readableError } from "../../../packages/context-loom/src/core/Contracts.js";
import type { HostJob, HostResult, Response, ToHost, WireApi } from "./CoreWire.js";

/** The main process never opens the database, including during backup/restore. */
export class CoreWorkerClient {
  private readonly worker: Worker;
  private pending = new Map<number, (reply: Response) => void>();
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

  private fail(reason: string) {
    if (this.fault) return;
    this.fault = reason;
    for (const handler of this.calls.values()) handler.abort();
    this.calls.clear();
    for (const [id, handler] of this.pending) handler({ type: "answer", id, error: reason });
    if (!this.stopping) this.onFault(reason);
  }

  call<K extends keyof WireApi>(
    operation: K,
    ...args: Parameters<WireApi[K]>
  ): Promise<Awaited<ReturnType<WireApi[K]>>> {
    return new Promise((resolve, reject) => {
      check(!this.fault && !this.stopping, this.fault || "脉络已关闭");
      const id = ++this.sequence;
      this.pending.set(id, (reply) => {
        this.pending.delete(id);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as Awaited<ReturnType<WireApi[K]>>);
      });
      try {
        this.worker.postMessage({ type: "job", id, operation, args });
      } catch (error) {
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
      await this.worker.terminate().catch(() => {});
    });
    return this.stopping;
  }
}
