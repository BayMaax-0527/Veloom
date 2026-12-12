import { randomUUID } from "node:crypto";
import type { CoreCall, CoreProgress, CoreStage, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { type Authorization, type Binding, check, date, type Grant, hash, iso, key, originalKey, type ReadIndex, type ReadPage,
  readableError, selectionSchema, type StoredOriginal, unique } from "./Contracts.js";
import { CoreDatabase } from "./Database.js";
import { confirmedSources, dependsOnRenewal, releaseHistory, withholdHistory } from "./RevisionAccess.js";

const SIZE = 2800;
export const blockSize = SIZE;
export const dayMs = 86400000;
const storeWindow = 30 * dayMs;
export const windowStart = (until: string) => iso(date(until) - storeWindow);
const bySource = (a: Binding, b: Binding) => a.source.localeCompare(b.source);

function invalidate(db: CoreDatabase, origin: string, lost = false) {
  db.run("UPDATE originals SET active=0 WHERE id=?", origin);
  db.run(`UPDATE matters SET state=? WHERE id IN (SELECT matter FROM dependencies WHERE origin=?)
    AND state!='restricted'`, lost ? "restricted" : "pending", origin);
}

/** A page is signed for one binding and one time window by the host adapter, never by the model. */
export class Journal {
  private lease?: Grant;
  private review?: {
    run: string;
    confirmed: ReadonlySet<string>;
    pending: Array<{ matter: string; write: () => unknown }>;
  };
  constructor(readonly db: CoreDatabase, readonly now = () => Date.now()) {
    db.tx(() => {
      for (const run of db.items<CoreProgress>("SELECT data FROM runs WHERE json_extract(data,'$.status')='running'")) {
        run.status = "interrupted";
        run.finishedAt = iso(this.now());
        run.issues.push("上次运行中断，已接收的材料可以继续处理");
        this.save(run);
      }
    });
  }

  configure(input: Authorization, expected: number) {
    const selection = selectionSchema.parse(input.selection);
    const bindings = [...input.bindings].sort(bySource);
    check(unique(bindings.map(b => b.source)).length === bindings.length, "来源重复");
    return this.db.tx(() => {
      const old = this.db.auth;
      check(input.revision === expected && expected === old.revision, "授权范围已经变化，请重新打开设置");
      const next = { selection, engine: input.engine, revision: expected, bindings };
      if (hash(old) === hash(next)) return old;
      const withdrawn = old.bindings.filter(item => !bindings.some(b => b.source === item.source &&
        b.fingerprint === item.fingerprint && b.domain === item.domain && b.account === item.account && b.category === item.category));
      withholdHistory(this.db,withdrawn);
      for (const item of withdrawn) {
        for (const row of this.db.sql.prepare(
          "SELECT id FROM originals WHERE source=? AND active=1").all(item.source)) invalidate(this.db, String(row.id), true);
        // Also fence a history-only matter or a human paragraph carried over from a previous basis.
        this.db.run("UPDATE matters SET state='restricted' WHERE id IN (" +
          "SELECT v.matter FROM revisions v JOIN matters m ON m.id=v.matter AND m.revision=v.revision, " +
          "json_each(v.data,'$.sources') s WHERE s.value=?)", item.source);
        this.db.run("DELETE FROM work");
        this.db.run("DELETE FROM coverage WHERE id=?", item.source);
        this.db.run("DELETE FROM receipts WHERE source=?", item.source);
      }
      if (old.selection.name !== selection.name || old.selection.role !== selection.role ||
          old.selection.rules !== selection.rules || old.engine !== next.engine) {
        this.db.run("UPDATE matters SET state='pending' WHERE state='current'");
        this.db.run("DELETE FROM work");
      }
      if (old.engine && old.engine !== next.engine) {
        // A different model cannot silently inherit the earlier model's extraction results.
        this.db.run("UPDATE blocks SET result=NULL,attempted=0");
      }
      this.cancelInside("设置已变更，旧任务停止");
      this.db.trim(this.db.meta<number>("generation"), Number.MIN_SAFE_INTEGER);
      this.db.set("auth", { ...next, revision: expected + 1 });
      return this.db.auth;
    });
  }

  index(grant: Grant, source: string): ReadIndex {
    this.assert(grant, "S0");
    check(this.db.auth.bindings.some(b => b.source === source), "未授权来源");
    return this.db.sql.prepare(
      "SELECT id,object,version,json_extract(data,'$.stamp') stamp FROM originals WHERE active=1 AND source=? AND occurred>=?"
    ).all(source, date(windowStart(grant.asOf))).map(row => ({
      id: String(row.id), object: String(row.object), version: String(row.version),
      stamp: typeof row.stamp === "string" ? row.stamp : undefined,
    }));
  }

  latest() { return this.db.get<CoreProgress>("SELECT data FROM runs ORDER BY generation DESC LIMIT 1"); }

  // Older diagnostics can contain revoked file names or topics. Never project them onto a new scope.
  visibleProgress() {
    const last = this.latest();
    if (last?.scopeRevision === this.db.auth.revision) return last;
    // A user who withdrew access during a run still needs confirmation that it stopped.
    if (last?.status === "cancelled") return { ...last, issues: ["设置已变更，旧任务停止"], calls: [] };
    return undefined;
  }

  start(model: string, revision: number, asOf = iso(this.now())): Grant {
    const grant = this.db.tx(() => {
      const current = this.latest();
      check(!current || current.status !== "running", "脉络正在更新");
      check(!current || date(asOf) >= date(current.startedAt), "回放须从早到晚，逆序请使用独立空库");
      check(model.trim() && revision === this.db.auth.revision && this.db.auth.bindings.length, "请核对来源与模型设置");
      const runId = randomUUID();
      const generation = this.db.meta<number>("generation") + 1;
      this.db.set("generation", generation);
      const data: CoreProgress = { runId, scopeRevision: revision, stage: "S0", status: "running", startedAt: asOf, issues: [], calls: [] };
      this.db.run("INSERT INTO runs VALUES(?,?,?)", runId, generation, JSON.stringify(data));
      this.db.run("DELETE FROM runs WHERE generation<?", generation - 99);
      // Keep only recent page proofs. The original index, not an old receipt, is the restart cursor.
      this.db.run("DELETE FROM receipts WHERE json_extract(data,'$.run') NOT IN (SELECT id FROM runs WHERE generation>=?)", generation - 9);
      this.db.run("DELETE FROM coverage");
      return { runId, generation, revision, asOf, model, expires: this.now() + 15 * 60000 };
    });
    this.lease = Object.freeze(grant);
    this.review = undefined;
    return grant;
  }

  assert(grant: Grant, stage?: CoreStage) {
    const run = this.latest();
    check(this.lease && hash(this.lease) === hash(grant) && run?.runId === grant.runId && run.status === "running" && this.db.meta<number>("generation") === grant.generation
      && this.db.auth.revision === grant.revision && run.startedAt === grant.asOf && this.now() <= grant.expires,
      "任务已取消、授权过期或运行版本失效");
    check(!stage || run.stage === stage, "阶段已变更");
    return run;
  }

  private save(run: CoreProgress) {
    this.db.run("UPDATE runs SET data=? WHERE id=?", JSON.stringify(run), run.runId);
    return run;
  }

  advance(grant: Grant, stage: CoreStage) {
    return this.db.tx(() => {
      const r = this.assert(grant);
      check(Number(stage[1]) === Number(r.stage[1]) + 1, "不能跳过阶段");
      if (stage === "S1") {
        // Any source omitted from this listing is unverified. Keep its stored history, never an active suggestion.
        this.db.run("UPDATE matters SET state='pending' WHERE state='current' AND id IN (" +
          "SELECT matter FROM dependencies JOIN originals o ON o.id=origin WHERE o.seen!=? OR o.active=0)", grant.generation);
      }
      if (stage === "S2") {
        this.review = { run: grant.runId, confirmed: confirmedSources(this.db,grant), pending: [] };
      }
      r.stage = stage;
      return this.save(r);
    });
  }

  verifiedSources(): ReadonlySet<string> {
    if (!this.review || !this.lease || this.review.run !== this.lease.runId || this.now() > this.lease.expires) return new Set();
    return this.review.confirmed;
  }

  /** Cache only the publication closure, never an open transaction. Unrelated matters keep
   * their independent checkpoints. A cancelled or interrupted run loses these closures. */
  publish(grant: Grant, matter: string, restoring: boolean, write: () => unknown) {
    this.assert(grant,"S4");
    if (restoring || dependsOnRenewal(this.db,matter,this.verifiedSources())) {
      check(this.review?.run === grant.runId,"本轮来源复核已过期");
      this.review.pending.push({ matter, write });
    } else this.db.tx(write);
  }

  private commitReviewed(grant: Grant, issues: string[]) {
    if (this.review?.run !== grant.runId) return issues;
    releaseHistory(this.db,this.review.confirmed);
    for (const { matter, write } of this.review.pending) {
      // A manual edit while another matter was being prepared invalidates only this
      // prepared publication. Keep its sealed history and retry with the new local head.
      this.db.sql.exec("SAVEPOINT reviewed");
      try {
        check(!(write() instanceof Promise), "事务中不能等待异步操作");
        this.db.sql.exec("RELEASE reviewed");
      } catch (error) {
        this.db.sql.exec("ROLLBACK TO reviewed; RELEASE reviewed");
        this.assert(grant,"S4");
        issues = [...issues,"S4 · " + readableError(error)];
        this.db.remember("retry",matter,"",true);
      }
    }
    this.assert(grant,"S4");
    return issues;
  }

  call(grant: Grant, entry: CoreCall) {
    return this.db.tx(() => {
      const r = this.assert(grant, entry.stage);
      r.calls.push(entry);
      return this.save(r);
    });
  }

  finish(grant: Grant, issues: string[], failed = false) {
    const result = this.db.tx(() => {
      const r = this.latest();
      check(r?.runId === grant.runId, "过时结果不能更新新任务");
      if (r.status !== "running") return r;
      const expired = this.now() > grant.expires;
      if (!failed && !expired) {
        this.assert(grant, "S4");
        const { selection, bindings } = this.db.auth;
        // A lost source has no read capability or coverage row. Never label it as a complete read.
        if (selection.projectIds.length > bindings.filter(b => b.category === "workspace").length ||
            selection.mailIds.length > bindings.filter(b => b.category === "mail").length ||
            (selection.captures && !bindings.some(b => b.category === "capture"))) {
          issues = [...issues, "部分来源未读取，请重新核对范围。其他已授权来源已单独处理"];
        }
        if (!issues.length && this.coverage().some(c => c.status !== "complete" || c.processed !== c.blocks)) {
          issues = ["存在未签收或未归纳的材料，更新时继续"];
        }
        issues = this.commitReviewed(grant,issues);
        this.db.trim(grant.generation, date(windowStart(grant.asOf)));
      }
      r.status = failed || expired ? "failed" : issues.length ? "partial" : "completed";
      r.finishedAt = iso(this.now());
      r.issues = unique(expired ? [...issues, "达到本轮时间上限"] : issues).slice(0, 100);
      return this.save(r);
    });
    if (this.review?.run === grant.runId) this.review = undefined;
    return result;
  }

  cancel() { return this.db.tx(() => this.cancelInside("已取消，保留已提交的结果")); }

  private cancelInside(reason: string) {
    const r = this.latest();
    if (r?.status === "running") {
      this.review = undefined;
      this.db.set("generation", this.db.meta<number>("generation") + 1);
      this.save({ ...r, status: "cancelled", issues: [reason], finishedAt: iso(this.now()) });
    }
  }

  coverage(): SourceCoverage[] {
    const generation = this.db.sql.prepare("SELECT max(generation) last FROM runs").get()?.last ?? 0;
    return this.db.auth.bindings.map(b => {
      const item = this.db.get<SourceCoverage>("SELECT data FROM coverage WHERE id=?", b.source);
      const result = this.db.sql.prepare(`SELECT count(*) AS n, count(b.result) AS done
        FROM blocks b JOIN originals o ON b.parent=o.id WHERE o.source=? AND o.active=1 AND o.seen=?`).get(b.source, generation)!;
      return {
        ...(item ?? { source: b.source, category: b.category, label: b.label, status: "pending" as const,
          received: 0, from: "", until: "", gaps: [] }),
        blocks: Number(result.n), processed: Number(result.done),
      };
    });
  }

  private setCoverage(entry: SourceCoverage) {
    this.db.run("INSERT INTO coverage VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      entry.source, JSON.stringify(entry));
  }

  gap(grant: Grant, source: string, message: string) {
    return this.db.tx(() => {
      this.assert(grant, "S0");
      const state = this.coverage().find(c => c.source === source);
      check(state, "未授权来源");
      const received = Number(this.db.sql.prepare("SELECT count(*) n FROM originals WHERE source=? AND seen=? AND active=1")
        .get(source, grant.generation)?.n);
      this.setCoverage({ ...state, from: windowStart(grant.asOf), until: grant.asOf, received,
        status: received ? "partial" : "failed", gaps: unique([...state.gaps, message]) });
    });
  }

  receive(grant: Grant, page: ReadPage, seen: Set<string>, cursor: string) {
    const binding = this.db.auth.bindings.find(b => b.source === page.source);
    check(binding && binding.fingerprint === page.fingerprint, "读取来源或账号未授权");
    check(page.cursor === cursor && (!page.next || page.next !== cursor), "读取分页没有前进");
    check(page.until === grant.asOf && date(page.from) === date(windowStart(grant.asOf))
      && date(page.from) <= date(page.until), "读取时间窗不匹配");
    check(!page.complete || (!page.next && !page.gaps.length), "有缺口的来源不能标为已读完");
    check(page.complete || page.gaps.length || page.next, "缺少读取完成凭证");
    const rows: StoredOriginal[] = [];
    for (const item of page.items) {
      check(item.object && item.origin && item.version && item.locator && item.text.trim(), "缺少原件或定位");
      check(date(item.when) <= date(grant.asOf) && date(item.when) >= date(page.from), "原件超出本次读取时点");
      check(item.text.length <= 256000 && (!item.mail || ["mail", "sent"].includes(binding.category)), "原件超出授权范围");
      const id = key(binding.source, binding.fingerprint, item.object, item.version);
      rows.push({ ...item, id, source: binding.source, collected: grant.asOf, account: binding.account,
        domain: binding.domain, category: binding.category });
    }
    const ids = [...rows.map(o => o.id), ...page.unchanged ?? []];
    check(unique(ids).length === ids.length && !ids.some(id => seen.has(id)) &&
      unique(rows.map(o => o.object)).length === rows.length, "原件重复或分页重叠");
    const pageHash = hash(page);
    this.db.tx(() => {
      this.assert(grant, "S0");
      const last = this.db.get<SourceCoverage>("SELECT data FROM coverage WHERE id=?", page.source);
      check(cursor ? last?.next === cursor && last.until === grant.asOf && last.from === page.from : !seen.size,
        "分页与已接收的范围不连续");
      const rid = key(grant.runId, page.source, cursor);
      check(!this.db.sql.prepare("SELECT 1 FROM receipts WHERE id=?").get(rid), "重复的分页凭证");
      const objects = new Set(rows.map(o => o.object));
      for (const id of page.unchanged ?? []) {
        const old = this.db.get<StoredOriginal>("SELECT data FROM originals WHERE id=? AND active=1 AND source=?",
          id, page.source);
        check(old && old.id === key(binding.source, binding.fingerprint, old.object, old.version) &&
          date(old.when) >= date(page.from) && date(old.when) <= date(grant.asOf), "增量依据未取得授权或超出范围");
        check(!objects.has(old.object), "同一页出现多个冲突版本");
        objects.add(old.object);
        this.db.run("UPDATE originals SET seen=? WHERE id=?", grant.generation, id);
      }
      const gaps = unique([...(cursor ? last!.gaps : []), ...page.gaps]);
      for (const row of rows) {
        const old = this.db.get<StoredOriginal>("SELECT data FROM originals WHERE source=? AND object=? AND version=?",
          row.source, row.object, row.version);
        if (old) {
          check(hash({ ...old, collected: row.collected }) === hash(row), "同一版本的原件内容不一致");
        }
        const previous = this.db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE source=? AND object=? AND active=1", row.source, row.object);
        if (previous && previous.id !== row.id) {
          check(!seen.has(previous.id), "同一轮出现多个冲突版本");
          invalidate(this.db, previous.id);
        }
        const identity = originalKey(row);
        this.db.run(`INSERT INTO originals VALUES(?,?,?,?,1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET active=1,seen=excluded.seen`,
          row.id, row.source, row.object, row.version, grant.generation, date(row.when), identity, JSON.stringify(row));
        if (!old) {
          const previous = this.db.sql.prepare("SELECT id FROM originals WHERE identity=? AND active=1 AND id!=? ORDER BY rowid LIMIT 1")
            .get(identity, row.id);
          for (let offset = 0; offset < row.text.length; offset += SIZE) {
            // Reuse only the current engine's verified result for an exact, host-identified representation.
            const mirrored = previous && this.db.sql.prepare("SELECT result FROM blocks WHERE parent=? AND offset=?").get(previous.id, offset);
            this.db.run("INSERT INTO blocks(id,parent,offset,result) VALUES(?,?,?,?)",
              key(row.id, offset), row.id, offset, mirrored?.result ?? null);
          }
        }
      }
      if (page.complete && !gaps.length) {
        const active = this.db.sql.prepare("SELECT id FROM originals WHERE source=? AND active=1 AND seen!=?")
          .all(binding.source, grant.generation);
        for (const original of active) invalidate(this.db, String(original.id));
      }
      const receipt = { source: page.source, from: page.from, until: page.until, fingerprint: pageHash,
        ids, cursor, next: page.next, complete: page.complete, gaps, run: grant.runId };
      this.db.run("INSERT INTO receipts VALUES(?,?,?)", rid, page.source,
        JSON.stringify(receipt));
      this.setCoverage({ source: binding.source, category: binding.category, label: binding.label, gaps,
        from: page.from, until: page.until, status: page.complete && !gaps.length ? "complete" : "partial",
        received: seen.size + ids.length, blocks: 0, processed: 0, fingerprint: pageHash, next: page.next || undefined });
    });
    for (const id of ids) seen.add(id);
  }
}
