import { captureBounds, checkCapturePage, settleCaptures } from "./CaptureBacklog.js";
import { maintainLibrary } from "./LibraryRetention.js";
import { releaseLibrary, withholdLibrary } from "./LibraryBackup.js";
import { mirrorSources, primaryEngine, readerEngine, verifiedModels } from "./ModelScope.js";
import { pruneLookbacks, saveLookbacks, type LookbackRecord } from "./Lookback.js";
import { recheckSchema } from "./MatterRecheck.js";
import { randomUUID } from "node:crypto";
import type {
  CoreActiveCall,
  CoreCall,
  CoreProgress,
  CoreStage,
  SourceCoverage,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  type Authorization,
  type Binding,
  check,
  date,
  type Grant,
  hash,
  iso,
  key,
  originalKey,
  type ReadIndex,
  type ReadPage,
  type RunOptions,
  readableError,
  selectionSchema,
  type StoredOriginal,
  unique,
} from "./Contracts.js";
import {
  clearedInput,
  clearWatermarkAt,
  forgetInTransaction,
  trimWatermarks,
  type ClearImpact,
} from "./Forget.js";
import { discardPulse, pulseCursor, pulsePriorities, resetPulse, settlePulse } from "./Pulse.js";
import { maintainMemory, pruneMemory } from "./Memory.js";
import { readPlan, selectedForRun } from "./ReadPlan.js";
import { ageWindow, recordRetirements, windowStart, type StoredCoverage } from "./WindowAging.js";
import type { CoreDatabase } from "./Database.js";
import { confirmedSources, dependsOnRenewal, releaseHistory, withholdHistory } from "./RevisionAccess.js";

const SIZE = 2800;
export const blockSize = SIZE;
export { dayMs, windowStart } from "./WindowAging.js";
const leaseDuration = 30 * 60000;
const bySource = (a: Binding, b: Binding) => a.source.localeCompare(b.source);

function invalidate(db: CoreDatabase, origin: string, lost = false) {
  db.run("UPDATE originals SET active=0 WHERE id=?", origin);
  db.run(
    `UPDATE matters SET state=? WHERE id IN (SELECT matter FROM dependencies WHERE origin=?)
    AND state!='restricted'`,
    lost ? "restricted" : "pending",
    origin
  );
}

/** A page is signed for one binding and one time window by the host adapter, never by the model. */
export class Journal {
  private lease?: Grant;
  private leaseDeadline = 0;
  // Local model work has no S0 listing. Keep it out of the source ledger, coverage,
  // event cursors and housekeeping. The pending human revision is already durable.
  private local?: CoreProgress;
  private review?: {
    run: string;
    confirmed: ReadonlySet<string>;
    pending: Array<{ matter: string; write: () => unknown }>;
  };
  constructor(
    readonly db: CoreDatabase,
    readonly now = () => Date.now()
  ) {
    db.tx(() => {
      for (const run of db.items<CoreProgress>(
        "SELECT data FROM runs WHERE json_extract(data,'$.status')='running'"
      )) {
        run.status = "interrupted";
        run.finishedAt = iso(this.now());
        run.issues.push("上次运行中断，已接收的材料可以继续处理");
        this.save(run);
      }
    });
  }

