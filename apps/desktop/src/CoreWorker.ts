import { parentPort, workerData } from "node:worker_threads";
import { CoreDatabase } from "../../../packages/context-loom/src/core/Database.js";
import { resetClearWatermark, sourceImpact } from "../../../packages/context-loom/src/core/Forget.js";
import {
  controlPulse,
  pulseCursor,
  pulsePriorities,
  settlePulse,
} from "../../../packages/context-loom/src/core/Pulse.js";
import {
  arrangeBrief,
  briefProjection,
  claimNotice,
  noticeFailed,
} from "../../../packages/context-loom/src/core/Brief.js";
import { deliveryGuards } from "@veloom/context-loom/core/DeliveryGuards";
import { DeliveryJournal } from "../../../packages/context-loom/src/core/Delivery.js";
import { projectActivePreviews } from "../../../packages/context-loom/src/core/DeliveryProjection.js";
import { projectLookbacks, type LookbackReply } from "../../../packages/context-loom/src/core/Lookback.js";
import { memoryView, changeMemory } from "../../../packages/context-loom/src/core/Memory.js";
import { Journal } from "../../../packages/context-loom/src/core/Journal.js";
import { editDocument } from "../../../packages/context-loom/src/core/LibraryEdits.js";
import {
  offerAfterEdit,
  recheckMatter,
  recheckOffer,
} from "../../../packages/context-loom/src/core/MatterRecheck.js";
import { Documents } from "../../../packages/context-loom/src/core/Documents.js";
import { Pipeline } from "../../../packages/context-loom/src/core/Pipeline.js";
import { historyEntries } from "../../../packages/context-loom/src/core/LibraryArchive.js";
import { makeSnapshot, restoreSnapshot } from "../../../packages/context-loom/src/core/Snapshot.js";
import { changeTask, listTasks } from "../../../packages/context-loom/src/core/Tasks.js";
import {
  check,
  editSchema,
  emptySelection,
  hash,
  iso,
  readableError,
  requireItem,
  type ModelResponse,
  type ReadPage,
  type Services,
} from "../../../packages/context-loom/src/core/Contracts.js";
import type { HostQuery, Job, Response, ReviewTarget, ToHost, ToWorker } from "./CoreWire.js";
import { planJournal } from "./CorePlanJournal.js";
import { exportOrigins, recordExportOrigin } from "./CoreExportOrigins.js";

