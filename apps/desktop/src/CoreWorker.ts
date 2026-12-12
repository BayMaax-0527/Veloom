import { parentPort, workerData } from "node:worker_threads";
import { CoreDatabase } from "../../../packages/context-loom/src/core/Database.js";
import { Journal } from "../../../packages/context-loom/src/core/Journal.js";
import { Documents } from "../../../packages/context-loom/src/core/Documents.js";
import { Pipeline } from "../../../packages/context-loom/src/core/Pipeline.js";
import { makeSnapshot, restoreSnapshot } from "../../../packages/context-loom/src/core/Snapshot.js";
import { changeTask, listTasks } from "../../../packages/context-loom/src/core/Tasks.js";
import { check, readableError, requireItem, type ModelResponse, type ReadPage, type Services } from "../../../packages/context-loom/src/core/Contracts.js";
import type { HostQuery, Job, Response, ToHost, ToWorker } from "./CoreWire.js";

const port = requireItem(parentPort);
const send = (msg: ToHost) => port.postMessage(msg);
const db = new CoreDatabase(workerData.root);
const journal = new Journal(db);
const docs = new Documents(journal);
const pending = new Map<number, (result: Response) => void>();
let counter = 0;
let active: { controller: AbortController; finished: Promise<unknown> } | null = null;
let stopping = false;

function bridge(token: string): Services {
  async function request<T>(query: HostQuery, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const id = ++counter;
    return new Promise((resolve, reject) => {
      const stop = () => {
        pending.delete(id);
        send({ type: "interrupt", id, token });
        reject(signal.reason);
      };
      signal.addEventListener("abort", stop, { once: true });
      pending.set(id, reply => {
        pending.delete(id);
        signal.removeEventListener("abort", stop);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as T);
      });
      send({ type: "request", token, id, query });
    });
  }
  return {
    check: signal => request<void>({ kind: "check" }, signal),
    infer: (input, signal) => request<ModelResponse>({ kind: "infer", request: input }, signal),
    async *read(binding, { until, signal, cursor, known }) {
      try {
        while (true) {
          const page = await request<ReadPage | null>({ kind: "pull", binding, until, cursor, known: cursor ? undefined : known }, signal);
          if (!page) return;
          yield page;
          cursor = page.next;
          if (!cursor) return;
        }
      } finally {
        const release = { kind: "release", source: binding.source } as const;
        // If the timer fired between pulls there may be no live RPC to interrupt. Drop the reader explicitly.
        if (signal.aborted) send({ type: "request", token, id: ++counter, query: release });
        else await request<void>(release, signal);
      }
    },
    progress(progress) { send({ type: "changed", token, progress }); },
  };
}

function cancel() {
  journal.cancel();
  active?.controller.abort();
}

async function run(job: Job) {
  check(!stopping, "脉络已关闭");
  switch (job.operation) {
    case "auth": return db.auth;
    case "authorize": {
      const prior = db.auth.revision;
      const next = journal.configure(...job.args);
      if (prior !== next.revision) active?.controller.abort();
      return next;
    }
    case "view": {
      const documents = docs.list();
      return { progress: journal.visibleProgress(), documents, coverage: journal.coverage(), actions: listTasks(journal, documents) };
    }
    case "history": return docs.history(...job.args);
    case "edit": return docs.change("edit", job.args[0]);
    case "decide": return docs.change("decide", job.args[0]);
    case "editPreview": return docs.change("preview", job.args[0]);
    case "inspect": return docs.inspect(...job.args);
    case "update": return changeTask(journal, job.args[0]);
    case "backup": return makeSnapshot(db);
    case "restore": {
      check(!active, "请先停止更新");
      return restoreSnapshot(db, job.args[0]);
    }
    case "begin": {
      check(!active, "已有脉络任务正在运行");
      const [token, model, revision] = job.args;
      const grant = journal.start(model, revision);
      const controller = new AbortController();
      const finished = new Pipeline(journal, grant, bridge(token), controller.signal).execute();
      active = { controller, finished };
      try { return await finished; }
      finally { active = null; }
    }
    case "cancel": {
      cancel();
      await active?.finished;
      return;
    }
    case "stop": {
      stopping = true;
      cancel();
      try { await active?.finished; }
      finally { db.close(); }
      return;
    }
  }
  throw new Error("未知脉络命令");
}

port.on("message", (msg: ToWorker) => {
  if (msg.type === "answer") return pending.get(msg.id)?.(msg);
  void run(msg).then(
    result => send({ type: "answer", id: msg.id, result }),
    error => send({ type: "answer", id: msg.id, error: readableError(error) || "脉络操作失败" }),
  ).finally(() => { if (msg.operation === "stop") port.close(); });
});
