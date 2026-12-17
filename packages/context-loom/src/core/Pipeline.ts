import type { CoreCall, CoreStage, LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { extractStructuredJson } from "../../../shared/src/LlmResilience.js";
import { formatUserFacingLoomIssue } from "../../../shared/src/LoomIssueFormatter.js";
import {
  authorityMap,
  check,
  hash,
  iso,
  key,
  matchesReportedModel,
  PIPELINE_MAX_CALLS,
  readableError,
  type Grant,
  type ModelResponse,
  type Request,
  type Services,
} from "./Contracts.js";
import { Documents } from "./Documents.js";
import type { Journal } from "./Journal.js";
import { projectDocument, readableHeads } from "./LibraryStorage.js";
import { recheckMatter } from "./MatterRecheck.js";
import { activeOwnerPreferences } from "./Memory.js";
import { loadProposalUserStates } from "./NativeActionState.js";
import { buildReasoningRequest, validateReasoningOutput } from "./NativeReasoning.js";
import {
  loadActionFeedbackForReasoning,
  partitionReasoningClusters,
  selectDirtyReasoningScope,
} from "./NativeScale.js";
import {
  commitReasoningResult,
  commitSynthesisBatch,
  finalizeReasoningScope,
  loadExistingDocDigests,
  loadStage1Hints,
  pruneRetiredDocuments,
} from "./NativeStore.js";
import {
  buildSynthesisBatches,
  buildSynthesisRequest,
  SYNTHESIS_SCHEMA_VERSION,
  validateSynthesisOutput,
  type SynthesisBatch,
} from "./NativeSynthesis.js";
import { isSplittableBatchError, MAX_PROMPT_INPUT_CHARS, MIN_COMPACT_INPUT_CHARS } from "./PromptBudget.js";
import {
  eventDigest,
  readResource,
  routeConcurrency,
  routeKey,
  runLanes,
  selectedForRun,
} from "./ReadPlan.js";

const MAX_ATTEMPTS = 2;
export { PIPELINE_MAX_CALLS };
const MAX_CALLS = PIPELINE_MAX_CALLS;
const MAX_PAGES = 15;
const SOFT_LEASE_BUFFER_MS = 45000;
const SOFT_LEASE_ISSUE = "达到本轮时间上限，已保存当前进度，更新时继续";

const NON_RETRYABLE_HINTS = [
  "超出单次处理范围",
  "已取消",
  "超时",
  "限额",
  "上限",
  "授权",
  "无法核实响应模型",
  "版本失效",
  "已编辑",
  "aborted",
  "timed out",
];

function retryable(reason: string): boolean {
  const lower = reason.toLowerCase();
  if (NON_RETRYABLE_HINTS.some((hint) => lower.includes(hint))) return false;
  if (/HTTP (?:40[0134]|429)/i.test(reason)) return false;
  return true;
}

function parseJsonObject(text: string): unknown {
  const content = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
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
    return (
      !this.grant.recheck &&
      this.journal.leaseExpires(this.grant) - this.journal.now() <= SOFT_LEASE_BUFFER_MS
    );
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
  ): Promise<T> {
    const { grant, journal } = this;
    const stage = request.stage;
    check(this.count < MAX_CALLS, "达到本轮调用上限，其余判断留待继续");
    check(request.input.length <= MAX_PROMPT_INPUT_CHARS, "本次材料超出单次处理范围，尚未处理");
    await this.authorize(stage);
    const started = Date.now();
    let answer: ModelResponse | undefined;
    const corrected = reason
      ? {
          ...request,
          system:
            request.system +
            "\n上次结果校验失败，请按当前输入重新返回完整合法 JSON，注意修正以下问题：" +
            reason,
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
    current?.();
    check(this.count < (stage === "S1" ? MAX_CALLS / 2 : MAX_CALLS), "已达本轮调用上限");
    this.count++;
    const activeId = key("call", stage, String(this.count), String(attempt), entry.inputHash);
    if (
      !this.signal.aborted &&
      journal.latest()?.status === "running" &&
      journal.now() <= journal.leaseExpires(grant)
    ) {
      this.services.progress(
        journal.callStart(grant, {
          id: activeId,
          stage,
          model: entry.model,
          attempt,
          ...(entry.source ? { source: entry.source } : {}),
        })
      );
    }
    // Only bound by the rolling anti-stall crash-recovery lease and user cancellation;
    // stream-level idle timeouts inside CoreModel/CoreAcpModel catch hung connections.
    const leaseTimeout = AbortSignal.timeout(Math.max(1, journal.leaseExpires(grant) - journal.now()));
    const timed = AbortSignal.any([this.signal, leaseTimeout]);
    try {
      answer = await this.services.infer(corrected, timed);
      entry.reported = answer.reported;
      entry.tokens = answer.tokens;
      timed.throwIfAborted();
      await this.authorize(stage);
      check(matchesReportedModel(entry.model, answer.reported), "无法核实响应模型，已保留断点");
      check(!answer.rejected, answer.rejected || "模型输出不完整");
      return validate(parseJsonObject(answer.text));
    } catch (e) {
      if (!this.signal.aborted && leaseTimeout.aborted) {
        const timeoutErr = new Error("模型单次响应超时，已保留当前断点");
        entry.error = timeoutErr.message;
        throw timeoutErr;
      }
      entry.error = readableError(e);
      throw e;
    } finally {
      entry.elapsedMs = Date.now() - started;
      if (
        !this.signal.aborted &&
        journal.latest()?.status === "running" &&
        journal.now() <= journal.leaseExpires(grant)
      ) {
        this.services.progress(journal.call(grant, entry, activeId));
      }
    }
  }

  private async read() {
    const bindings = this.journal.db.auth.bindings.filter((b) => selectedForRun(this.grant, b.source));
    await runLanes(bindings, readResource, this.signal, async (binding) => {
      await this.authorize("S0");
      let cursor = "";
      let received = false;
      const seen = new Set<string>();
      let pages = 0;
      let total = 0;
      const signal = this.signal;
      const part = (state: "running" | "complete" | "partial" | "failed") =>
        this.services.progress(this.journal.sourceProgress(this.grant, binding.source, state, total));
      part("running");
      try {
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
            if (binding.category === "capture" || binding.category === "chat") {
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
          }
          received = true;
          if (page.gaps.length) this.issues.push(binding.label + " · " + page.gaps[0]);
          cursor = page.next;
          if (page.items.length && ++pages >= MAX_PAGES && cursor) break;
        }
        check(received, "没有实际读取凭证");
        check(!cursor, "尚有未读取的分页");
        const cov = this.journal.coverage().find((c) => c.source === binding.source);
        const complete = cov?.status === "complete";
        if (!complete) {
          const gapNote = cov?.gaps[0] || "覆盖范围尚有缺口";
          const line = binding.label + " · " + gapNote;
          if (!this.issues.includes(line)) this.issues.push(line);
        }
        part(complete ? "complete" : "partial");
      } catch (error) {
        this.guard("S0");
        const message = readableError(error);
        this.journal.gap(this.grant, binding.source, message);
        this.issues.push(binding.label + " · " + message);
        part(received ? "partial" : "failed");
      }
    });
  }

  private async synthesize() {
    const { db } = this.journal;
    const storedS1Version = db.get<string>(
      "SELECT value AS data FROM meta WHERE id=?",
      "native_s1_schema_version"
    );
    if (!this.grant.recheck && storedS1Version !== SYNTHESIS_SCHEMA_VERSION) {
      db.tx(() => {
        this.guard("S1");
        db.run(
          `UPDATE blocks SET result=NULL,attempted=0
           WHERE result IS NOT NULL
             AND json_extract(result,'$.claims')='[]'
             AND coalesce(json_extract(result,'$.schemaVersion'),'')!=?`,
          SYNTHESIS_SCHEMA_VERSION
        );
        db.set("native_s1_schema_version", SYNTHESIS_SCHEMA_VERSION);
      });
    }
    const s1Ceiling = Math.floor(MAX_CALLS / 2);
    const initialBatches = buildSynthesisBatches(db, this.grant, s1Ceiling + 1, [...this.priority]);
    if (!initialBatches.length) return;

    const allowed = authorityMap(db.auth.bindings);
    const sourceBatchCap = new Map<string, number>();

    const processBatch = async (initialBatch: SynthesisBatch) => {
      const source = initialBatch.source;
      const scope = allowed.get(source);
      if (!scope) return;

      const cap = sourceBatchCap.get(source);
      const pending: SynthesisBatch[] = [];
      if (cap && cap < initialBatch.items.length) {
        for (let offset = 0; offset < initialBatch.items.length; offset += cap) {
          pending.push({
            source: initialBatch.source,
            domain: initialBatch.domain,
            items: initialBatch.items.slice(offset, offset + cap),
          });
        }
      } else {
        pending.push(initialBatch);
      }

      while (pending.length > 0) {
        if (this.recordSoftLeasePause()) return;
        if (this.count >= s1Ceiling) {
          const limitMsg = "已达本轮归纳限额，保留未处理的材料，更新时继续";
          if (!this.issues.includes(limitMsg)) this.issues.push(limitMsg);
          return;
        }
        const batch = pending.shift()!;
        this.guard("S1");
        let reason = "";
        let done = false;
        let splitHandled = false;

        for (let attempt = 1; attempt <= MAX_ATTEMPTS && this.count < s1Ceiling; attempt += 1) {
          const existingDocs = loadExistingDocDigests(db, scope, batch.domain);
          const built = buildSynthesisRequest(batch, existingDocs, this.grant.asOf);
          try {
            await this.ask(built.request, attempt, reason, (raw) => {
              const validated = validateSynthesisOutput(raw, built.originMap);
              commitSynthesisBatch(
                this.journal,
                this.grant,
                batch,
                validated,
                built.originMap,
                built.docMap,
                built.paragraphMap,
                built.request.hash
              );
            });
            done = true;
            break;
          } catch (error) {
            reason = readableError(error);
            if (batch.items.length > 1 && isSplittableBatchError(reason)) {
              const mid = Math.ceil(batch.items.length / 2);
              const prevCap = sourceBatchCap.get(source);
              sourceBatchCap.set(source, prevCap ? Math.min(prevCap, mid) : mid);
              pending.unshift(
                { source: batch.source, domain: batch.domain, items: batch.items.slice(0, mid) },
                { source: batch.source, domain: batch.domain, items: batch.items.slice(mid) }
              );
              splitHandled = true;
              break;
            }
            if (!retryable(reason)) break;
          }
        }
        if (splitHandled || done) continue;
        const blockCount = batch.items.reduce((sum, item) => sum + item.blockIds.length, 0);
        this.issues.push(`S1 · ${blockCount} 块尚未归纳 · ${reason}`);
        db.tx(() => {
          this.guard("S1");
          for (const item of batch.items) {
            for (const blockId of item.blockIds) {
              db.run(
                "UPDATE blocks SET attempted=? WHERE id=? AND result IS NULL",
                this.grant.generation,
                blockId
              );
            }
          }
        });
      }
    };

    // Interleave batches round-robin across sources so every source progresses fairly.
    // Within the same source, exclusive(source) enforces strict ordering so batch N+1 sees
    // batch N's newly synthesized documents; across sources, cloud HTTPS routes run up to 3-way parallel.
    const orderedBatches: SynthesisBatch[] = [];
    const remaining = [...initialBatches];
    while (remaining.length > 0) {
      const seenSources = new Set<string>();
      for (let i = 0; i < remaining.length; ) {
        const b = remaining[i]!;
        if (!seenSources.has(b.source)) {
          seenSources.add(b.source);
          orderedBatches.push(b);
          remaining.splice(i, 1);
        } else {
          i += 1;
        }
      }
    }
    const laneLimits = new Map<string, number>();
    for (const b of orderedBatches) {
      const rk = routeKey(this.grant, b.source);
      const limit = routeConcurrency(this.grant, b.source);
      laneLimits.set(rk, Math.max(laneLimits.get(rk) ?? 1, limit));
    }

    await runLanes(
      orderedBatches,
      (b) => routeKey(this.grant, b.source),
      this.signal,
      processBatch,
      3,
      (rk) => laneLimits.get(rk) ?? 1,
      (b) => b.source
    );
  }

  private async reason(readIssues: number, s1Issues: number) {
    if (this.recordSoftLeasePause()) return;
    if (this.count >= MAX_CALLS) {
      this.issues.push("已达本轮调用上限，其余推演留待下次更新继续");
      return;
    }

    const { db } = this.journal;
    const auth = db.auth;
    if (!this.grant.recheck) {
      pruneRetiredDocuments(this.journal, this.grant);
    }
    const allDocs: LibraryDocument[] = readableHeads(db, undefined, true)
      .filter((h) => h.state === "current")
      .map((h) => projectDocument(db, h))
      .filter((doc) => doc.paragraphs.length > 0);

    let targetDocs = allDocs;
    let fullScope = readIssues === 0 && s1Issues === 0 && !this.grant.focus?.length;

    if (this.grant.recheck) {
      const checked = recheckMatter(this.journal, this.grant.recheck, iso(this.journal.now()));
      const refDocIds = new Set((checked.doc.documentRefs ?? []).map((r) => r.id));
      targetDocs = allDocs.filter((d) => refDocIds.has(d.id));
      fullScope = false;
      if (targetDocs.length === 0) return;
    } else if (this.grant.focus?.length) {
      const focusSet = new Set(this.grant.focus);
      const focusedDocs = allDocs.filter((d) => d.evidence.some((e) => focusSet.has(e.source)));
      if (focusedDocs.length === 0) return;
      // Include sibling docs sharing the same topic so cross-source matters stay cohesive.
      const focusedTopics = new Set(focusedDocs.map((d) => d.topic));
      targetDocs = allDocs.filter((d) => focusedTopics.has(d.topic));
      fullScope = false;
    }

    if (targetDocs.length === 0) return;

    const coverage = this.journal.coverage();
    const matterRows = db.sql
      .prepare(
        "SELECT id, state, basis, data FROM matters WHERE state IN ('current','pending') ORDER BY rowid DESC"
      )
      .all() as Array<{ id: string; state: string; basis: string; data: string }>;
    const matterMeta = new Map<string, { state: string; basis: string }>();
    const existingMatters: import("../../../shared/src/LoomCoreTypes.js").CoreDocument[] = [];
    for (const row of matterRows) {
      matterMeta.set(row.id, { state: row.state, basis: row.basis });
      existingMatters.push(JSON.parse(row.data));
    }
    const hints = loadStage1Hints(db, this.grant.generation);
    const ownerPreferences = activeOwnerPreferences(db, this.journal.now());
    const proposalUserStates = loadProposalUserStates(db);
    const { resolvedActions, manualTodos, closedTodoIds } = loadActionFeedbackForReasoning(
      db,
      existingMatters,
      this.journal.now()
    );

    const globalConfigHash = hash(
      "native-s2-v6",
      this.grant.model,
      auth.engine,
      auth.selection.name,
      auth.selection.role,
      auth.selection.rules,
      ownerPreferences,
      coverage
        .filter((c) => c.category === "mail" || c.category === "sent")
        .map((c) => [c.source, c.status, c.gaps.length, c.next ?? ""])
    );

    const basisDigest = hash(
      globalConfigHash,
      targetDocs.map((d) => [d.id, d.revision, d.paragraphs.map((p) => [p.id, p.revision, p.digest])]),
      existingMatters.filter((m) => m.decisions.length > 0).map((m) => [m.id, m.decisions])
    );

    const cachedS2 =
      !this.grant.recheck && fullScope
        ? db.cached<{ docs: string[]; matters: string[] }>("native_s2", "scope", basisDigest)
        : undefined;
    if (
      cachedS2 &&
      cachedS2.matters.every((id) =>
        Boolean(db.sql.prepare("SELECT 1 FROM matters WHERE id=? AND state='current'").get(id))
      )
    ) {
      return;
    }

    const { dirtyDocs, preservedMatterIds } =
      !this.grant.recheck && fullScope
        ? selectDirtyReasoningScope({ targetDocs, existingMatters, matterMeta, globalConfigHash })
        : { dirtyDocs: targetDocs, preservedMatterIds: [] as string[] };

    if (dirtyDocs.length === 0) {
      if (fullScope && preservedMatterIds.length > 0) {
        finalizeReasoningScope(this.journal, this.grant, targetDocs, preservedMatterIds, basisDigest);
      }
      return;
    }

    const preservedSet = new Set(preservedMatterIds);
    const activeExistingMatters = existingMatters.filter((m) => !preservedSet.has(m.id));
    const clusters = partitionReasoningClusters(dirtyDocs);
    const clusterDocSets = clusters.map((docs) => new Set(docs.map((d) => d.id)));
    const clusterMatters: Array<typeof activeExistingMatters> = clusters.map(() => []);
    if (clusters.length === 1) {
      clusterMatters[0] = activeExistingMatters;
    } else {
      for (const matter of activeExistingMatters) {
        let bestIdx = -1;
        let bestOverlap = 0;
        const refDocIds = new Set((matter.documentRefs ?? []).map((r) => r.id));
        for (let i = 0; i < clusters.length; i += 1) {
          if (clusters[i]![0]?.domain !== matter.domain) continue;
          let overlap = 0;
          for (const docId of refDocIds) {
            if (clusterDocSets[i]!.has(docId)) overlap += 1;
          }
          if (overlap > bestOverlap) {
            bestOverlap = overlap;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) {
          bestIdx = clusters.findIndex((docs) => docs[0]?.domain === matter.domain);
        }
        if (bestIdx >= 0) clusterMatters[bestIdx]!.push(matter);
      }
    }

    const writtenByCluster: string[][] = clusters.map(() => []);
    let allClustersSucceeded = true;
    const s2Width = Math.min(3, routeConcurrency(this.grant));

    const runCluster = async (entry: {
      clusterDocs: LibraryDocument[];
      index: number;
      clusterExisting: typeof activeExistingMatters;
    }) => {
      const { clusterDocs, index, clusterExisting } = entry;
      if (this.recordSoftLeasePause()) {
        allClustersSucceeded = false;
        return;
      }
      if (this.count >= MAX_CALLS) {
        const limitMsg = "已达本轮调用上限，其余推演留待下次更新继续";
        if (!this.issues.includes(limitMsg)) this.issues.push(limitMsg);
        allClustersSucceeded = false;
        return;
      }

      let maxChars = MAX_PROMPT_INPUT_CHARS;
      let reason = "";
      const maxShrinks = 2;
      let shrinks = 0;
      let clusterOk = false;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS + shrinks; attempt += 1) {
        if (this.recordSoftLeasePause()) break;
        const built = buildReasoningRequest({
          docs: clusterDocs,
          auth,
          asOf: this.grant.asOf,
          coverage,
          existingMatters: clusterExisting,
          hints,
          ownerPreferences,
          resolvedActions,
          manualTodos,
          proposalUserStates,
          closedTodoIds,
          maxChars,
        });
        try {
          const committed = await this.ask(
            built.request,
            attempt,
            reason,
            (raw) => {
              const validated = validateReasoningOutput(raw, built.paragraphMap, built.matterMap);
              if (this.grant.recheck) {
                recheckMatter(this.journal, this.grant.recheck, iso(this.journal.now()));
              }
              return commitReasoningResult(
                this.journal,
                this.grant,
                clusterDocs,
                validated,
                built.paragraphMap,
                basisDigest,
                fullScope && clusters.length === 1 && preservedMatterIds.length === 0,
                {
                  matterMap: built.matterMap,
                  actionIdByProposalId: built.actionIdByProposalId,
                  proposalUserStates,
                  closedTodoIds,
                  globalConfigHash,
                  preservedMatterIds,
                }
              );
            },
            () => {
              this.guard("S2");
              if (this.grant.recheck) {
                recheckMatter(this.journal, this.grant.recheck, iso(this.journal.now()));
              }
            }
          );
          writtenByCluster[index]!.push(...committed.matterIds);
          clusterOk = true;
          break;
        } catch (error) {
          reason = readableError(error);
          const currentLen = built.request.input.length;
          if (shrinks < maxShrinks && isSplittableBatchError(reason)) {
            const floor = Math.min(MIN_COMPACT_INPUT_CHARS, 2_000);
            const nextMax = Math.max(
              floor,
              Math.min(Math.floor(maxChars * 0.5), Math.floor(currentLen * 0.65))
            );
            if (nextMax < currentLen) {
              maxChars = nextMax;
              shrinks += 1;
              reason = "";
              continue;
            }
          }
          if (!retryable(reason)) break;
        }
      }

      if (!clusterOk) {
        allClustersSucceeded = false;
        this.issues.push("S2 · 关联推演未完成 · " + reason);
      }
    };

    await runLanes(
      clusters.map((clusterDocs, index) => ({
        clusterDocs,
        index,
        clusterExisting: clusterMatters[index] ?? [],
      })),
      () => "s2",
      this.signal,
      runCluster,
      s2Width,
      () => s2Width
    );

    const allWrittenMatterIds = writtenByCluster.flat();

    if (fullScope && (clusters.length > 1 || preservedMatterIds.length > 0) && allClustersSucceeded) {
      finalizeReasoningScope(
        this.journal,
        this.grant,
        targetDocs,
        [...preservedMatterIds, ...allWrittenMatterIds],
        basisDigest
      );
    }
  }

  async execute() {
    try {
      this.services.progress(this.journal.assert(this.grant));
      const advance = (stage: CoreStage) => this.services.progress(this.journal.advance(this.grant, stage));
      let readIssues = 0;
      let s1Issues = 0;
      if (this.grant.recheck) {
        await this.authorize("S2");
      } else {
        await this.read();
        readIssues = this.issues.length;
        advance("S1");
        await this.synthesize();
        s1Issues = this.issues.length - readIssues;
        advance("S2");
      }
      await this.reason(readIssues, s1Issues);
      advance("S3");
      advance("S4");
      return this.journal.finish(
        this.grant,
        this.issues.map(formatUserFacingLoomIssue),
        false,
        [],
        readIssues,
        []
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