const port = requireItem(parentPort);
const send = (msg: ToHost) => port.postMessage(msg);
const db = new CoreDatabase(workerData.root);
const journal = new Journal(db);
const docs = new Documents(journal);
const delivery = new DeliveryJournal(journal);
const pending = new Map<number, (result: Response) => void>();
let counter = 0;
let active: { controller: AbortController; finished: Promise<unknown> } | null = null;
let stopping = false;
// A host can return a deferred check only for a write this worker actually saw
// during this read. Never authorize an arbitrary pending head by run ID alone.
const deferredWrites = new Map<string, string>();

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
      pending.set(id, (reply) => {
        pending.delete(id);
        signal.removeEventListener("abort", stop);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as T);
      });
      send({ type: "request", token, id, query });
    });
  }
  return {
    lookback: (binding, target, until, signal) =>
      request<LookbackReply>({ kind: "lookback", binding, target, until }, signal),
    check: (signal) => request<void>({ kind: "check" }, signal),
    infer: (input, signal) => request<ModelResponse>({ kind: "infer", request: input }, signal),
    async *read(binding, { until, signal, cursor, known, priority }) {
      try {
        while (true) {
          const page = await request<ReadPage | null>(
            {
              kind: "pull",
              binding,
              until,
              cursor,
              known: cursor ? undefined : known,
              priority: cursor ? undefined : priority,
            },
            signal
          );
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
    progress(progress) {
      send({ type: "changed", token, progress });
    },
  };
}

function projectDocuments(stale: string[] = [], documents = docs.list()) {
  if (!stale.length) return documents;
  const invalid = new Set(stale);
  return documents.map((doc) => ({
    ...doc,
    proposals: doc.proposals.map((p) =>
      p.kind === "patch" && p.state === "preview" && invalid.has(p.id)
        ? { ...p, state: "changed" as const, body: "" }
        : p
    ),
  }));
}

function cancel(explicit: boolean) {
  deferredWrites.clear();
  journal.cancel(explicit);
  active?.controller.abort();
}

// Only the just-committed edit may supply these IDs. Never scan all pending
// judgments or use a changed article title to infer dependencies.
function reviewsAfterWrite(ids: Set<string>) {
  const targets: ReviewTarget[] = [];
  for (const id of ids) {
    try {
      const doc = docs.get(id);
      if (!doc || doc.pendingStage || docs.current(id)?.state !== "pending") continue;
      const offer = recheckOffer(journal, doc);
      if (offer) targets.push(offer);
      else {
        const read = journal.lastRead();
        if (active && read?.status === "running" && read.scopeRevision === db.auth.revision) {
          const target = {
            id,
            revision: doc.revision,
            scope: read.scopeRevision,
            readAt: read.startedAt,
            afterRun: read.runId,
          };
          deferredWrites.set(id, hash(target));
          targets.push(target);
        }
      }
      // Bound model work from one large edit. Other affected heads remain pending for a normal update.
      if (targets.length >= 6) break;
    } catch {
      /* The edit is committed. A missing proof must never turn it into a failed write. */
    }
  }
  return targets;
}

function resolveReview({ afterRun, ...item }: ReviewTarget) {
  const doc = docs.get(item.id);
  if (
    active ||
    !doc ||
    doc.revision !== item.revision ||
    docs.current(item.id)?.state !== "pending" ||
    db.auth.revision !== item.scope
  )
    return;
  if (!afterRun) {
    const offered = recheckOffer(journal, doc);
    return offered && hash(offered) === hash(item) ? offered : undefined;
  }
  const read = journal.lastRead();
  if (
    deferredWrites.get(item.id) !== hash({ ...item, afterRun }) ||
    read?.runId !== afterRun ||
    read.startedAt !== item.readAt ||
    !["completed", "partial"].includes(read.status)
  )
    return;
  // During S0–S4 the page receipts are not yet final. Only mint an offer
  // for that same write if every dependency verifies now. A failed check
  // rolls back the provisional offer without touching the owner's edit.
  return db.tx(() => {
    offerAfterEdit(journal, doc, item.readAt);
    recheckMatter(journal, item, iso(journal.now()));
    return item;
  });
}

async function run(job: Job) {
  check(!stopping, "脉络已关闭");
  switch (job.operation) {
    case "pulse": {
      check(job.args[0].op !== "stop" || !active, "请先取消当前任务");
      return controlPulse(journal, job.args[0]);
    }
    case "impact":
      return sourceImpact(db, ...job.args);
    case "forget": {
      check(!active, "请先停止更新");
      const [next, impact] = job.args;
      journal.configure(next, impact.revision, impact);
      deferredWrites.clear();
      return;
    }
    case "resetClear": {
      check(!active, "请先停止更新");
      resetClearWatermark(db, ...job.args);
      return;
    }
    case "clearWatermarks":
      return Object.fromEntries(
        db.sql
          .prepare(
            "SELECT id,value FROM meta WHERE id GLOB 'clear:v1:*' OR id GLOB 'taskClearedAt:*' OR id='captureClearedAt' OR id GLOB 'forget:*'"
          )
          .all()
          .flatMap(({ id, value }) => {
            const v = JSON.parse(String(value));
            const events: Array<[string, number]> = Array.isArray(v?.events)
              ? v.events.map(([stamp, , , until]: [string, unknown, unknown, number]) => [
                  "event:" + String(id).slice("clear:v1:".length) + ":" + stamp,
                  until,
                ])
              : [];
            const at = typeof v === "number" ? v : v?.at;
            if (Number.isFinite(at)) events.push([String(id), at]);
            return events;
          })
      );
    case "guardKeys":
      return deliveryGuards(db, true);
    case "handover":
      delivery.handle({ op: "invalidate" });
      return db.items("SELECT data FROM personal WHERE json_extract(data,'$.status')!='deleted'");
    case "priorities":
      return { cursor: pulseCursor(db), priority: pulsePriorities(db, journal.now()) };
    case "settled": {
      const [result, cursor] = job.args;
      if (result.scopeRevision === db.auth.revision)
        db.tx(() =>
          settlePulse(
            db,
            { trigger: result.trigger, pulseCursor: cursor },
            result,
            journal.now(),
            new Set(result.sources?.filter((x) => x.status === "complete").map((x) => x.source))
          )
        );
      return;
    }
    case "auth":
      return db.auth;
    case "planJournal":
      return planJournal(db, ...job.args);
    case "exportOrigins":
      return exportOrigins(db);
    case "recordExportOrigin":
      return recordExportOrigin(db, ...job.args);
    case "authorize": {
      const prior = db.auth.revision;
      const next = journal.configure(...job.args);
      if (prior !== next.revision) {
        deferredWrites.clear();
        active?.controller.abort();
      }
      return next;
    }
    case "arrange":
      return arrangeBrief(journal, projectDocuments(job.args[1]), job.args[0]);
    case "claimNotice":
      return claimNotice(journal, projectDocuments(job.args[1]), job.args[0], job.args[2]);
    case "noticeFailed":
      return noticeFailed(journal, job.args[0]);
    case "view": {
      const recorded = docs.list();
      projectLookbacks(journal, recorded);
      // The brief already withholds attempted actions. Keep its original input for
      // arrange/claimNotice parity so a delivery alone cannot create a new change.
      const { brief, withheld } = briefProjection(
        journal,
        projectDocuments(job.args[0], recorded),
        new Date(journal.now()).toISOString()
      );
      const documents = projectDocuments(job.args[0], projectActivePreviews(db, recorded));
      for (const doc of documents) {
        const memory = memoryView(journal, doc);
        if (memory.length) doc.memory = memory;
      }
      const actions = listTasks(journal, documents, withheld).filter(
        (a) => a.origin === "user" || !withheld.has(a.actionId)
      );
      return {
        progress: journal.visibleProgress(),
        documents: [...documents, ...historyEntries(db)],
        ...docs.catalog(documents),
        coverage: journal.coverage(),
        actions,
        brief,
      };
    }
    case "history":
      return docs.history(...job.args);
    case "edit": {
      const input = editSchema.parse(job.args[0]);
      if (!input.id.startsWith("doc:")) return docs.change("edit", input);
      const affected = new Set<string>();
      const saved = editDocument(journal, input, affected);
      const reviewTargets = reviewsAfterWrite(affected);
      return reviewTargets.length ? { ...saved, reviewTargets } : saved;
    }
    case "decide":
      return docs.change("decide", job.args[0]);
    case "editPreview":
      return docs.change("preview", job.args[0]);
    case "remember": {
      const affected = new Set<string>();
      return changeMemory(journal, job.args[0], affected) ?? reviewsAfterWrite(affected)[0];
    }
    case "resolveReview":
      return resolveReview(job.args[0]);
    case "delivery":
      return delivery.handle(job.args[0]);
    case "inspect":
      return docs.inspect(...job.args);
    case "update":
      return changeTask(journal, job.args[0]);
    case "backup":
      return makeSnapshot(db, new Date(journal.now()).toISOString());
    case "restore": {
      check(!active, "请先停止更新");
      const restored = restoreSnapshot(db, job.args[0], "explicit");
      if (job.args[0].data.lite || job.args[1]) {
        const { revision } = db.auth;
        journal.configure(
          {
            selection: { ...emptySelection, ...job.args[0].data.profile },
            bindings: [],
            engine: "",
            revision,
          },
          revision
        );
      }
      deferredWrites.clear();
      return restored;
    }
    case "begin": {
      check(!active, "已有脉络任务正在运行");
      const [token, model, revision, options] = job.args;
      const grant = journal.start(model, revision, undefined, options);
      if (!grant.recheck) deferredWrites.clear();
      const controller = new AbortController();
      const finished = new Pipeline(journal, grant, bridge(token), controller.signal).execute();
      active = { controller, finished };
      try {
        const result = await finished;
        // A local check leaves the previous S0 progress intact. Tell the UI that this transient run ended.
        if (grant.recheck) send({ type: "changed", token, progress: result });
        return result;
      } finally {
        active = null;
      }
    }
    case "interruptRun":
    case "cancel": {
      // A temporary hold invalidates this run, but never acknowledges its pending events.
      cancel(job.operation === "cancel");
      await active?.finished;
      return;
    }
    case "stop": {
      stopping = true;
      try {
        cancel(false);
        await active?.finished;
      } finally {
        db.close();
      }
      return;
    }
  }
  throw new Error("未知脉络命令");
}

port.on("message", (msg: ToWorker) => {
  if (msg.type === "answer") return pending.get(msg.id)?.(msg);
  void run(msg)
    .then(
      (result) => send({ type: "answer", id: msg.id, result }),
      (error) => send({ type: "answer", id: msg.id, error: readableError(error) || "脉络操作失败" })
    )
    .finally(() => {
      if (msg.operation === "stop") port.close();
    });
});