  configure(input: Authorization, expected: number, clear?: ClearImpact) {
    const selection = selectionSchema.parse(input.selection);
    const bindings = [...input.bindings].sort(bySource);
    check(unique(bindings.map((b) => b.source)).length === bindings.length, "来源重复");
    return this.db.tx(() => {
      const old = this.db.auth;
      check(input.revision === expected && expected === old.revision, "授权范围已经变化，请重新打开设置");
      const models = verifiedModels(input);
      const next: Authorization = {
        selection,
        ...(models ? { models } : {}),
        engine: input.engine,
        revision: expected,
        bindings,
        ...(input.automaticEngine ? { automaticEngine: input.automaticEngine } : {}),
      };
      if (hash(old) === hash(next) && !clear) return old;
      const withdrawn = old.bindings.filter(
        (item) =>
          !bindings.some(
            (b) =>
              b.source === item.source &&
              b.fingerprint === item.fingerprint &&
              b.domain === item.domain &&
              b.account === item.account &&
              b.category === item.category
          )
      );
      if (clear) forgetInTransaction(this.db, withdrawn, clear, this.now());
      trimWatermarks(this.db, this.now(), withdrawn);
      withholdHistory(this.db, withdrawn);
      withholdLibrary(this.db, withdrawn);
      if (withdrawn.length || old.selection.name !== selection.name) {
        this.db.run("DELETE FROM meta WHERE id GLOB 'libraryChoices:*'");
        this.db.run("DELETE FROM duties WHERE context IN (SELECT id FROM matters WHERE state='restricted')");
      }
      this.db.run("DELETE FROM duties WHERE phase='staged'");
      this.db.run("DELETE FROM duty_queue");
      for (const item of withdrawn) {
        for (const row of this.db.sql
          .prepare("SELECT id FROM originals WHERE source=? AND active=1")
          .all(item.source))
          invalidate(this.db, String(row.id), true);
        // Also fence a history-only matter or a human paragraph carried over from a previous basis.
        this.db.run(
          "UPDATE matters SET state='restricted' WHERE id IN (" +
            "SELECT v.matter FROM revisions v JOIN matters m ON m.id=v.matter AND m.revision=v.revision, " +
            "json_each(v.data,'$.sources') s WHERE s.value=?)",
          item.source
        );
        this.db.run("DELETE FROM work WHERE stage!='ai_todo_state'");
        this.db.run("DELETE FROM coverage WHERE id=?", item.source);
        this.db.run("DELETE FROM receipts WHERE source=?", item.source);
      }
      this.db.run("DELETE FROM duties WHERE context IN (SELECT id FROM matters WHERE state='restricted')");
      const held = unique([...(old.selection.paused ?? []), ...(selection.paused ?? [])]).filter(
        (s) => !!old.selection.paused?.includes(s) !== !!selection.paused?.includes(s)
      );
      // Re-enable suggestions only after a fresh check. The last verified body and history stay available.
      if (held.length) {
        this.suspendHeads(held);
        this.db.run("DELETE FROM work WHERE stage='libraryReview'");
        this.db.run(
          "UPDATE matters SET state='pending',basis='' WHERE state='current' AND id IN (" +
            "SELECT matter FROM dependencies d JOIN originals o ON d.origin=o.id WHERE o.source IN (SELECT value FROM json_each(?)))",
          JSON.stringify(held)
        );
        for (const id of held)
          if (!selection.paused?.includes(id)) this.db.run("DELETE FROM coverage WHERE id=?", id);
      }
      if (
        old.selection.name !== selection.name ||
        old.selection.role !== selection.role ||
        old.selection.rules !== selection.rules ||
        primaryEngine(old) !== primaryEngine(next)
      ) {
        this.db.run("UPDATE matters SET state='pending' WHERE state='current'");
        this.db.run("DELETE FROM work WHERE stage!='ai_todo_state'");
      }
      const reassigned = old.bindings
        .filter((b) => !b.localOnly && readerEngine(old, b.source) !== readerEngine(next, b.source))
        .map((b) => b.source);
      if (reassigned.length) {
        const ids = JSON.stringify(reassigned);
        this.db.run(
          "UPDATE blocks SET result=NULL,attempted=0 WHERE parent IN " +
            "(SELECT id FROM originals WHERE source IN (SELECT value FROM json_each(?)))",
          ids
        );
        this.db.run(
          "UPDATE matters SET state='pending',basis='' WHERE state='current' AND id IN (" +
            "SELECT matter FROM dependencies d JOIN originals o ON o.id=d.origin WHERE o.source IN (SELECT value FROM json_each(?)))",
          ids
        );
        // Per-matter cache keys include every contributing reader. Retire the old retry positions too.
        this.db.run(
          "DELETE FROM work WHERE subject IN (SELECT id FROM matters WHERE state='pending' AND basis='')"
        );
      }
      this.cancelInside("设置已变更，旧任务停止");
      this.db.trim(this.db.meta<number>("generation"), Number.MIN_SAFE_INTEGER);
      this.db.set("auth", { ...next, revision: expected + 1 });
      pruneMemory(this.db);
      pruneLookbacks(this.db, this.now());
      resetPulse(this.db, this.now(), old);
      return this.db.auth;
    });
  }

