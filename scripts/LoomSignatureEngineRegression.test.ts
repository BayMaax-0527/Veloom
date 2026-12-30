import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { hash, type Request } from "@veloom/context-loom/core/Contracts";
import {
  mandateEvidence,
  mandateReader,
  reviewMandate,
} from "@veloom/context-loom/lite/ActionDelegationReview";
import {
  crossDomainLinkSignature,
  independentChallengeSignature,
  scheduledReviewSignature,
  sleepConsolidationSignature,
  standaloneTurnSignature,
  stylePreferenceSignature,
  type UnderstandBatchContext,
  understandBatchSignature,
  verifySettingMutationSignature,
} from "@veloom/context-loom/lite/LoomCoreSignatures";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  mandateFileAuditSignature,
  mandateFilePatchSignature,
  mandateMailAuditSignature,
  mandateMailDraftSignature,
  missedMandateNoticeSignature,
  temporaryWatchCheckSignature,
} from "@veloom/context-loom/lite/LoomMandateSignatures";
import { prepareWork } from "@veloom/context-loom/lite/LoomPrepare";
import { decodePrepareStepRaw, prepareWorkSignature } from "@veloom/context-loom/lite/LoomPrepareSignatures";
import { judgeResearch, researchEvent } from "@veloom/context-loom/lite/LoomResearch";
import {
  publicEvidenceExtractSignature,
  publicPageSelectSignature,
  researchPrivacyAuditSignature,
  researchVerdictSignature,
} from "@veloom/context-loom/lite/LoomResearchSignatures";
import { resolveSetting } from "@veloom/context-loom/lite/LoomSettings";
import { compileSignatureRequest, runSignature } from "@veloom/context-loom/lite/LoomSignature";
import { makeContext, runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { getWork, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import {
  autonomousReadPlanSignature,
  buildCollectionPlanPrompt,
} from "../apps/desktop/src/CoreAutonomousPlan.js";
import {
  captureVisionTranscribeSignature,
  visionRequest,
  visionText,
} from "../apps/desktop/src/CoreCaptureVision.js";

const NOW = Date.parse("2026-12-30T10:00:00+08:00");
const LEGACY_ROUTINE_SYSTEM_CHARS = 3_350;

function makeStore(t: TestContext) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  for (const [source_id, category] of [
    ["mail:work", "mail"],
    ["ws:work", "workspace"],
  ] as const) {
    store.source({
      source_id,
      category,
      domain: "work",
      collection_state: "active",
      access_tier: "full",
      last_synced_at: NOW,
    });
  }
  return store;
}

function addOriginal(
  store: LoomLiteDb,
  id: string,
  text: string,
  opts: Partial<{
    source_id: string;
    origin_class: "owner" | "direct" | "group_or_cc" | "system";
    actor_id: string;
    title: string;
    locator: string;
    at: number;
    ingest_status: "pending" | "processed";
  }> = {}
) {
  const at = opts.at ?? NOW;
  return store.ingest({
    original_id: id,
    source_id: opts.source_id ?? "mail:work",
    domain: "work",
    external_object: id,
    version_stamp: `v-${id}`,
    origin_class: opts.origin_class ?? "direct",
    channel_kind: "human",
    actor_id: opts.actor_id ?? "linlan@acme.example",
    actor_name: "林岚",
    thread_key: `th-${id}`,
    title: opts.title ?? id,
    locator: opts.locator ?? id,
    raw_text: text,
    occurred_at: at,
    observed_at: at,
    ingest_status: opts.ingest_status ?? "pending",
    metadata_json: "{}",
  });
}

const baseIo = (infer: LiteIO["infer"], extra: Partial<LiteIO> = {}): LiteIO => ({
  now: NOW,
  owner: "陈澈",
  role: "项目负责人",
  rules: "只回复已核实信息",
  infer,
  ...extra,
});

const ROUTINE_UNDERSTAND_CTX: UnderstandBatchContext = {
  stage: "S2",
  hasDirectory: false,
  hasTruncatedOrResume: false,
  hasColdLookup: false,
  hasOwnerCorrection: false,
  hasRuleBudgetGapOrIncompleteCoverage: false,
  hasForeground: false,
  hasCoordination: false,
  hasPublicResearch: false,
  hasPeriodicReview: false,
  allowSupplement: true,
  allowChallenge: true,
};

const op = (title: string, topicKey: string, quote: string, extra: Record<string, unknown> = {}) => ({
  itemKind: "owner_todo",
  progressState: "open",
  title,
  topicKey,
  citations: [{ originalId: "O1", quote }],
  ...extra,
});
const mem = (topicKey: string, narrative: string, quote: string, extra: Record<string, unknown> = {}) => ({
  op: "add",
  factKind: "constraint",
  basisKind: "evidence",
  topicKey,
  narrative,
  citations: [{ originalId: "O1", quote }],
  ...extra,
});
const dec = (workIndex: number, when: "now" | "never", reason?: string) => ({
  workIndex,
  notify: { when, ...(reason ? { reason } : {}) },
  prepare: { when: "never" },
});
const prepCard = (title: string, rowRef: string, bodyText: string) =>
  JSON.stringify({
    card: {
      title,
      facets: {
        filePlans: [{ fileRef: "O2", intent: { op: "move_detail", rowRef, destinationSheet: "二期" } }],
        replyDrafts: [{ sourceRef: "O1", subject: "Re: 报价", bodyText }],
      },
    },
  });
const propKeys = (contract: { openAiStrict: { schema: Record<string, unknown> } }) =>
  contract.openAiStrict.schema.properties as Record<string, { type?: string }>;

const WORKBOOK_READ = async () => ({
  offset: 0,
  length: 2,
  sheets: [{ name: "明细", rows: [{ row: 2, rowRef: "r2", values: ["项", "380000"] }] }],
});
const WORKBOOK_TOTALS = [{ label: "金额(元)", before: 1580000, remaining: 1200000, moved: 380000 }];

test("L2-1: routine batch system char reduction >= 65%, hash invariant, and all 21 signatures compile tri-target with zero forced booleans", async (t) => {
  const store = makeStore(t);
  addOriginal(store, "m-routine", "请确认本周三的接口评审会议时间。");

  const captured: Request[] = [];
  const res = await runLoom(
    store,
    baseIo(async (req) => {
      captured.push(req);
      return JSON.stringify({ memoryOps: [], workOps: [], workDecisions: [] });
    })
  );
  assert.deepEqual(res.issues, []);
  assert.equal(captured.length, 1);

  const req = captured[0]!;
  assert.equal(req.hash, hash(req.stage, req.system, req.input));
  assert.ok(req.outputContract);
  assert.ok(req.system.startsWith(`[Sig:UnderstandBatch#${req.outputContract.schemaDigest.slice(0, 8)}]\n`));
  const reduction = 1 - req.system.length / LEGACY_ROUTINE_SYSTEM_CHARS;
  assert.ok(
    reduction >= 0.65,
    `Expected >= 65% routine batch system reduction (got ${req.system.length} chars, ${(reduction * 100).toFixed(1)}%)`
  );

  const d = baseIo(async () => "{}");
  const allOn = Object.fromEntries(
    Object.keys(ROUTINE_UNDERSTAND_CTX).map((k) => [k, k === "stage" ? "S2" : true])
  ) as unknown as UnderstandBatchContext;
  const revCtx = {
    hasSettling: true,
    hasEvents: true,
    hasPeriodic: true,
    hasDirectory: false,
    hasTruncatedOrResume: false,
    hasColdLookup: false,
    hasOwnerCorrection: false,
    hasRuleBudgetGapOrIncompleteCoverage: false,
    allowChallenge: true,
  };
  const turnCtx = {
    hasQuotedMaterials: true,
    standalone: true,
    hasFocusOrBrief: true,
    hasOwnerCorrection: false,
    hasDirectoryOrTruncated: false,
    hasColdLookup: false,
    hasRuleBudgetGapOrIncompleteCoverage: false,
  };
  const prepAll = {
    neededFacets: new Set(["advice", "filePlans", "replyDrafts", "events"]),
    hasTextFiles: true,
    hasWorkbookFiles: true,
    hasReplyTargets: true,
    hasPrevious: true,
    hasRuleBudgetGap: false,
    allFilesComplete: false,
  };
  const autoCtx = {
    commandBase: "dws",
    pluginLabel: "DingTalk",
    from: "2026-12-29T00:00:00Z",
    until: "2026-12-30T00:00:00Z",
    hasCoveredBuiltIns: false,
    hasPriorObservations: false,
    maxCommands: 6,
  };
  const compilations = [
    compileSignatureRequest(d, understandBatchSignature, allOn, {}),
    compileSignatureRequest(d, independentChallengeSignature, { hasDirectoryOrTruncated: true }, {}),
    compileSignatureRequest(d, scheduledReviewSignature, revCtx, {}),
    compileSignatureRequest(d, standaloneTurnSignature, turnCtx, {}),
    compileSignatureRequest(d, sleepConsolidationSignature, { hasEvents: true, hasDecisions: true }, {}),
    compileSignatureRequest(d, crossDomainLinkSignature, {}, {}),
    compileSignatureRequest(
      d,
      stylePreferenceSignature,
      { hasExistingPreferences: true, existingNarratives: ["简明"] },
      {}
    ),
    compileSignatureRequest(d, verifySettingMutationSignature, { op: "timing" }, {}),
    compileSignatureRequest(d, prepareWorkSignature, prepAll, {}),
    compileSignatureRequest(d, researchPrivacyAuditSignature, {}, {}),
    compileSignatureRequest(d, publicPageSelectSignature, { maxPage: 5 }, {}),
    compileSignatureRequest(d, publicEvidenceExtractSignature, { maxPage: 2 }, {}),
    compileSignatureRequest(d, researchVerdictSignature, { hasRelatedWorks: true }, {}),
    compileSignatureRequest(d, mandateMailDraftSignature, { hasDirectoryOrMore: true, hasFile: false }, {}),
    compileSignatureRequest(d, mandateMailAuditSignature, { hasDirectoryOrMore: true, hasFile: false }, {}),
    compileSignatureRequest(d, mandateFilePatchSignature, { hasDirectoryOrMore: true, hasFile: true }, {}),
    compileSignatureRequest(d, mandateFileAuditSignature, { hasDirectoryOrMore: true, hasFile: true }, {}),
    compileSignatureRequest(d, missedMandateNoticeSignature, {}, {}),
    compileSignatureRequest(
      d,
      temporaryWatchCheckSignature,
      { retain: true, final: false, hasRemaining: true },
      {}
    ),
    compileSignatureRequest(d, autonomousReadPlanSignature, autoCtx, {}),
    compileSignatureRequest(d, captureVisionTranscribeSignature, {}, {}),
  ];
  for (const c of compilations) {
    assert.equal(c.request.hash, hash(c.request.stage, c.request.system, c.request.input));
    assert.equal(c.outputContract.openAiStrict.schema.type, "object");
    assert.equal(c.outputContract.geminiJsonSchema.type, "object");
    assert.ok(c.outputContract.compactDsl.length > 0);
  }

  const vReq = visionRequest("capture:work");
  assert.ok(vReq.outputContract);
  assert.equal(propKeys(vReq.outputContract).complete?.type, "boolean");
  assert.equal(visionText({ reported: "m", text: '{"text":"清晰正文","complete":true}' }), "清晰正文");
  assert.throws(() => visionText({ reported: "m", text: '{"text":"模糊","complete":false}' }));

  const autoReq = buildCollectionPlanPrompt({
    pluginLabel: "WorkCLI",
    commandBase: "work-cli",
    from: "2026-12-29T00:00:00Z",
    until: "2026-12-30T00:00:00Z",
    guides: [{ name: "chat", description: "Chat", commandPrefix: "work-cli chat", excerpt: "work-cli chat" }],
    reads: [{ label: "mentions", argvTemplate: ["chat", "mentions"] }],
  });
  assert.ok(autoReq.outputContract);
  assert.equal(autoReq.hash, hash(autoReq.stage, autoReq.system, autoReq.input));
});

test("L2-2: dynamic schema & policy pruning on UnderstandBatch, PrepareWork, ResearchVerdict, VerifySettingMutation, StylePreference, and TemporaryWatchCheck", () => {
  const io = baseIo(async () => "{}");

  const routine = compileSignatureRequest(io, understandBatchSignature, ROUTINE_UNDERSTAND_CTX, {});
  const rProps = propKeys(routine.outputContract);
  for (const k of ["research", "researchReview", "foregroundRefs", "lookup", "readMore"]) {
    assert.equal(k in rProps, false);
  }
  assert.equal(routine.request.system.includes("foregroundRefs"), false);

  const enriched = compileSignatureRequest(
    io,
    understandBatchSignature,
    { ...ROUTINE_UNDERSTAND_CTX, hasForeground: true, hasPublicResearch: true, hasOwnerCorrection: true },
    {}
  );
  const eProps = propKeys(enriched.outputContract);
  assert.equal("research" in eProps, true);
  assert.equal("foregroundRefs" in eProps, true);
  assert.ok(enriched.request.system.includes("foregroundRefs"));
  assert.ok(enriched.activePolicyIds.includes("owner_correction_guard"));
  assert.ok(enriched.activePolicyIds.includes("public_research"));

  const basePrep = {
    neededFacets: new Set(["filePlans"]),
    hasReplyTargets: false,
    hasPrevious: false,
    hasRuleBudgetGap: false,
  };
  const textComplete = compileSignatureRequest(
    io,
    prepareWorkSignature,
    { ...basePrep, hasTextFiles: true, hasWorkbookFiles: false, allFilesComplete: true },
    {}
  );
  assert.equal("step" in propKeys(textComplete.outputContract), false);
  assert.equal("card" in propKeys(textComplete.outputContract), true);
  assert.ok(textComplete.outputContract.compactDsl.includes("replace_text"));
  assert.equal(textComplete.outputContract.compactDsl.includes("move_detail"), false);
  assert.equal(textComplete.outputContract.compactDsl.includes("replyDrafts"), false);

  const wbPaged = compileSignatureRequest(
    io,
    prepareWorkSignature,
    { ...basePrep, hasTextFiles: false, hasWorkbookFiles: true, allFilesComplete: false },
    {}
  );
  assert.equal("step" in propKeys(wbPaged.outputContract), true);
  assert.ok(wbPaged.outputContract.compactDsl.includes("move_detail"));
  assert.equal(wbPaged.outputContract.compactDsl.includes("replace_text"), false);

  const verdict = compileSignatureRequest(io, researchVerdictSignature, { hasRelatedWorks: false }, {});
  const vProps = propKeys(verdict.outputContract);
  for (const k of [
    "research",
    "setting",
    "supplement",
    "lookup",
    "readMore",
    "challenge",
    "foregroundRefs",
    "quietOverride",
    "factRefs",
    "workOps",
    "workDecisions",
  ]) {
    assert.equal(k in vProps, false);
  }
  assert.equal(verdict.outputContract.compactDsl.includes("fileRef"), false);

  const timingAudit = compileSignatureRequest(io, verifySettingMutationSignature, { op: "timing" }, {});
  assert.deepEqual(timingAudit.activePolicyIds, ["settings.mutation_verify", "settings.op_timing"]);
  assert.match(timingAudit.request.system, /eventBatchLimit/);
  assert.equal(timingAudit.request.system.includes("delegation"), false);
  const undoAudit = compileSignatureRequest(io, verifySettingMutationSignature, { op: "undo" }, {});
  assert.deepEqual(undoAudit.activePolicyIds, ["settings.mutation_verify", "settings.op_undo"]);
  assert.equal(undoAudit.request.system.includes("eventBatchLimit"), false);

  const pref = compileSignatureRequest(
    io,
    stylePreferenceSignature,
    { hasExistingPreferences: false, existingNarratives: [] },
    {}
  );
  assert.equal(pref.outputContract.compactDsl.includes("support"), false);
  assert.equal(pref.outputContract.compactDsl.includes("targetId"), false);
  const temp = compileSignatureRequest(
    io,
    temporaryWatchCheckSignature,
    { retain: false, final: true, hasRemaining: false },
    {}
  );
  assert.equal("memories" in propKeys(temp.outputContract), false);
});

test("L2-3: unified 1-shot self-heal fixes missing previousFactId + invalid waitingOnWorkId in ONE call and preserves valid siblings under budget=0", async (t) => {
  const storeA = makeStore(t);
  addOriginal(storeA, "m-base", "审批上限为 100 万元", { at: NOW - 10_000 });
  await runLoom(
    storeA,
    baseIo(async () =>
      JSON.stringify({
        memoryOps: [
          mem("审批上限", "审批上限 100 万元", "审批上限为 100 万元", { supersessionKey: "cap:approval" }),
        ],
      })
    )
  );
  const oldId = String(storeA.db.prepare("SELECT fact_id FROM narrative_facts").get()?.fact_id);
  const correctedId = storeA.correct(oldId, "审批上限 120 万元", NOW - 9_000, NOW - 9_000);
  await runLoom(
    storeA,
    baseIo(async () => JSON.stringify({}))
  );

  addOriginal(storeA, "m-new", "财务正式批复：审批上限调整为 150 万元；请整理财务复核清单并同步法务审核。");
  let callsA = 0;
  let remainingA = 3;
  const resA = await runLoom(
    storeA,
    baseIo(
      async (req) => {
        callsA += 1;
        remainingA -= 1;
        if (callsA === 1) {
          return JSON.stringify({
            memoryOps: [
              mem("审批上限", "审批上限调整为 150 万元", "财务正式批复：审批上限调整为 150 万元", {
                op: "update",
                supersessionKey: "cap:approval",
              }),
            ],
            workOps: [
              op("整理财务复核清单", "财务复核", "请整理财务复核清单"),
              op("同步法务审核", "法务审核", "同步法务审核", {
                waitingOnWorkId: "W99",
                waitingCondition: "等前置完成",
              }),
            ],
            workDecisions: [dec(0, "now", "需整理清单"), dec(1, "now", "需同步法务")],
          });
        }
        const failures =
          (JSON.parse(req.input).context?.extra?.failures as Array<{
            kind: string;
            code: string;
            expectedPreviousFactId?: string;
          }>) ?? [];
        assert.equal(failures.length, 2);
        assert.ok(failures.some((f) => f.kind === "memory" && f.expectedPreviousFactId === "F1"));
        assert.ok(failures.some((f) => f.kind === "work" && f.code === "invalid_waiting_on_work_id"));
        return JSON.stringify({
          memoryOps: [
            mem("审批上限", "审批上限调整为 150 万元", "财务正式批复：审批上限调整为 150 万元", {
              op: "update",
              supersessionKey: "cap:approval",
              previousFactId: "F1",
              changeNotice: "财务正式批复已将审批上限调整为 150 万元",
            }),
          ],
          workOps: [op("同步法务审核", "法务审核", "同步法务审核", { waitingOnWorkId: null })],
          workDecisions: [dec(0, "now", "需同步法务")],
        });
      },
      { remainingCalls: () => remainingA }
    )
  );
  assert.deepEqual(resA.issues, []);
  assert.equal(callsA, 2);
  assert.equal(
    storeA.db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(correctedId)
      ?.recorded_until,
    NOW
  );
  assert.deepEqual(
    viewLoom(storeA.db, true)
      .work.map((w) => w.title)
      .sort(),
    ["同步法务审核", "整理财务复核清单"]
  );

  const storeB = makeStore(t);
  addOriginal(storeB, "m-budget", "请安排 A 项验收，并同步跟进 B 项合同。");
  let callsB = 0;
  let remainingB = 1;
  const resB = await runLoom(
    storeB,
    baseIo(
      async () => {
        callsB += 1;
        remainingB -= 1;
        return JSON.stringify({
          memoryOps: [mem("验收", "需要安排 A 项验收", "请安排 A 项验收", { factKind: "event" })],
          workOps: [
            op("安排 A 项验收", "验收", "请安排 A 项验收"),
            op("无效引用坏项", "合同", "不存在", { citations: [{ originalId: "O99", quote: "不存在" }] }),
          ],
          workDecisions: [dec(0, "never"), dec(1, "now", "坏项")],
        });
      },
      { remainingCalls: () => remainingB }
    )
  );
  assert.equal(callsB, 1);
  assert.equal(resB.issues.length, 1);
  assert.deepEqual(
    viewLoom(storeB.db, true).work.map((w) => w.title),
    ["安排 A 项验收"]
  );
  assert.equal(storeB.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 1);
});

test("L2-4: PrepareWork 1-shot diagnostic self-heal fixes verifyPlan anchor & workbook amount mismatch (and respects remainingCalls === 0)", async (t) => {
  const store = makeStore(t);
  const mailId = addOriginal(store, "mail-1", "请调整方案文档并确认合计金额后回复我。", {
    ingest_status: "processed",
  });
  const xlsxId = addOriginal(store, "xlsx-1", "采购明细表", {
    source_id: "ws:work",
    origin_class: "owner",
    title: "报价表.xlsx",
    locator: "报价表.xlsx",
    ingest_status: "processed",
  });
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,topic_key,target_file_path,next_steps_json,citations_json,evidence_orig_id,created_at,updated_at)
       VALUES ('w-heal','work','owner_todo','inferred','open','核对报价并回复','采购报价','报价表.xlsx',?,?,?,?,?)`
    )
    .run(
      JSON.stringify({ facets: ["filePlans", "replyDrafts"], prepareAt: NOW }),
      JSON.stringify([{ originalId: mailId }, { originalId: xlsxId }]),
      mailId,
      NOW,
      NOW
    );

  const verifyPlan: NonNullable<LiteIO["verifyPlan"]> = async (plan) => {
    if (plan.intent.op === "move_detail" && plan.intent.rowRef !== "r2") throw new Error("rowRef 锚点未命中");
    return {
      ...plan,
      verified: true,
      seal: "b".repeat(64),
      preview: "明细 第 2 行 → 二期",
      workbook: { source: "明细", row: 2, destination: "二期", cells: [], totals: WORKBOOK_TOTALS },
    };
  };

  let prepCalls = 0;
  let prepBudget = 3;
  const healGaps = await prepareWork(
    store,
    baseIo(
      async (req) => {
        prepCalls += 1;
        prepBudget -= 1;
        if (prepCalls === 1) return prepCard("报价复核", "bad_row", "确认本期合计 95 万元。");
        assert.match(req.system, /verify_plan_mismatch/);
        return prepCard("报价复核", "r2", "确认本期合计 120 万元（移出 38 万元）。");
      },
      { remainingCalls: () => prepBudget, readFile: WORKBOOK_READ, verifyPlan }
    ),
    getWork(store.db, "w-heal")!
  );
  assert.equal(prepCalls, 2);
  assert.deepEqual(healGaps, []);

  store.db.exec("DELETE FROM work_cards WHERE work_id='w-heal'");
  let zeroCalls = 0;
  let zeroBudget = 1;
  const zeroGaps = await prepareWork(
    store,
    baseIo(
      async () => {
        zeroCalls += 1;
        zeroBudget -= 1;
        return prepCard("零预算测试", "r2", "确认本期合计 95 万元。");
      },
      { remainingCalls: () => zeroBudget, readFile: WORKBOOK_READ, verifyPlan }
    ),
    getWork(store.db, "w-heal")!
  );
  assert.equal(zeroCalls, 1);
  assert.ok(zeroGaps.some((g) => g.includes("金额")));
});

test("L2-5: strictly 0 retries on security gates (confirm / resolveSetting) and dual-accept flat stub normalization across Challenge, Prepare, Research, and Mandates", async (t) => {
  let settingCalls = 0;
  let applied = false;
  const settingReply = await resolveSetting(
    baseIo(
      async () => {
        settingCalls += 1;
        return JSON.stringify({ approved: false });
      },
      { remainingCalls: () => 10 }
    ),
    "示例：每天九点汇报",
    { op: "timing", digestTime: "09:00" },
    async () => {
      applied = true;
      return "已修改";
    }
  );
  assert.equal(settingCalls, 1);
  assert.equal(applied, false);
  assert.match(settingReply, /保留/);

  const store = makeStore(t);
  const origId = addOriginal(store, "m-res", "需要确认工信部最新公开标准编号。");
  const origRow = store.db
    .prepare(
      "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=?"
    )
    .get(origId) as never;
  const ctx = makeContext(
    store,
    baseIo(async () => "{}"),
    "work",
    [origRow]
  );
  let confirmCalls = 0;
  let searched = false;
  const researchIo = baseIo(
    async () => {
      confirmCalls += 1;
      return JSON.stringify({});
    },
    {
      remainingCalls: () => 10,
      publicResearch: {
        revision: 1,
        search: async () => {
          searched = true;
          return { items: [], page: async () => ({ url: "", readAt: "", text: "", truncated: false }) };
        },
      },
    }
  );
  await researchEvent(
    store,
    researchIo,
    ctx,
    {
      memoryOps: [],
      workOps: [],
      workDecisions: [],
      citations: [],
      factRefs: [],
      lookup: [],
      readMore: [],
      research: {
        originalId: "O1",
        quote: "需要确认工信部最新公开标准编号",
        question: "标准编号",
        impact: "核对合规",
        stop: "找到即止",
        target: { hosts: ["miit.gov.cn"], terms: "公开标准编号" },
        until: new Date(NOW + 3600_000).toISOString(),
      },
    },
    async (extra) => judgeResearch(store, researchIo, ctx, { instruction: "", body: extra })
  );
  assert.equal(confirmCalls, 1);
  assert.equal(searched, false);

  const flatChallenge = await runSignature(
    baseIo(async () => JSON.stringify({ rationale: "checked", assessment: "存在反证" })),
    independentChallengeSignature,
    { hasDirectoryOrTruncated: false },
    { challenge: "核实结论" }
  );
  assert.deepEqual(flatChallenge.value, { step: "verdict", assessment: "存在反证" });
  assert.equal(flatChallenge.rationale, "checked");

  const envChallenge = await runSignature(
    baseIo(async () =>
      JSON.stringify({
        step: "continue_read",
        readRequest: { readMore: [{ id: "O1", offset: 1200 }], lookup: [] },
        verdict: null,
      })
    ),
    independentChallengeSignature,
    { hasDirectoryOrTruncated: true },
    { challenge: "核实尾段" }
  );
  assert.equal(envChallenge.value.step, "continue_read");
  assert.deepEqual(envChallenge.value.readMore, [{ id: "O1", offset: 1200 }]);

  assert.deepEqual(decodePrepareStepRaw(JSON.stringify({ readMore: [{ id: "O1", offset: 50 }] })), {
    kind: "read_more",
    request: { readMore: [{ id: "O1", offset: 50 }] },
  });
  assert.deepEqual(
    decodePrepareStepRaw(
      JSON.stringify({
        rationale: "done",
        step: "produce",
        readRequest: null,
        result: { card: { title: "完成", facets: {} } },
      })
    ),
    { kind: "card", rawCard: { card: { title: "完成", facets: {} } } }
  );

  const mStore = makeStore(t);
  const triggerId = addOriginal(mStore, "m-mandate", "客户确认本周发货。", {
    ingest_status: "processed",
    actor_id: "client@vendor.example",
  });
  const mandate = {
    id: "mandate-1",
    domain: "work" as const,
    userId: "u1",
    requestHash: "h1",
    sources: ["mail:work"],
    permission: "p1",
    route: "r1",
    registeredAt: NOW - 10_000,
    grant: {
      operation: "compose_and_send_mail" as const,
      from: "me@acme.example",
      to: "client@vendor.example",
      scope: "发货确认",
      condition: "客户确认后回复",
      startsAt: new Date(NOW - 10_000).toISOString(),
      expiresAt: new Date(NOW + 3600_000).toISOString(),
      trigger: "event" as const,
      windows: [],
    },
  };
  const mSource = mandateEvidence(mStore.db, mandate, NOW);
  const replies = [
    {
      step: "decide",
      readRequest: null,
      decisionPayload: {
        decision: "send",
        from: "me@acme.example",
        to: "client@vendor.example",
        subject: "发货确认",
        body: "已收到您的确认，本周安排发货。",
        evidence: ["O1"],
      },
    },
    { authorized: true, withinScope: true, conditionMet: true, missingEvidence: false },
  ];
  const mIo = baseIo(async () => JSON.stringify(replies.shift()));
  const verdict = await reviewMandate(
    mIo,
    mandate,
    "客户确认后自动发邮件确认发货",
    { since: NOW - 10_000, key: "k1", until: NOW + 3600_000, eventId: triggerId },
    mandateReader(mIo, mSource, [mSource.event(triggerId)], async () => {})
  );
  assert.equal(verdict.decision, "send");
  if (verdict.decision === "send") assert.equal(verdict.subject, "发货确认");
});
