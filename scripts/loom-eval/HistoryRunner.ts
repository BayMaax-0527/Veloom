import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  check,
  date,
  hash,
  key,
  type Grant,
  type Request,
  type Services,
  type StoredOriginal,
} from "../../packages/context-loom/src/core/Contracts.js";
import { databasePath } from "../../packages/context-loom/src/core/Database.js";
import { Documents } from "../../packages/context-loom/src/core/Documents.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../../packages/context-loom/src/core/Pipeline.js";
import type { CoreDocument, CoreProgress } from "../../packages/shared/src/LoomCoreTypes.js";
import { groups, HistoryClock, type Archive } from "./HistoryInput.js";
import { selectModel, type ModelSource } from "./HistoryModels.js";
import { observeNotice, type NotificationMode } from "./HistoryNotices.js";
import { HistoryStore, type Attempt, type Receipt, type SealedDay, type StopReason } from "./HistoryStore.js";

export interface ReplayOptions {
  resume?: string;
  stopAfter?: number;
  signal?: AbortSignal;
  /** Simulate the user's switch in this isolated database. Neither setting installs a delivery service. */
  notifications?: NotificationMode;
  /** Optional pure desktop notification projection. No notification, dispatch or business-write service. */
  brief?: (
    journal: Journal,
    documents: CoreDocument[],
    at: string
  ) => {
    notify: boolean;
    items: { id: string; matter: string; revision: number }[];
  };
}

const count = (n?: number) => (n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined);

/** The legacy pipeline verifies a single grant.model. Never disguise a mixed response as that model. */
function start(
  journal: Journal,
  time: ReturnType<HistoryClock["advance"]>,
  source: ModelSource,
  clock: HistoryClock
) {
  const { plan } = clock;
  const main = selectModel(plan, source.group, "S2");
  const initial = selectModel(plan, source.group, "S1");
  const readers = Object.fromEntries(
    time.bindings
      .filter((b) => !b.localOnly)
      .map((b) => [b.source, { provider: initial.provider, model: initial.model }])
  );
  return journal.start(main.model, journal.db.auth.revision, time.until, {
    provider: main.provider,
    readers,
    trigger: "manual",
  });
}

function projections(
  clock: HistoryClock,
  journal: Journal,
  grant: Grant | undefined,
  documents: CoreDocument[]
) {
  const index = new Map<string, StoredOriginal>();
  if (grant) {
    for (const row of journal.db.items<StoredOriginal>(
      "SELECT data FROM originals WHERE active=1 AND seen=?",
      grant.generation
    )) {
      clock.verify(row);
      check(date(row.collected) <= journal.now(), "索引越过当前时钟");
      index.set(row.id, row);
    }
  }
  const active: string[] = [];
  for (const doc of documents) {
    check(date(doc.createdAt) <= journal.now(), "判断越过当前时钟");
    if (doc.status !== "current") continue;
    for (const evidence of doc.evidence) {
      const row = index.get(evidence.origin);
      check(
        row &&
          row.source === evidence.source &&
          row.version === evidence.version &&
          row.when === evidence.when &&
          row.text.slice(evidence.start, evidence.end) === evidence.quote,
        "依据越过当日可见范围"
      );
    }
    for (const proposal of doc.proposals) {
      if (proposal.state !== "changed") active.push(key(doc.id, proposal.id));
    }
  }
  check(active.length === new Set(active).size, "同一建议重复展示");
  return { active: active.sort(), origins: [...index.keys()].sort() };
}

