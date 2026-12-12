import type { CoreCall, CoreProgress, CoreProposal, CoreStage } from "../../../shared/src/LoomCoreTypes.js";
import { check, date, type Grant, hash, iso, key, type ModelResponse, readableError, type Request, type Services } from "./Contracts.js";
import { needsSentCheck } from "./Obligations.js";
import { Documents } from "./Documents.js";
import { acceptBlocks, batches, extractRequest, matters, responsible } from "./Evidence.js";
import { Journal } from "./Journal.js";
import { draftRequest, needsPreview, prioritize, validateDraft } from "./Preview.js";
import { type Analysis, analyze, analyzeRequest, type Context, disposition, type Judgment, judge, judgeRequest } from "./Reasoning.js";

interface Work {
  ctx: Context;
  basis: string;
  revision: number;
  summary: Analysis;
  judgment?: Judgment;
}

const MAX_ATTEMPTS = 2;
const MAX_CALLS = 40;
const MAX_PAGES = 15;
const TIMEOUT_MS = 150000;

function parse(text: string) {
  const content = text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1");
  check(content.startsWith("{") && content.endsWith("}"), "模型没有返回完整对象");
  try { return JSON.parse(content); }
  catch { throw new Error("模型返回了无效 JSON"); }
}

export class Pipeline {
  readonly docs: Documents;
  private count = 0;
  private readonly issues: string[] = [];
  constructor(readonly journal: Journal, readonly grant: Grant, readonly services: Services, readonly signal: AbortSignal) {
    this.docs = new Documents(journal);
  }

  private guard(stage: CoreStage) {
    this.signal.throwIfAborted();
    this.journal.assert(this.grant, stage);
  }

  private async authorize(stage: CoreStage) {
    this.guard(stage);
    await this.services.check(this.signal);
    this.guard(stage);
  }

  private async ask<T>(request: Request, attempt: number, reason: string, validate: (value: unknown) => T) {
    const { grant, journal } = this;
    const stage = request.stage;
    check(this.count < MAX_CALLS, "达到本轮调用上限，其余判断留待继续");
    check(request.input.length <= 56000, "本次材料超出单次处理范围，尚未处理");
    await this.authorize(stage);
    const timed = AbortSignal.any([this.signal, AbortSignal.timeout(Math.min(TIMEOUT_MS,
      Math.max(1, grant.expires - journal.now())))]);
    const started = Date.now();
    let answer: ModelResponse | undefined;
    const corrected = reason ? { ...request, system: request.system +
      "\n上次结果校验失败，请按当前输入从头返回完整结果，注意修正以下问题。" + reason } : request;
    corrected.hash = hash(stage, corrected.system, corrected.input);
    const entry: CoreCall = {
      stage, model: grant.model, reported: "", inputHash: hash(corrected.system, corrected.input),
      elapsedMs: 0, attempt,
    };
    try {
      this.count++;
      answer = await this.services.infer(corrected, timed);
      entry.reported = answer.reported;
      entry.tokens = answer.tokens;
      timed.throwIfAborted();
      await this.authorize(stage);
      check(answer.reported === grant.model, "无法核实响应模型，已保留断点");
      check(!answer.rejected, answer.rejected || "模型输出不完整");
      return validate(parse(answer.text));
    } catch (e) {
      entry.error = readableError(e);
      throw e;
    } finally {
      entry.elapsedMs = Date.now() - started;
      if (!this.signal.aborted && journal.latest()?.status === "running" && journal.now() <= grant.expires) {
        this.services.progress(journal.call(grant, entry));
      }
    }
  }