  index(grant: Grant, source: string): ReadIndex {
    this.assert(grant, "S0");
    const binding = this.db.auth.bindings.find((b) => b.source === source);
    check(selectedForRun(grant, source) && binding, "未授权来源");
    const known: ReadIndex = this.db.sql
      .prepare(
        "SELECT id,object,version,json_extract(data,'$.stamp') stamp FROM originals WHERE active=1 AND source=? AND occurred>=?"
      )
      .all(source, date(windowStart(grant.asOf)))
      .map((row) => ({
        id: String(row.id),
        object: String(row.object),
        version: String(row.version),
        stamp: typeof row.stamp === "string" ? row.stamp : undefined,
      }));
    const bounds = captureBounds(this.db, binding);
    if (bounds) known.capture = bounds;
    return known;
  }

  lastRead() {
    return this.db.get<CoreProgress>("SELECT data FROM runs ORDER BY generation DESC LIMIT 1");
  }
  latest() {
    return this.local ? structuredClone(this.local) : this.lastRead();
  }

  // Older diagnostics can contain revoked file names or topics. Never project them onto a new scope.
  visibleProgress() {
    const last = this.latest();
    if (!last || (last.scopeRevision !== this.db.auth.revision && last.status !== "cancelled")) return;
    const projected = this.forScope(last);
    if (
      projected.status === "cancelled" &&
      projected.calls.length === 0 &&
      projected.scopeRevision === this.db.auth.revision
    ) {
      const prior = this.db.get<CoreProgress>(
        "SELECT data FROM runs WHERE id!=? ORDER BY generation DESC LIMIT 1",
        projected.runId
      );
      if (
        prior &&
        prior.scopeRevision === this.db.auth.revision &&
        (prior.status === "partial" || prior.status === "failed") &&
        prior.issues.length > 0
      ) {
        return { ...projected, previousIssues: prior.issues.slice(0, 5) };
      }
    }
    return projected;
  }

  private forScope(run: CoreProgress): CoreProgress {
    if (run.scopeRevision === this.db.auth.revision) return run;
    // A cancellation can be returned by a different channel than the overview.
    const { activeCalls: _dropped, ...rest } = run;
    return {
      ...rest,
      status: "cancelled",
      sources: [],
      issues: ["设置已变更，旧任务停止"],
      calls: [],
    };
  }

  start(model: string, revision: number, asOf = iso(this.now()), options: RunOptions = {}): Grant {
    const grant = this.db.tx(() => {
      const current = this.latest();
      check(!current || current.status !== "running", "脉络正在更新");
      check(!current || date(asOf) >= date(current.startedAt), "回放须从早到晚，逆序请使用独立空库");
      check(
        model.trim() && revision === this.db.auth.revision && this.db.auth.bindings.length,
        "请核对来源与模型设置"
      );
      const runId = randomUUID();
      if (options.recheck) {
        const item = recheckSchema.parse(options.recheck);
        check(
          options.trigger === "retry" &&
            item.scope === revision &&
            !options.focus?.length &&
            asOf === iso(date(asOf)) &&
            date(asOf) <= this.now(),
          "核对请求或授权已变化"
        );
        return {
          ...structuredClone(options),
          focus: [],
          runId,
          generation: this.db.meta<number>("generation"),
          revision,
          asOf,
          model,
          expires: this.now() + leaseDuration,
        };
      }
      const generation = this.db.meta<number>("generation") + 1;
      this.db.set("generation", generation);
      const { plan, focus, priority } = readPlan(
        this.db.auth,
        model,
        asOf,
        options,
        pulsePriorities(this.db, date(asOf))
      );
      const data: CoreProgress = {
        sources: plan,
        trigger: options.trigger ?? "manual",
        runId,
        scopeRevision: revision,
        stage: "S0",
        status: "running",
        startedAt: asOf,
        issues: [],
        calls: [],
      };
      this.db.run("INSERT INTO runs VALUES(?,?,?)", runId, generation, JSON.stringify(data));
      this.db.run("DELETE FROM runs WHERE generation<?", generation - 99);
      // Keep only recent page proofs. The original index, not an old receipt, is the restart cursor.
      this.db.run(
        "DELETE FROM receipts WHERE json_extract(data,'$.run') NOT IN (SELECT id FROM runs WHERE generation>=?)",
        generation - 9
      );
      if (!focus) this.db.run("DELETE FROM coverage");
      else
        this.db.run(
          "DELETE FROM coverage WHERE id IN (SELECT value FROM json_each(?))",
          JSON.stringify(focus)
        );
      ageWindow(this.db, generation, asOf);
      return {
        ...structuredClone(options),
        pulseCursor: pulseCursor(this.db),
        priority,
        focus,
        runId,
        generation,
        revision,
        asOf,
        model,
        expires: this.now() + leaseDuration,
      };
    });
    if (grant.recheck)
      this.local = {
        trigger: "retry",
        sources: [],
        runId: grant.runId,
        scopeRevision: revision,
        stage: "S2",
        status: "running",
        startedAt: asOf,
        issues: [],
        calls: [],
      };
    this.lease = Object.freeze(grant);
    this.leaseDeadline = grant.expires;
    this.review = undefined;
    return grant;
  }