export async function replayGroup(
  archive: Archive,
  source: ModelSource,
  options: ReplayOptions = {}
): Promise<Receipt> {
  const clock = new HistoryClock(archive);
  const { plan } = clock;
  const { group } = source;
  check(
    groups.includes(group) && (source.kind !== "fixture" || plan.material === "synthetic"),
    "模型与回放材料不匹配"
  );
  source.assertPlan(plan, group);
  const end = options.stopAfter ?? plan.days.length;
  check(Number.isInteger(end) && end > 0 && end <= plan.days.length, "停止日期不在回放范围");
  const notifications = options.notifications ?? "enabled";
  check(notifications === "enabled" || notifications === "disabled", "未知通知回放设置");
  const store = new HistoryStore(plan, source, notifications, options.resume);
  const { db, state } = store;
  let reason: StopReason = "integrity";
  let at = 0;
  try {
    // Reconstruct only previously sealed deltas, independently for this group. Do not call a model or rewrite a prior day.
    for (let i = 0; i < state.done; i++) clock.advance();
    at = date(plan.days[state.done].until);
    const journal = new Journal(db, () => at);
    const docs = new Documents(journal);
    const engine = hash("history", group, plan.models, source.kind);
    while (state.done < end) {
      if (options.signal?.aborted) break;
      reason = "integrity";
      const startMs = performance.now();
      const slice = clock.advance();
      const { day, until, bindings, selection } = slice;
      at = date(until);
      const pending = store.pending(day);
      const budget = plan.budget;
      const remaining = Math.ceil(budget.dayMs - pending.elapsedMs);
      reason = "budget";
      check(remaining > 0, "当日回放已超时");
      const watchdog = AbortSignal.timeout(remaining);
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, watchdog, ...(options.signal ? [options.signal] : [])]);
      reason = "scope";
      journal.configure(
        {
          revision: db.auth.revision,
          bindings,
          engine,
          automaticEngine: engine,
          selection: {
            ...selection,
            automation: {
              cadence: "manual",
              events: false,
              independent: false,
              notifications: notifications === "enabled",
            },
          },
        },
        db.auth.revision
      );
      const grant = bindings.length ? start(journal, slice, source, clock) : undefined;
      if (grant && group === "mixed" && !grant.readers) {
        journal.cancel();
        state.outcome = "unsupported";
        state.reason = "mixed-unavailable";
        store.flush();
        return store.receipt();
      }
      let fresh = 0,
        unchanged = 0;
      let fatal: StopReason | undefined;
      const abort = (code: StopReason): never => {
        fatal ??= code;
        stop.abort();
        throw new Error("历史回放授权已停止");
      };
      const prior = pending.calls.length;
      const matched = new Set<Attempt>();
      const services: Services = {
        async *read(binding, context) {
          try {
            for await (const page of slice.read(binding, context)) {
              fresh += page.items.length;
              unchanged += page.unchanged?.length ?? 0;
              yield page;
            }
          } catch {
            options.signal?.throwIfAborted();
            abort("scope");
          }
        },
        async check(task) {
          task.throwIfAborted();
          signal.throwIfAborted();
        },
        async infer(req, task) {
          task.throwIfAborted();
          const request = req as Request & { source?: string };
          const route = selectModel(plan, group, request.stage);
          if (
            request.hash !== hash(request.stage, request.system, request.input) ||
            !grant ||
            grant.asOf !== until ||
            source.group !== group ||
            source.identity !== state.modelSource
          )
            abort("integrity");
          if (request.stage === "S1" && grant?.readers) {
            const reader = request.source && grant.readers[request.source];
            if (
              !reader ||
              reader.model !== route.model ||
              reader.provider !== route.provider ||
              !bindings.some((b) => b.source === request.source)
            )
              abort("scope");
          }
          const chars = request.system.length + request.input.length;
          if (
            state.used >= budget.calls ||
            state.chars + chars > budget.inputChars ||
            performance.now() - startMs >= remaining
          )
            abort("budget");
          state.used++;
          state.chars += chars;
          const ordinal = pending.calls.length;
          const call: Attempt = {
            stage: request.stage,
            chars,
            inputHash: hash(request.system, request.input),
            requestHash: request.hash,
            routeHash: hash(route),
            source: request.source && key(request.source),
            elapsedMs: 0,
            retry: 0,
          };
          // Reserve resources before dispatch. A crash with an unknown response cannot be silently retried.
          pending.calls.push(call);
          store.flush();
          const sent = performance.now();
          try {
            const result = await source.infer(
              day,
              ordinal,
              Object.freeze({ ...route }),
              Object.freeze({ ...request }),
              task
            );
            call.reportedHash = hash(result.reported);
            call.tokens = count(result.tokens);
            call.inputTokens = count(result.inputTokens);
            call.outputTokens = count(result.outputTokens);
            call.rejected = !!result.rejected;
            call.verified = result.reported === route.model;
            if (!call.verified) abort("model");
            task.throwIfAborted();
            return result;
          } catch {
            // A late but attributable reply consumes budget, never supplies facts. Only an unknown
            // outcome or identity blocks a later retry. A clean user stop can resume this same day.
            if (call.verified && options.signal?.aborted) {
              call.interrupted = true;
              options.signal.throwIfAborted();
            }
            return abort("model");
          } finally {
            call.elapsedMs = Math.round(performance.now() - sent);
            store.flush();
          }
        },
        progress(run) {
          // Dispatch order and completion order can differ for independent reader batches.
          for (const report of run.calls.slice(matched.size)) {
            const call = pending.calls
              .slice(prior)
              .find(
                (c) =>
                  c.verified &&
                  !matched.has(c) &&
                  c.stage === report.stage &&
                  c.inputHash === report.inputHash &&
                  c.reportedHash === hash(report.reported)
              );
            if (
              !call ||
              report.model !== selectModel(plan, group, call.stage).model ||
              !Number.isSafeInteger(report.attempt) ||
              report.attempt < 1
            )
              return abort("integrity");
            matched.add(call);
            call.retry = report.attempt - 1;
            if (report.error) call.errorHash = hash(report.error);
          }
        },
      };
      reason = "runtime";
      let result: CoreProgress | undefined;
      if (grant) result = await new Pipeline(journal, grant, services, signal).execute();
      pending.elapsedMs += Math.round(performance.now() - startMs);
      store.flush();
      if (fatal || watchdog.aborted || pending.elapsedMs > budget.dayMs) {
        reason = fatal ?? "budget";
        throw new Error("回放已中止");
      }
      if (options.signal?.aborted) {
        journal.cancel();
        break;
      }
      if (
        result &&
        (result.status === "failed" || result.status === "interrupted" || result.status === "cancelled")
      ) {
        throw new Error("流水线中断");
      }
      reason = "integrity";
      if (result) services.progress(result);
      check(
        matched.size === pending.calls.length - prior && matched.size === (result?.calls.length ?? 0),
        "调用记录与内核实测不一致"
      );
      source.finishDay?.(day, pending.calls.length);
      const views = docs.list();
      const { active, origins } = projections(clock, journal, grant, views);
      const brief = options.brief?.(journal, structuredClone(views), until);
      const coverage = grant ? journal.coverage() : [];
      if (result?.status === "completed") {
        check(
          !slice.gaps &&
            coverage.length === bindings.length &&
            fresh + unchanged === slice.count &&
            coverage.every((c) => c.status === "complete" && c.processed === c.blocks && c.until === until),
          "覆盖缺口被错误标为完成"
        );
      }
      const sealed: Omit<SealedDay, "notice"> = {
        day,
        until,
        status: result?.status ?? "suspended",
        sliceHash: plan.days[day - 1].digest,
        visibleHash: slice.visibleHash,
        changes: slice.changes,
        visible: slice.count,
        newlyRead: fresh,
        reused: unchanged,
        inputGaps: slice.gaps,
        issues: result?.issues.map((message) => hash(message)) ?? [],
        coverage: coverage.map((c) => ({
          id: key(c.source),
          status: c.status,
          received: c.received,
          blocks: c.blocks,
          processed: c.processed,
        })),
        calls: pending.calls,
        elapsedMs: pending.elapsedMs,
        bytes: statSync(databasePath(store.root)).size,
        docs: views.map((doc) => hash(doc)),
        active,
        origins,
        brief: brief
          ? { notify: brief.notify, items: brief.items.map((i) => key(i.id, i.matter, i.revision)) }
          : null,
      };
      store.save(sealed, views, day === plan.days.length, () => observeNotice(journal, views));
    }
    return store.receipt();
  } catch {
    state.reason = reason;
    state.outcome = "blocked";
    store.flush();
    return store.receipt();
  } finally {
    db.close();
  }
}
