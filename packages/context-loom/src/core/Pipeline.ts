import { reviewOverviews } from "./OverviewReview.js";
import { orderForPreparation } from "./DutyTiming.js";
import { reviewLibrary, type Review } from "./LibraryReview.js";
import { invalidateContexts } from "./LibraryLinks.js";
import { persistLibrary } from "./LibraryWriter.js";
import { clearDuties, stageDuties } from "./Duties.js";
import { recheckMatter } from "./MatterRecheck.js";
import { reviewHint, reviewInput, reviewLookbacks, type LookbackRecord } from "./Lookback.js";
import { reasoningEngine } from "./ModelScope.js";
import type { CoreCall, CoreProposal, CoreStage } from "../../../shared/src/LoomCoreTypes.js";
import { formatUserFacingLoomIssue } from "../../../shared/src/LoomIssueFormatter.js";
import {
  check,
  date,
  type Grant,
  hash,
  iso,
  key,
  matchesReportedModel,
  type ModelResponse,
  readableError,
  type Request,
  type Services,
} from "./Contracts.js";
import { eventDigest, readResource, routeKey, runLanes, selectedForRun } from "./ReadPlan.js";
import { extractionWaves } from "./ExtractionOrder.js";
import { mixedHeads } from "./WindowAging.js";
import { memoryRequest } from "./Memory.js";
import { needsSentCheck } from "./Obligations.js";
import { Documents } from "./Documents.js";
import { acceptBlocks, batches, extractRequest, responsible } from "./Evidence.js";
import type { Journal } from "./Journal.js";
import {
  draftRequest,
  needsPreview,
  prioritize,
  sanitizeModelDraftOutput,
  validateDraft,
} from "./Preview.js";
import {
  type Analysis,
  analyze,
  analyzeRequest,
  checkedAnalysis,
  type Context,
  disposition,
  type Judgment,
  judge,
  judgeRequest,
} from "./Reasoning.js";
import { extractStructuredJson } from "@veloom/shared/LlmResilience.js";
import {
  isHighThoughtLevel,
  isSplittableBatchError,
  MAX_PROMPT_INPUT_CHARS,
  MEMORY_CORRECTION_HEADROOM_CHARS,
  MIN_COMPACT_INPUT_CHARS,
} from "./PromptBudget.js";

interface Work {
  ctx: Context;
  basis: string;
  revision: number;
  summary: Analysis;
  judgment?: Judgment;
}

const MAX_ATTEMPTS = 2;
export const PIPELINE_MAX_CALLS = 40;
const MAX_CALLS = PIPELINE_MAX_CALLS;
const MAX_PAGES = 15;
const TIMEOUT_MS = 360000;
const HIGH_THOUGHT_S1_MAX_BLOCKS = 2;
const HIGH_THOUGHT_S1_MAX_CHARS = 1800;
const SOFT_LEASE_BUFFER_MS = 45000;
const SOFT_LEASE_ISSUE = "达到本轮时间上限，已保存当前进度，更新时继续";

function parse(text: string) {
  const content = text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, "$1");
  if (content.startsWith("{") && content.endsWith("}")) {
    try {
      return JSON.parse(content);
    } catch {
      // Fall through to structural extractor for trailing commas or embedded fences.
    }
  }
  const extracted = extractStructuredJson<unknown>(content);
  if (extracted.ok) {
    check(
      extracted.value !== null && typeof extracted.value === "object" && !Array.isArray(extracted.value),
      "模型没有返回完整对象"
    );
    return extracted.value;
  }
  check(content.includes("{") && content.includes("}"), "模型没有返回完整对象");
  throw new Error("模型返回了无效 JSON");
}

export class Pipeline {
  readonly docs: Documents;
  private count = 0;
  private reviews: LookbackRecord[] = [];
  private comparisons: Review[] = [];
  private readonly priority = new Set<string>();
  private readonly issues: string[] = [];
  constructor(
    readonly journal: Journal,
    readonly grant: Grant,
    readonly services: Services,
    readonly signal: AbortSignal
  ) {
    this.docs = new Documents(journal, grant.recheck ? grant.asOf : undefined);
  }