  leaseExpires(grant: Grant): number {
    return this.lease?.runId === grant.runId ? this.leaseDeadline : grant.expires;
  }

  private renewLease(grant: Grant) {
    if (this.lease?.runId === grant.runId) {
      this.leaseDeadline = Math.max(this.leaseDeadline, this.now() + leaseDuration);
    }
  }

  assert(grant: Grant, stage?: CoreStage) {
    const run = this.latest();
    const now = this.now();
    check(
      this.lease &&
        hash(this.lease) === hash(grant) &&
        run?.runId === grant.runId &&
        run.status === "running" &&
        this.db.meta<number>("generation") === grant.generation &&
        this.db.auth.revision === grant.revision &&
        run.startedAt === grant.asOf &&
        now >= grant.expires - leaseDuration &&
        now <= this.leaseDeadline,
      "任务已取消、授权过期或运行版本失效"
    );
    check(!stage || run.stage === stage, "阶段已变更");
    return run;
  }

  private save(run: CoreProgress) {
    if (this.local?.runId === run.runId) {
      this.local = structuredClone(run);
      return run;
    }
    this.db.run("UPDATE runs SET data=? WHERE id=?", JSON.stringify(run), run.runId);
    return run;
  }

  sourceProgress(
    grant: Grant,
    source: string,
    state: "running" | "complete" | "partial" | "failed",
    pages = 0
  ) {
    return this.db.tx(() => {
      const run = this.assert(grant, "S0");
      const part = run.sources?.find((p) => p.source === source);
      check(part && selectedForRun(grant, source), "读取分片未授权");
      part.startedAt ??= iso(this.now());
      if (state !== "running") part.finishedAt = iso(this.now());
      part.status = state;
      part.pages = pages;
      return this.save(run);
    });
  }

  advance(grant: Grant, stage: CoreStage) {
    return this.db.tx(() => {
      const r = this.assert(grant);
      check(Number(stage[1]) === Number(r.stage[1]) + 1, "不能跳过阶段");
      if (stage === "S1") {
        // Any source omitted from this listing is unverified. Keep its stored history, never an active suggestion.
        this.db.run(
          "UPDATE matters SET state='pending' WHERE state='current' AND id IN (" +
            "SELECT matter FROM dependencies JOIN originals o ON o.id=origin WHERE (o.seen!=? OR o.active=0) " +
            "AND (? IS NULL OR o.source IN (SELECT value FROM json_each(?))))",
          grant.generation,
          grant.focus ? 1 : null,
          JSON.stringify(grant.focus ?? [])
        );
      }
      if (stage === "S2") {
        this.review = { run: grant.runId, confirmed: confirmedSources(this.db, grant), pending: [] };
      }
      r.stage = stage;
      return this.save(r);
    });
  }

  verifiedSources(): ReadonlySet<string> {
    if (
      !this.review ||
      !this.lease ||
      this.review.run !== this.lease.runId ||
      this.now() > this.leaseDeadline
    )
      return new Set();
    return this.review.confirmed;
  }