  private async cached<T>(work: Pick<Work, "ctx" | "revision">, subject: string, request: Request, validate: (json: unknown) => T) {
    const { db } = this.journal;
    this.guard(request.stage);
    this.docs.guard(work.ctx, work.revision);
    const digest = hash(this.grant.model, db.auth.engine, request.hash, work.ctx.matter.facts.map(f =>
      [f.view.id, f.original.id, f.original.source, f.original.account, f.original.locator]));
    const previous = db.cached<T>(request.stage, subject, digest);
    if (previous) return previous;
    let reason = "";
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      try {
        return await this.ask(request, i, reason, json => {
          const accepted = validate(json);
          return db.tx(() => {
            this.guard(request.stage);
            this.docs.guard(work.ctx, work.revision);
            db.remember(request.stage, subject, digest, accepted);
            return accepted;
          });
        });
      } catch (e) {
        reason = readableError(e);
        if (!retryable(reason)) break;
      }
    }
    throw new Error(reason);
  }

  private async read() {
    for (const binding of this.journal.db.auth.bindings) {
      await this.authorize("S0");
      let cursor = "", received = false;
      const seen = new Set<string>();
      let pages = 0;
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(90000)]);
      try {
        // Always re-list membership. A positional cursor alone can miss an item inserted ahead of it.
        const known = this.journal.index(this.grant, binding.source);
        const stream = this.services.read(binding, { cursor, until: this.grant.asOf, signal, known });
        for await (const page of stream) {
          signal.throwIfAborted();
          check(page.source === binding.source && (!received || cursor), "收到错误来源或重复的末页");
          await this.authorize("S0");
          this.journal.receive(this.grant, page, seen, cursor);
          received = true;
          if (page.gaps.length) this.issues.push(binding.label + " · " + page.gaps[0]);
          cursor = page.next;
          if (page.items.length && ++pages >= MAX_PAGES && cursor) break;
        }
        check(received, "没有实际读取凭证");
        check(!cursor, "尚有未读取的分页");
      } catch (error) {
        this.guard("S0");
        const message = readableError(error);
        this.journal.gap(this.grant, binding.source, message);
        this.issues.push(binding.label + " · " + message);
      }
    }
  }

  private async extract() {
    const queue = batches(this.journal.db, this.grant.asOf, Math.floor(MAX_CALLS / 2) + 1);
    for (let group of queue) {
      if (this.count >= Math.floor(MAX_CALLS / 2)) {
        this.issues.push("已达本轮归纳限额，保留未处理的材料块，更新时继续");
        break;
      }
      this.guard("S1");
      let reason = "";
      for (let i = 1; group.length && i <= MAX_ATTEMPTS && this.count < Math.floor(MAX_CALLS / 2); i++) {
        const request = extractRequest(group, this.grant.asOf);
        try {
          await this.ask(request, i, reason, json => {
            const result = acceptBlocks(this.journal, this.grant, group, json, request.hash);
            group = result.pending;
            check(!group.length, result.error);
          });
        } catch (error) {
          reason = readableError(error);
          if (!retryable(reason)) break;
        }
      }
      if (group.length) {
        this.issues.push("S1 · " + group.length + " 块尚未归纳 · " + reason);
        // Put repeatedly bad blocks behind fresh material on the next pass.
        const { db } = this.journal;
        db.tx(() => {
          this.guard("S1");
          for (const b of group) db.run("UPDATE blocks SET attempted=? WHERE id=? AND result IS NULL", this.grant.generation, b.id);
        });
      }
    }
  }

  private async relate() {
    const { grant, journal } = this;
    const grouped = matters(journal.db, grant.asOf);
    const recent = (m: typeof grouped[number]) => Math.max(...m.facts.map(f => date(f.original.when)));
    // A few permanently bad matters must not use up every subsequent run. Only a stable key and the
    // generation are retained, never a copy of the input. A different scope clears the retry queue.
    const attempts = new Map(journal.db.sql.prepare(
      "SELECT subject,generation FROM work WHERE stage='retry'"
    ).all().map(row => [String(row.subject), Number(row.generation)]));
    grouped.sort((a,b) => (attempts.get(a.id) ?? 0) - (attempts.get(b.id) ?? 0) ||
      recent(b) - recent(a) || a.id.localeCompare(b.id));
    const work: Work[] = [];
    this.docs.retireAbsent(grant, new Set(grouped.map(m => m.id)));
    for (const matter of grouped) {
      const ctx = this.docs.context(matter, grant.asOf);
      const basis = hash(grant.model, journal.db.auth.engine, ctx.me, ctx.rulings, ctx.notes,
        matter.facts.map(f => [{ ...f.view, positions: [] }, disposition(f, ctx.at),
          responsible(f, ctx.me) && needsSentCheck(ctx, f)]));
      const revision = this.docs.begin(grant, matter, basis);
      if (revision === null) continue;
      // Start fewer new matters if doing so would consume all remaining judgment and preview calls.
      if (this.count + (work.length + 1) * 2 >= MAX_CALLS) {
        this.issues.push("已达本轮关联限额，尚有事项待判断");
        continue;
      }
      try {
        const request = analyzeRequest(ctx);
        const summary = await this.cached({ ctx, revision }, matter.id, request, value => analyze(ctx, value));
        work.push({ ctx, revision, summary, basis });
      } catch (error) { this.problem("S2", ctx, error); }
    }
    return work;
  }

  private problem(stage: CoreStage, ctx: Context, e: unknown) {
    this.guard(stage);
    this.issues.push([stage, ctx.matter.topic, readableError(e)].join(" · "));
    this.journal.db.tx(() => {
      this.guard(stage);
      this.journal.db.remember("retry", ctx.matter.id, "", true);
    });
  }

  private async decide(work: Work[]) {
    for (const w of work) {
      const { ctx, summary } = w;
      try {
        w.judgment = await this.cached(w, ctx.matter.id, judgeRequest(ctx, summary),
          value => judge(ctx, summary, value));
      } catch (error) { this.problem("S3", ctx, error); }
    }
  }

  private async preview(work: Work[]) {
    const urgent = work.flatMap(w => w.judgment?.candidates ?? []).filter(c => c.priority === "critical").length;
    const busy = urgent + this.docs.list().flatMap(d => d.proposals).filter(p => p.priority === "critical").length >= 3;
    for (const w of work) {
      const { ctx, summary } = w;
      const previews: CoreProposal[] = [];
      const judgment: Judgment = w.judgment ?? { conclusion: "", candidates: [], reasons: ["判断尚未完成，请重新更新"], support: [] };
      let partial = !w.judgment;
      for (const intent of prioritize(ctx, summary, judgment, busy)) {
        if (!needsPreview(intent.proposal)) {
          previews.push(intent.proposal);
          continue;
        }
        try {
          previews.push(await this.cached(w, intent.proposal.id, draftRequest(ctx, summary, intent),
            raw => validateDraft(ctx, intent, raw)));
        } catch (error) {
          partial = true;
          this.problem("S4", ctx, error);
          previews.push(intent.proposal);
        }
      }
      await this.authorize("S4");
      try { this.docs.publish(this.grant, ctx, w.revision, w.basis, summary, judgment, previews, partial); }
      catch (error) { this.problem("S4", ctx, error); }
    }
  }

  async execute() {
    try {
      this.services.progress(this.journal.assert(this.grant));
      const advance = (stage: CoreStage) => this.services.progress(this.journal.advance(this.grant, stage));
      await this.read();
      advance("S1");
      await this.extract();
      advance("S2");
      const work = await this.relate();
      advance("S3");
      await this.decide(work);
      advance("S4");
      await this.preview(work);
      return this.journal.finish(this.grant, this.issues);
    } catch (error) {
      return this.journal.finish(this.grant, [...this.issues, readableError(error)], true);
    }
  }
}

function retryable(reason: string) {
  return !/已取消|超时|限额|上限|授权|无法核实响应模型|版本失效|已编辑|HTTP (?:40[0134]|429)|aborted|timed out/i.test(reason);
}