  private hasSoftLeaseExpired(): boolean {
    return !this.grant.recheck && this.grant.expires - this.journal.now() <= SOFT_LEASE_BUFFER_MS;
  }

  private recordSoftLeasePause(): boolean {
    if (!this.hasSoftLeaseExpired()) return false;
    if (!this.issues.includes(SOFT_LEASE_ISSUE)) {
      this.issues.push(SOFT_LEASE_ISSUE);
    }
    return true;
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

  private async ask<T>(
    request: Request,
    attempt: number,
    reason: string,
    validate: (value: unknown) => T,
    current?: () => void
  ) {
    const { grant, journal } = this;
    const stage = request.stage;
    check(this.count < MAX_CALLS, "达到本轮调用上限，其余判断留待继续");
    check(request.input.length <= MAX_PROMPT_INPUT_CHARS, "本次材料超出单次处理范围，尚未处理");
    await this.authorize(stage);
    const callTimeout = AbortSignal.timeout(Math.min(TIMEOUT_MS, Math.max(1, grant.expires - journal.now())));
    const timed = AbortSignal.any([this.signal, callTimeout]);
    const started = Date.now();
    let answer: ModelResponse | undefined;
    const corrected = reason
      ? {
          ...request,
          system:
            request.system + "\n上次结果校验失败，请按当前输入从头返回完整结果，注意修正以下问题。" + reason,
        }
      : request;
    corrected.hash = hash(stage, corrected.system, corrected.input);
    const reader = stage === "S1" && request.source ? grant.readers?.[request.source] : undefined;
    const entry: CoreCall = {
      source: request.source,
      provider: reader?.provider ?? grant.provider,
      stage,
      model: reader?.model ?? grant.model,
      reported: "",
      inputHash: hash(corrected.system, corrected.input),
      elapsedMs: 0,
      attempt,
    };
    // A check may yield to an edit or a scope change. Revalidate immediately before
    // each dispatch, even when retrying a malformed answer with the same input.
    current?.();
    // A refused reservation never reached the provider. Only log actual dispatches.
    check(this.count < (stage === "S1" ? MAX_CALLS / 2 : MAX_CALLS), "已达本轮调用上限");
    this.count++;
    try {
      answer = await this.services.infer(corrected, timed);
      entry.reported = answer.reported;
      entry.tokens = answer.tokens;
      timed.throwIfAborted();
      await this.authorize(stage);
      check(matchesReportedModel(entry.model, answer.reported), "无法核实响应模型，已保留断点");
      check(!answer.rejected, answer.rejected || "模型输出不完整");
      return validate(parse(answer.text));
    } catch (e) {
      if (!this.signal.aborted && callTimeout.aborted) {
        const timeoutErr = new Error("模型单次响应超时，已保留当前断点");
        entry.error = timeoutErr.message;
        throw timeoutErr;
      }
      entry.error = readableError(e);
      throw e;
    } finally {
      entry.elapsedMs = Date.now() - started;
      if (!this.signal.aborted && journal.latest()?.status === "running" && journal.now() <= grant.expires) {
        this.services.progress(journal.call(grant, entry));
      }
    }
  }

  private async cached<T>(
    work: Pick<Work, "ctx" | "revision">,
    subject: string,
    request: Request,
    validate: (json: unknown, isFinalAttempt: boolean) => T,
    reuse?: (prior: T) => T | undefined,
    compact?: (maxChars: number) => Request
  ) {
    const { db } = this.journal;
    const factSignature = work.ctx.matter.facts.map((f) => [
      f.view.id,
      f.original.id,
      f.original.source,
      f.original.account,
      f.original.locator,
    ]);
    const engine = reasoningEngine(
      db.auth,
      work.ctx.matter.facts.map((f) => f.original.source)
    );
    const computeDigest = (req: Request) => hash(this.grant.model, engine, req.hash, factSignature);

    let activeRequest = memoryRequest(work.ctx.memory, request);
    this.guard(activeRequest.stage);
    this.docs.guard(work.ctx, work.revision);
    let digest = computeDigest(activeRequest);
    const previous = db.cached<T>(activeRequest.stage, subject, digest);
    if (previous) {
      const accepted = reuse ? reuse(previous) : previous;
      if (accepted) return accepted;
    }
    let reason = "";
    let shrinkSteps = 0;
    const maxShrinkSteps = 2;
    for (let i = 1; i <= MAX_ATTEMPTS + shrinkSteps; i++) {
      const isFinalAttempt = i >= MAX_ATTEMPTS + shrinkSteps;
      try {
        return await this.ask(
          activeRequest,
          i,
          reason,
          (json) => {
            const accepted = validate(json, isFinalAttempt);
            return db.tx(() => {
              this.guard(activeRequest.stage);
              this.docs.guard(work.ctx, work.revision);
              db.remember(activeRequest.stage, subject, digest, accepted);
              return accepted;
            });
          },
          () => {
            this.guard(activeRequest.stage);
            this.docs.guard(work.ctx, work.revision);
            if (this.grant.recheck) recheckMatter(this.journal, this.grant.recheck, iso(this.journal.now()));
          }
        );
      } catch (e) {
        reason = readableError(e);
        if (compact && shrinkSteps < maxShrinkSteps && isSplittableBatchError(reason)) {
          const nextBudget = Math.max(MIN_COMPACT_INPUT_CHARS, Math.floor(activeRequest.input.length * 0.5));
          if (nextBudget < activeRequest.input.length) {
            const shrunk = memoryRequest(
              work.ctx.memory,
              compact(nextBudget),
              Math.max(MAX_PROMPT_INPUT_CHARS, nextBudget + MEMORY_CORRECTION_HEADROOM_CHARS)
            );
            if (shrunk.input.length < activeRequest.input.length) {
              activeRequest = shrunk;
              digest = computeDigest(activeRequest);
              const cachedShrunk = db.cached<T>(activeRequest.stage, subject, digest);
              if (cachedShrunk) {
                const accepted = reuse ? reuse(cachedShrunk) : cachedShrunk;
                if (accepted) return accepted;
              }
              shrinkSteps += 1;
              reason = "";
              continue;
            }
          }
        }
        if (!retryable(reason)) break;
      }
    }
    throw new Error(reason);
  }

  private async read() {
    const bindings = this.journal.db.auth.bindings.filter((b) => selectedForRun(this.grant, b.source));
    await runLanes(bindings, readResource, this.signal, async (binding) => {
      await this.authorize("S0");
      let cursor = "",
        received = false;
      const seen = new Set<string>();
      let pages = 0,
        total = 0;
      const deadline = Math.max(1, Math.min(90000, this.grant.expires - this.journal.now()));
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(deadline)]);
      const part = (state: "running" | "complete" | "partial" | "failed") =>
        this.services.progress(this.journal.sourceProgress(this.grant, binding.source, state, total));
      part("running");
      try {
        // Always re-list membership. A positional cursor alone can miss an item inserted ahead of it.
        const known = this.journal.index(this.grant, binding.source);
        const priority = this.grant.priority?.[binding.source];
        const stream = this.services.read(binding, {
          cursor,
          until: this.grant.asOf,
          signal,
          known,
          priority,
        });
        for await (const page of stream) {
          signal.throwIfAborted();
          check(page.source === binding.source && (!received || cursor), "收到错误来源或重复的末页");
          await this.authorize("S0");
          check(++total <= 512, "该来源分页超出范围，稍后继续");
          const s0Calls = page.calls;
          if (s0Calls?.length) {
            delete page.calls;
            for (const call of s0Calls) {
              this.count++;
              this.services.progress(this.journal.call(this.grant, { ...call, stage: "S0" }));
            }
            check(this.count <= MAX_CALLS, "达到本轮调用上限，其余判断留待继续");
          }
          this.journal.receive(this.grant, page, seen, cursor);
          if (priority?.length) {
            for (const id of page.priority ?? []) if (seen.has(id)) this.priority.add(id);
            // Direct capture/chat hints use a different, host-issued identity than listed feeds.
            if (binding.category === "capture" || binding.category === "chat")
              for (const item of page.items) {
                const hint = eventDigest(
                  binding.source,
                  key(binding.category, item.object),
                  key(binding.source, item.object)
                );
                const id = key(binding.source, binding.fingerprint, item.object, item.version);
                if (priority.includes(hint) && seen.has(id)) this.priority.add(id);
              }
          }
          received = true;
          if (page.gaps.length) this.issues.push(binding.label + " · " + page.gaps[0]);
          cursor = page.next;
          if (page.items.length && ++pages >= MAX_PAGES && cursor) break;
        }
        check(received, "没有实际读取凭证");
        check(!cursor, "尚有未读取的分页");
        part(
          this.journal.coverage().find((c) => c.source === binding.source)?.status === "complete"
            ? "complete"
            : "partial"
        );
      } catch (error) {
        this.guard("S0");
        const message = readableError(error);
        this.journal.gap(this.grant, binding.source, message);
        this.issues.push(binding.label + " · " + message);
        part(received ? "partial" : "failed");
      }
    });
  }

  private async extract() {
    const queue = batches(this.journal.db, this.grant.asOf, Math.floor(MAX_CALLS / 2) + 1, [
      ...this.priority,
    ]);
    const sourceBatchCap = new Map<string, number>();
    const processGroup = async (initialGroup: (typeof queue)[number]) => {
      const source = initialGroup[0].evidence.source;
      const readerThought = this.grant.readers?.[source]?.thoughtLevel ?? this.grant.thoughtLevel;
      const cap = sourceBatchCap.get(source);
      const pendingGroups: Array<(typeof queue)[number]> = [];
      if (cap && cap < initialGroup.length) {
        for (let offset = 0; offset < initialGroup.length; offset += cap) {
          pendingGroups.push(initialGroup.slice(offset, offset + cap));
        }
      } else if (
        isHighThoughtLevel(readerThought) &&
        initialGroup.length > 1 &&
        initialGroup.reduce((sum, item) => sum + item.content.length, 0) > HIGH_THOUGHT_S1_MAX_CHARS
      ) {
        let bucket: (typeof queue)[number] = [];
        let bucketChars = 0;
        for (const item of initialGroup) {
          if (
            bucket.length > 0 &&
            (bucket.length >= HIGH_THOUGHT_S1_MAX_BLOCKS ||
              bucketChars + item.content.length > HIGH_THOUGHT_S1_MAX_CHARS)
          ) {
            pendingGroups.push(bucket);
            bucket = [];
            bucketChars = 0;
          }
          bucket.push(item);
          bucketChars += item.content.length;
        }
        if (bucket.length) pendingGroups.push(bucket);
      } else {
        pendingGroups.push(initialGroup);
      }
      while (pendingGroups.length) {
        if (this.recordSoftLeasePause()) return;
        if (this.count >= Math.floor(MAX_CALLS / 2)) {
          this.issues.push("已达本轮归纳限额，保留未处理的材料块，更新时继续");
          return;
        }
        let group = pendingGroups.shift()!;
        this.guard("S1");
        let reason = "";
        let splitHandled = false;
        for (let i = 1; group.length && i <= MAX_ATTEMPTS && this.count < Math.floor(MAX_CALLS / 2); i++) {
          const request = { ...extractRequest(group, this.grant.asOf), source };
          try {
            await this.ask(request, i, reason, (json) => {
              const result = acceptBlocks(this.journal, this.grant, group, json, request.hash);
              group = result.pending;
              check(!group.length, result.error);
            });
          } catch (error) {
            reason = readableError(error);
            if (group.length > 1 && isSplittableBatchError(reason)) {
              const mid = Math.ceil(group.length / 2);
              const prevCap = sourceBatchCap.get(source);
              sourceBatchCap.set(source, prevCap ? Math.min(prevCap, mid) : mid);
              pendingGroups.unshift(group.slice(0, mid), group.slice(mid));
              splitHandled = true;
              break;
            }
            if (!retryable(reason)) break;
          }
        }
        if (splitHandled) continue;
        if (group.length) {
          this.issues.push("S1 · " + group.length + " 块尚未归纳 · " + reason);
          // Put repeatedly bad blocks behind fresh material on the next pass.
          const { db } = this.journal;
          db.tx(() => {
            this.guard("S1");
            for (const b of group)
              db.run(
                "UPDATE blocks SET attempted=? WHERE id=? AND result IS NULL",
                this.grant.generation,
                b.id
              );
          });
        }
      }
    };
    for (const wave of extractionWaves(queue, this.grant.asOf)) {
      await runLanes(
        wave,
        (group) => routeKey(this.grant, group[0].evidence.source),
        this.signal,
        processGroup
      );
    }
    this.issues.push(
      ...(await reviewOverviews(
        this.journal,
        this.grant,
        Math.floor(MAX_CALLS / 2) - this.count,
        (request, validate) => this.ask(request, 1, "", validate)
      ))
    );
  }

  private async author<T>(
    id: string,
    request: Request,
    verify: (raw: unknown) => T,
    guard: () => void,
    splittable = false
  ) {
    const { db } = this.journal;
    const fingerprint = hash(this.grant.model, db.auth.engine, request.hash);
    guard();
    const cached = db.verifiedCache("author", id, fingerprint, verify);
    if (cached) return cached;
    return this.verifiedRequest(
      request,
      (raw) => {
        const result = verify(raw);
        db.tx(() => {
          guard();
          db.remember("author", id, fingerprint, raw);
        });
        return result;
      },
      guard,
      splittable
    );
  }

  private async verifiedRequest<T>(
    request: Request,
    verify: (raw: unknown) => T,
    guard: () => void,
    splittable = false
  ) {
    let reason = "";
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      try {
        return await this.ask(
          request,
          i,
          reason,
          (raw) => {
            guard();
            return verify(raw);
          },
          guard
        );
      } catch (error) {
        reason = readableError(error);
        if ((splittable && isSplittableBatchError(reason)) || !retryable(reason)) break;
      }
    }
    throw new Error(reason);
  }

  private async relate() {
    const { grant, journal } = this;
    const affected =
      !grant.recheck && grant.focus
        ? new Set(
            journal.db.sql
              .prepare(
                "SELECT DISTINCT matter FROM dependencies JOIN originals ON originals.id=origin WHERE source IN (SELECT value FROM json_each(?))"
              )
              .all(JSON.stringify(grant.focus))
              .map((r) => String(r.matter))
          )
        : undefined;
    const aged = affected && mixedHeads(journal.db, grant.asOf);
    const saved = grant.recheck
      ? { grouped: [recheckMatter(journal, grant.recheck, grant.asOf)], pending: new Set<string>() }
      : await persistLibrary(journal, grant, this.issues, this.author.bind(this));
    const grouped = saved.grouped.filter(
      (m) =>
        !affected ||
        affected.has(m.id) ||
        aged?.has(m.id) ||
        m.facts.some((f) => selectedForRun(grant, f.original.source))
    );
    const recent = (m: (typeof grouped)[number]) => Math.max(...m.facts.map((f) => date(f.original.when)));
    // A few permanently bad matters must not use up every subsequent run. Only a stable key and the
    // generation are retained, never a copy of the input. A different scope clears the retry queue.
    const attempts = new Map(
      journal.db.sql
        .prepare("SELECT subject,generation FROM work WHERE stage='retry'")
        .all()
        .map((row) => [String(row.subject), Number(row.generation)])
    );
    grouped.sort(
      (a, b) =>
        (attempts.get(a.id) ?? 0) - (attempts.get(b.id) ?? 0) ||
        recent(b) - recent(a) ||
        a.id.localeCompare(b.id)
    );
    const work: Work[] = [];
    if (!grant.recheck)
      this.docs.retireAbsent(grant, new Set([...saved.pending, ...grouped.map((m) => m.id)]), affected);
    if (!grant.recheck && this.services.lookback) {
      this.reviews = await reviewLookbacks(
        journal,
        grant,
        this.services,
        this.signal,
        grouped.map(reviewInput)
      );
    }
    for (const input of grouped) {
      if (this.recordSoftLeasePause()) break;
      try {
        // The facts and sent-folder coverage are still as of the original read.
        // Only the owner's corrections and decisions are newer.
        const ctx = this.docs.context(input, grant.recheck?.readAt ?? grant.asOf);
        const { matter } = ctx;
        ctx.historyCheck = reviewHint(journal, matter, date(grant.asOf), this.reviews);
        const engine = reasoningEngine(
          journal.db.auth,
          matter.facts.map((f) => f.original.source)
        );
        const signature = (retained = false) =>
          hash(
            grant.model,
            engine,
            ctx.me.name,
            ctx.me.role,
            ctx.me.rules,
            ctx.documentRefs,
            "memory-body-v3",
            ctx.backupHistory,
            ctx.rulings,
            ctx.notes,
            ...(ctx.historyCheck ? [ctx.historyCheck] : []),
            ...(ctx.memory ? [ctx.memory.digest] : []),
            matter.facts.map((f) => {
              const unchecked = responsible(f, ctx.me) && needsSentCheck(ctx, f);
              // The old receipt can explain a *previous* decision. It never certifies a new judgment.
              const previous =
                retained &&
                unchecked &&
                ctx.coverage.find(
                  (c) =>
                    c.retained &&
                    c.source === "sent:" + f.original.source.slice(5) &&
                    c.status === "complete" &&
                    !c.gaps.length &&
                    !c.next &&
                    c.processed === c.blocks &&
                    c.until <= ctx.at &&
                    c.until >= f.original.when &&
                    c.from <= f.original.when
                );
              return [{ ...f.view, positions: [] }, disposition(f, ctx.at), unchecked && !previous];
            })
          );
        const basis = signature();
        const prior = grant.focus && this.docs.current(matter.id);
        const unchanged =
          prior && prior.state === "current" && prior.basis !== basis && prior.basis === signature(true);
        const revision = this.docs.begin(grant, matter, unchanged ? String(prior.basis) : basis);
        if (revision === null) continue;
        // Start fewer new matters if doing so would consume all remaining judgment and preview calls.
        if (this.count + (work.length + 1) * 2 >= MAX_CALLS) {
          this.issues.push("已达本轮关联限额，尚有事项待判断");
          continue;
        }
        try {
          const request = analyzeRequest(ctx);
          const summary = await this.cached(
            { ctx, revision },
            matter.id,
            request,
            (value) => analyze(ctx, value),
            (previous) => checkedAnalysis(ctx, previous),
            (maxChars) => analyzeRequest(ctx, maxChars)
          );
          work.push({ ctx, revision, summary, basis });
        } catch (error) {
          this.problem("S2", ctx, error);
        }
      } catch (error) {
        this.guard("S2");
        this.issues.push(["S2", input.topic, readableError(error)].join(" · "));
        journal.db.tx(() => {
          invalidateContexts(journal, [input.id]);
          journal.db.remember("retry", input.id, "", true);
        });
      }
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
      if (this.recordSoftLeasePause()) break;
      const { ctx, summary } = w;
      try {
        w.judgment = await this.cached(
          w,
          ctx.matter.id,
          judgeRequest(ctx, summary),
          (value, isFinalAttempt) => judge(ctx, summary, value, isFinalAttempt),
          undefined,
          (maxChars) => judgeRequest(ctx, summary, maxChars)
        );
      } catch (error) {
        this.problem("S3", ctx, error);
      }
    }
  }

  private async preview(work: Work[]) {
    const urgent = work.flatMap((w) =>
      w.judgment ? prioritize(w.ctx, w.summary, w.judgment).map((i) => i.proposal) : []
    );
    const busy =
      new Set(
        [...urgent, ...this.docs.list().flatMap((d) => d.proposals)]
          .filter((p) => p.priority === "critical")
          .map((p) => p.taskId ?? p.id)
      ).size >= 3;
    for (const w of orderForPreparation(work)) {
      const { ctx, summary } = w;
      const previews: CoreProposal[] = [];
      const judgment: Judgment = w.judgment ?? {
        conclusion: "",
        candidates: [],
        reasons: ["判断尚未完成，请重新更新"],
        support: [],
      };
      let partial = !w.judgment;
      const intents = prioritize(ctx, summary, judgment, busy);
      if (w.judgment) {
        try {
          this.journal.db.tx(() => {
            this.guard("S4");
            this.docs.guard(ctx, w.revision);
            stageDuties(
              this.journal.db,
              ctx,
              w.basis,
              intents.map((i) => i.proposal),
              summary
            );
          });
        } catch (error) {
          this.problem("S4", ctx, error);
          continue;
        }
      }
      for (const intent of intents) {
        if (!needsPreview(intent.proposal)) {
          previews.push(intent.proposal);
          continue;
        }
        if (this.recordSoftLeasePause()) {
          partial = true;
          previews.push(intent.proposal);
          continue;
        }
        try {
          const draftSummary = ctx.historyCheck?.reference ? { ...summary, summary: "" } : summary;
          previews.push(
            await this.cached(
              w,
              intent.proposal.id,
              draftRequest(ctx, draftSummary, intent),
              (raw) =>
                validateDraft(ctx, intent, sanitizeModelDraftOutput(raw, intent.proposal.kind), summary),
              (prior) =>
                prior.id === intent.proposal.id && prior.state === "preview" && prior.body && !prior.edited
                  ? {
                      ...intent.proposal,
                      state: "preview" as const,
                      body: prior.body,
                      risk: [
                        ...new Set(
                          [intent.proposal.risk, prior.risk].flatMap((v) => v.split("。")).filter(Boolean)
                        ),
                      ].join("。"),
                    }
                  : undefined
            )
          );
        } catch (error) {
          partial = true;
          this.problem("S4", ctx, error);
          previews.push(intent.proposal);
        }
      }
      await this.authorize("S4");
      if (this.grant.recheck) {
        if (partial) continue;
        recheckMatter(this.journal, this.grant.recheck, iso(this.journal.now()));
      }
      try {
        this.docs.publish(this.grant, ctx, w.revision, w.basis, summary, judgment, previews, partial);
      } catch (error) {
        // A model draft failure leaves the registered task intact. A rejected publication
        // transaction has no verified head. Never project the failed transaction as a ready task.
        this.journal.db.tx(() => clearDuties(this.journal.db, ctx.matter.id));
        this.problem("S4", ctx, error);
      }
    }
  }

  async execute() {
    try {
      this.services.progress(this.journal.assert(this.grant));
      const advance = (stage: CoreStage) => this.services.progress(this.journal.advance(this.grant, stage));
      let readIssues = 0;
      if (this.grant.recheck) await this.authorize("S2");
      else {
        await this.read();
        readIssues = this.issues.length;
        advance("S1");
        await this.extract();
        advance("S2");
      }
      const work = await this.relate();
      // Keep comparison work behind direct obligations. Reserve dispatches for
      // the outstanding judgments and drafts, including a correction attempt.
      const spare = MAX_CALLS - this.count - work.length * 4;
      if (!this.grant.recheck && spare >= 2 && this.issues.length === 0 && !this.hasSoftLeaseExpired()) {
        try {
          this.comparisons = await reviewLibrary(
            this.journal,
            this.grant,
            (request, verify, guard) => this.verifiedRequest(request, verify, guard),
            Math.min(2, Math.floor(spare / 2)),
            (error) => {
              this.guard("S2");
              const reason = readableError(error);
              this.issues.push("跨篇核对 · " + reason);
              return retryable(reason);
            }
          );
        } catch (error) {
          this.guard("S2");
          this.issues.push("跨篇核对 · " + readableError(error));
        }
      }
      advance("S3");
      await this.decide(work);
      advance("S4");
      await this.preview(work);
      return this.journal.finish(
        this.grant,
        this.issues.map(formatUserFacingLoomIssue),
        false,
        this.reviews,
        readIssues,
        this.comparisons
      );
    } catch (error) {
      return this.journal.finish(
        this.grant,
        [...this.issues, readableError(error)].map(formatUserFacingLoomIssue),
        true
      );
    }
  }
}

function retryable(reason: string) {
  if (reason.includes("超出单次处理范围")) return false;
  return !/已取消|超时|限额|上限|授权|无法核实响应模型|版本失效|已编辑|HTTP (?:40[0134]|429)|aborted|timed out/i.test(
    reason
  );
}