  // A mixed document can still carry a paused source's handwritten paragraph after the
  // current evidence changed. Keep it available locally but outside active references.
  private suspendHeads(sources: string[], matter?: string) {
    if (!sources.length) return;
    this.db.run(
      "UPDATE matters SET state='pending',basis='' WHERE state='current' AND (? IS NULL OR id=?) " +
        "AND EXISTS(SELECT 1 FROM revisions v,json_each(v.data,'$.sources') s " +
        "WHERE v.matter=matters.id AND v.revision=matters.revision AND s.value IN (SELECT value FROM json_each(?)))",
      matter ?? null,
      matter ?? null,
      JSON.stringify(sources)
    );
  }

  /** Cache only the publication closure, never an open transaction. Unrelated matters keep
   * their independent checkpoints. A cancelled or interrupted run loses these closures. */
  publish(grant: Grant, matter: string, restoring: boolean, write: () => unknown) {
    this.assert(grant, "S4");
    if (grant.recheck) check(grant.recheck.id === matter && !restoring, "核对的事项已变化，请重新更新");
    const publish = () => {
      const value = write();
      this.suspendHeads(this.db.auth.selection.paused ?? [], matter);
      return value;
    };
    if (restoring || dependsOnRenewal(this.db, matter, this.verifiedSources())) {
      check(this.review?.run === grant.runId, "本轮来源复核已过期");
      this.review.pending.push({ matter, write: publish });
    } else this.db.tx(publish);
  }

  private commitReviewed(grant: Grant, issues: string[]) {
    if (this.review?.run !== grant.runId) return issues;
    releaseHistory(this.db, this.review.confirmed);
    releaseLibrary(this.db, grant, this.review.confirmed);
    for (const { matter, write } of this.review.pending) {
      // A manual edit while another matter was being prepared invalidates only this
      // prepared publication. Keep its sealed history and retry with the new local head.
      this.db.sql.exec("SAVEPOINT reviewed");
      try {
        check(!(write() instanceof Promise), "事务中不能等待异步操作");
        this.db.sql.exec("RELEASE reviewed");
      } catch (error) {
        this.db.sql.exec("ROLLBACK TO reviewed; RELEASE reviewed");
        this.assert(grant, "S4");
        issues = [...issues, "S4 · " + readableError(error)];
        this.db.remember("retry", matter, "", true);
      }
    }
    this.assert(grant, "S4");
    return issues;
  }

  callStart(grant: Grant, entry: Omit<CoreActiveCall, "startedAt">) {
    return this.db.tx(() => {
      const r = this.assert(grant, entry.stage);
      this.renewLease(grant);
      const next: CoreActiveCall = { ...entry, startedAt: iso(this.now()) };
      r.activeCalls = [...(r.activeCalls ?? []).filter((item) => item.id !== entry.id), next];
      return this.save(r);
    });
  }

  call(grant: Grant, entry: CoreCall, activeId?: string) {
    return this.db.tx(() => {
      const r = this.assert(grant, entry.stage);
      this.renewLease(grant);
      if (activeId && r.activeCalls?.length) {
        const remaining = r.activeCalls.filter((item) => item.id !== activeId);
        if (remaining.length) r.activeCalls = remaining;
        else delete r.activeCalls;
      }
      r.calls.push(entry);
      return this.save(r);
    });
  }

  finish(
    grant: Grant,
    issues: string[],
    failed = false,
    reviews: LookbackRecord[] = [],
    readIssues = 0,
    _comparisons: unknown[] = []
  ) {
    if (grant.recheck) {
      const r = this.local;
      check(r?.runId === grant.runId, "过时结果不能更新新任务");
      if (r.status === "running") {
        const expired = this.now() > this.leaseExpires(grant);
        if (!expired && !failed) this.assert(grant, "S4");
        r.status = failed || expired ? "failed" : issues.length ? "partial" : "completed";
        r.finishedAt = iso(this.now());
        delete r.activeCalls;
        r.issues = unique(expired ? [...issues, "核对已超时"] : issues).slice(0, 10);
      }
      this.local = undefined;
      this.lease = undefined;
      this.leaseDeadline = 0;
      return this.forScope(r);
    }
    const result = this.db.tx(() => {
      const r = this.latest();
      check(r?.runId === grant.runId, "过时结果不能更新新任务");
      if (r.status !== "running") return r;
      const expired = this.now() > this.leaseExpires(grant);
      if (!failed && !expired) {
        this.assert(grant, "S4");
        const { selection, bindings } = this.db.auth;
        // A lost source has no read capability or coverage row. Never label it as a complete read.
        if (
          selection.projectIds.length > bindings.filter((b) => b.category === "workspace").length ||
          selection.mailIds.length > bindings.filter((b) => b.category === "mail").length ||
          (selection.calendarIds?.length ?? 0) > bindings.filter((b) => b.category === "calendar").length ||
          (selection.connectors?.length ?? 0) >
            bindings.filter((b) => b.category === "cli" || b.category === "mcp").length ||
          (selection.chatIds?.length ?? 0) > bindings.filter((b) => b.category === "chat").length ||
          (selection.captures && !bindings.some((b) => b.category === "capture"))
        ) {
          issues = [...issues, "部分来源未读取，请重新核对范围。其他已授权来源已单独处理"];
        }
        if (
          !issues.length &&
          this.coverage().some(
            (c) => selectedForRun(grant, c.source) && (c.status !== "complete" || c.processed !== c.blocks)
          )
        ) {
          issues = ["存在未签收或未归纳的材料，更新时继续"];
        }
        issues = this.commitReviewed(grant, issues);
        maintainMemory(this, grant);
        // Run periodic library maintenance (idea fade, aging/cooling, cold GC) whenever
        // this full run completed with verified sources, even if non-fatal source warnings exist.
        if (!grant.focus && (!issues.length || this.verifiedSources().size > 0)) {
          maintainLibrary(this.db, date(grant.asOf));
        }
        saveLookbacks(this, grant, reviews);
        trimWatermarks(this.db, date(grant.asOf));
        // Old catch-up rows are released like other aged originals. Keep coverage
        // retirement proofs so this batch cannot invalidate freshly verified reads.
        if (issues.length === readIssues && settleCaptures(this.db, grant))
          issues.push("还有较早的速记待归纳，将在后续更新时继续");
        if (bindings.some((b) => b.category === "capture")) recordRetirements(this.db, date(grant.asOf));
        this.db.trim(grant.generation, date(windowStart(grant.asOf)));
      }
      r.status = failed || expired ? "failed" : issues.length ? "partial" : "completed";
      r.finishedAt = iso(this.now());
      delete r.activeCalls;
      for (const part of r.sources ?? [])
        if (part.status === "queued" || part.status === "running") {
          part.status = "failed";
          part.finishedAt = r.finishedAt;
        }
      r.issues = unique(expired ? [...issues, "达到本轮时间上限"] : issues).slice(0, 100);
      // A failed source may share this batch with an independent, fully processed source.
      // Any problem after S0 (including delayed publication) preserves the retry queue.
      const independent =
        r.status === "partial" && readIssues > 0 && issues.length === readIssues
          ? this.verifiedSources()
          : undefined;
      settlePulse(this.db, grant, r, this.now(), independent);
      return this.save(r);
    });
    if (this.review?.run === grant.runId) this.review = undefined;
    return this.forScope(result);
  }

  cancel(explicit = true) {
    return this.db.tx(() => {
      if (explicit && this.lease && !this.local && this.latest()?.status === "running")
        discardPulse(this.db, this.lease, this.now());
      this.cancelInside("已取消，保留已提交的结果");
    });
  }

  private cancelInside(reason: string) {
    const r = this.latest();
    if (r?.status === "running") {
      this.review = undefined;
      if (!this.local) this.db.set("generation", this.db.meta<number>("generation") + 1);
      for (const part of r.sources ?? [])
        if (part.status === "queued" || part.status === "running") {
          part.status = "cancelled";
          part.finishedAt = iso(this.now());
        }
      const { activeCalls: _dropped, ...rest } = r;
      this.save({
        ...rest,
        status: "cancelled",
        issues: [reason],
        finishedAt: iso(this.now()),
      });
    }
  }

  coverage(): SourceCoverage[] {
    const generation = this.db.sql.prepare("SELECT max(generation) last FROM runs").get()?.last ?? 0;
    const auth = this.db.auth;
    const parts = this.lastRead()?.sources;
    return auth.bindings.map((b) => {
      const item = this.db.get<StoredCoverage>("SELECT data FROM coverage WHERE id=?", b.source);
      if (item) delete item.aged;
      const paused = auth.selection.paused?.includes(b.source);
      const retained = paused || (parts && !parts.some((p) => p.source === b.source));
      const result = this.db.sql
        .prepare(`SELECT count(*) AS n, count(b.result) AS done
        FROM blocks b JOIN originals o ON b.parent=o.id WHERE o.source=? AND o.active=1 AND (? OR o.seen=?)`)
        .get(b.source, retained ? 1 : 0, generation)!;
      return {
        ...(item ?? {
          source: b.source,
          category: b.category,
          label: b.label,
          status: "pending" as const,
          received: 0,
          from: "",
          until: "",
          gaps: [],
        }),
        ...(retained ? { retained: true } : {}),
        ...(paused ? { status: "disabled" as const, paused: true } : {}),
        blocks: Number(result.n),
        processed: Number(result.done),
      };
    });
  }

  private setCoverage(entry: SourceCoverage) {
    this.db.run(
      "INSERT INTO coverage VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      entry.source,
      JSON.stringify(entry)
    );
  }

  gap(grant: Grant, source: string, message: string) {
    return this.db.tx(() => {
      this.assert(grant, "S0");
      const state = this.coverage().find((c) => c.source === source);
      check(state, "未授权来源");
      const received = Number(
        this.db.sql
          .prepare("SELECT count(*) n FROM originals WHERE source=? AND seen=? AND active=1")
          .get(source, grant.generation)?.n
      );
      this.setCoverage({
        ...state,
        from: windowStart(grant.asOf),
        until: grant.asOf,
        received,
        status: received ? "partial" : "failed",
        gaps: unique([...state.gaps, message]),
      });
    });
  }

  receive(grant: Grant, page: ReadPage, seen: Set<string>, cursor: string) {
    const binding = this.db.auth.bindings.find((b) => b.source === page.source);
    check(
      binding && selectedForRun(grant, page.source) && binding.fingerprint === page.fingerprint,
      "读取来源或账号未授权"
    );
    check(page.cursor === cursor && (!page.next || page.next !== cursor), "读取分页没有前进");
    check(
      page.until === grant.asOf &&
        date(page.from) === date(windowStart(grant.asOf)) &&
        date(page.from) <= date(page.until),
      "读取时间窗不匹配"
    );
    check(!page.complete || (!page.next && !page.gaps.length), "有缺口的来源不能标为已读完");
    check(page.complete || page.gaps.length || page.next, "缺少读取完成凭证");
    const rows: StoredOriginal[] = [];
    const cleared = clearedInput(this.db, binding);
    const watermarkAt = clearWatermarkAt(this.db, binding);
    let clearedSkipped = 0;
    const historical = checkCapturePage(this.db, binding, page);
    for (const item of page.items) {
      check(item.object && item.origin && item.version && item.locator && item.text.trim(), "缺少原件或定位");
      check(
        date(item.when) <= date(grant.asOf) && (date(item.when) >= date(page.from) || historical(item)),
        "原件超出本次读取时点"
      );
      if (cleared(item)) {
        clearedSkipped += 1;
        continue;
      }
      check(
        item.text.length <= 256000 && (!item.mail || ["mail", "sent"].includes(binding.category)),
        "原件超出授权范围"
      );
      check(
        !item.calendar ||
          (binding.category === "calendar" && date(item.calendar.end) >= date(item.calendar.start)),
        "日历实例时间或来源无效"
      );
      check(!binding.localOnly || (binding.category === "calendar" && !!item.calendar), "私密日历缺少时段");
      const id = key(binding.source, binding.fingerprint, item.object, item.version);
      rows.push({
        ...item,
        id,
        source: binding.source,
        collected: grant.asOf,
        account: binding.account,
        domain: binding.domain,
        category: binding.category,
      });
    }
    const ids = [...rows.map((o) => o.id), ...(page.unchanged ?? [])];
    check(
      unique(ids).length === ids.length &&
        !ids.some((id) => seen.has(id)) &&
        unique(rows.map((o) => o.object)).length === rows.length,
      "原件重复或分页重叠"
    );
    const pageHash = hash(page);
    this.db.tx(() => {
      this.assert(grant, "S0");
      this.renewLease(grant);
      const last = this.db.get<SourceCoverage>("SELECT data FROM coverage WHERE id=?", page.source);
      check(
        cursor ? last?.next === cursor && last.until === grant.asOf && last.from === page.from : !seen.size,
        "分页与已接收的范围不连续"
      );
      const rid = key(grant.runId, page.source, cursor);
      check(!this.db.sql.prepare("SELECT 1 FROM receipts WHERE id=?").get(rid), "重复的分页凭证");
      const objects = new Set(rows.map((o) => o.object));
      for (const id of page.unchanged ?? []) {
        const old = this.db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE id=? AND active=1 AND source=?",
          id,
          page.source
        );
        check(
          old &&
            old.id === key(binding.source, binding.fingerprint, old.object, old.version) &&
            date(old.when) >= date(page.from) &&
            date(old.when) <= date(grant.asOf),
          "增量依据未取得授权或超出范围"
        );
        check(!objects.has(old.object), "同一页出现多个冲突版本");
        objects.add(old.object);
        this.db.run("UPDATE originals SET seen=? WHERE id=?", grant.generation, id);
      }
      const gaps = unique([...(cursor ? last!.gaps : []), ...page.gaps]);
      for (const row of rows) {
        const old = this.db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE source=? AND object=? AND version=?",
          row.source,
          row.object,
          row.version
        );
        if (old) {
          check(hash({ ...old, collected: row.collected }) === hash(row), "同一版本的原件内容不一致");
        }
        const previous = this.db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE source=? AND object=? AND active=1",
          row.source,
          row.object
        );
        if (previous && previous.id !== row.id) {
          check(!seen.has(previous.id), "同一轮出现多个冲突版本");
          invalidate(this.db, previous.id);
        }
        const identity = originalKey(row);
        this.db.run(
          `INSERT INTO originals VALUES(?,?,?,?,1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET active=1,seen=excluded.seen`,
          row.id,
          row.source,
          row.object,
          row.version,
          grant.generation,
          date(row.when),
          identity,
          JSON.stringify(row)
        );
        if (!old && !binding.localOnly) {
          const previous = this.db.sql
            .prepare(
              "SELECT id FROM originals WHERE identity=? AND active=1 AND id!=? " +
                "AND source IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 1"
            )
            .get(identity, row.id, JSON.stringify(mirrorSources(this.db.auth, row.source)));
          for (let offset = 0; offset < row.text.length; offset += SIZE) {
            // Reuse only the current engine's verified result for an exact, host-identified representation.
            const mirrored =
              previous &&
              this.db.sql
                .prepare("SELECT result FROM blocks WHERE parent=? AND offset=?")
                .get(previous.id, offset);
            this.db.run(
              "INSERT INTO blocks(id,parent,offset,result) VALUES(?,?,?,?)",
              key(row.id, offset),
              row.id,
              offset,
              mirrored?.result ?? null
            );
          }
        }
      }
      if (page.complete && !gaps.length) {
        const active = this.db.sql
          .prepare("SELECT id FROM originals WHERE source=? AND active=1 AND seen!=?")
          .all(binding.source, grant.generation);
        for (const original of active) invalidate(this.db, String(original.id));
      }
      const receipt = {
        source: page.source,
        from: page.from,
        until: page.until,
        fingerprint: pageHash,
        ids,
        cursor,
        next: page.next,
        complete: page.complete,
        gaps,
        run: grant.runId,
        captureThrough: page.captureIncomplete ? undefined : page.captureThrough,
      };
      this.db.run("INSERT INTO receipts VALUES(?,?,?)", rid, page.source, JSON.stringify(receipt));
      const totalClearedSkipped = (cursor ? (last?.clearedSkipped ?? 0) : 0) + clearedSkipped;
      const receivedTotal = seen.size + ids.length;
      this.setCoverage({
        source: binding.source,
        category: binding.category,
        label: binding.label,
        gaps,
        from: page.from,
        until: page.until,
        status: page.complete && !gaps.length ? "complete" : "partial",
        received: receivedTotal,
        blocks: 0,
        processed: 0,
        fingerprint: pageHash,
        next: page.next || undefined,
        ...(watermarkAt && (totalClearedSkipped > 0 || receivedTotal === 0)
          ? {
              clearedAt: iso(watermarkAt),
              ...(totalClearedSkipped > 0 ? { clearedSkipped: totalClearedSkipped } : {}),
            }
          : {}),
      });
    });
    for (const id of ids) seen.add(id);
  }
}
