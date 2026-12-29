import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  type Binding,
  hash,
  iso,
  key,
  lookbackTarget,
  type Request,
  validTarget,
} from "@veloom/context-loom/core/Contracts";
import { dayMs } from "@veloom/context-loom/core/WindowAging";
import {
  consolidateDomainMemory,
  selectConsolidationClusters,
  shouldRunSleepConsolidation,
} from "@veloom/context-loom/lite/LoomConsolidation";
import { extractHighSignalTermsForOriginal, makeContext } from "@veloom/context-loom/lite/LoomContextBuilder";
import {
  buildSourceCoverageSummary,
  extractTargetHints,
  matchesTarget,
  normalizeFileScopeTarget,
  selectApplicableFacts,
} from "@veloom/context-loom/lite/LoomContextSelection";
import { createManual } from "@veloom/context-loom/lite/LoomConversation";
import { coordinateDomains } from "@veloom/context-loom/lite/LoomCoordination";
import { queryVerifiedVoiceSamples, resolveEntityAliases } from "@veloom/context-loom/lite/LoomEntityAliases";
import {
  type LiteDomain,
  type LiteFact,
  type LiteOriginal,
  LoomLiteDb,
} from "@veloom/context-loom/lite/LoomLiteDb";
import { searchLoom, searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { ensureShortFts } from "@veloom/context-loom/lite/LoomShortFts";
import { evaluate, runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import {
  getWork,
  handEdits,
  type LiteIO,
  original as loadOriginal,
  productSnapshot,
  steps,
} from "@veloom/context-loom/lite/LoomWork";
import Excel from "exceljs";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { officeStamp, readOfficeText } from "../apps/desktop/src/CoreOffice.js";
import { projectBinding, workspaceFileStamp } from "../apps/desktop/src/CoreSources.js";
import { lookupLiteOriginals, syncLiteSources, toLiteOriginal } from "../apps/desktop/src/LiteSources.js";
import { isolatedRoot, original as sampleOriginal } from "./fixtures/CoreSamples.js";
import { findAccess, ReadSession, runtime } from "./LoomCoreWorkerTestHarness.js";

const hour = 3600000;
const day = 24 * hour;
const baseNow = +new Date("2026-12-22T10:00:00+08:00");

function regSrc(
  s: LoomLiteDb,
  source_id: string,
  category: string,
  domain: LiteDomain = "work",
  access_tier: "full" | "local_only" = "full",
  project_scope_id: string | null = null
) {
  const collection_state = "active" as const;
  s.source({ source_id, category, domain, collection_state, access_tier, project_scope_id });
}

function createStore(t: TestContext, file = ":memory:"): LoomLiteDb {
  const store = new LoomLiteDb(file);
  t.after(() => store.close());
  regSrc(store, "mail:corp", "mail");
  regSrc(store, "sent:corp", "sent");
  regSrc(store, "cli:im", "cli");
  return store;
}

function qGet<T>(s: LoomLiteDb, sql: string, ...params: Array<string | number>): T | undefined {
  return s.db.prepare(sql).get(...params) as unknown as T | undefined;
}

function addOrig(s: LoomLiteDb, id: string, raw_text: string, opts: Partial<LiteOriginal> = {}): string {
  const at = opts.occurred_at ?? baseNow - hour;
  return s.ingest({
    original_id: id,
    source_id: "mail:corp",
    domain: "work",
    external_object: id,
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "",
    actor_name: "",
    recipient_scope: "",
    thread_key: "",
    title: id,
    locator: id,
    raw_text,
    metadata_json: "{}",
    occurred_at: at,
    observed_at: at,
    ingest_status: "processed",
    ...opts,
  });
}

function addMail(s: LoomLiteDb, id: string, text: string, email: string, senderName: string): string {
  const metadata_json = JSON.stringify({ mail: { account: "me@acme.com", senderName } });
  return addOrig(s, id, text, { actor_id: email, actor_name: email, metadata_json });
}

function addIm(s: LoomLiteDb, id: string, text: string, actor_id: string, actor_name: string): string {
  return addOrig(s, id, text, { source_id: "cli:im", actor_id, actor_name });
}

function addFact(
  s: LoomLiteDb,
  id: string,
  topic_key: string,
  narrative: string,
  origId: string,
  opts: Partial<LiteFact> = {},
  at = baseNow - hour,
  invalidate = false
): string {
  const citations_json = JSON.stringify([{ originalId: origId }]);
  return s.fact(
    {
      fact_id: id,
      domain: "work",
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key,
      scope_target: "*",
      supersession_key: null,
      narrative,
      valid_from: at,
      invalid_at: null,
      preference_json: null,
      citations_json,
      ...opts,
    },
    at,
    { invalidate }
  );
}

const WORK_COLS =
  "work_id,domain,item_kind,origin,revision,progress_state,title,topic_key,counterparty_id,thread_key,next_steps_json,citations_json,evidence_orig_id,created_at,updated_at";

function addWorkRow(
  s: LoomLiteDb,
  id: string,
  state: string,
  title: string,
  topic: string,
  origId: string,
  extra: { cp?: string; th?: string; steps?: string; at?: number } = {}
) {
  const cites = JSON.stringify([{ originalId: origId }]);
  const at = extra.at ?? baseNow - hour;
  const sql = `INSERT INTO work_items(${WORK_COLS}) VALUES(?,'work','owner_todo','inferred',1,?,?,?,?,?,?,?,?,?,?)`;
  s.db
    .prepare(sql)
    .run(id, state, title, topic, extra.cp ?? "", extra.th ?? "", extra.steps ?? "[]", cites, origId, at, at);
}

function mkBind(source: string, category: Binding["category"], account = "a1"): Binding {
  return { source, category, label: source, account, domain: "work", fingerprint: hash(source) };
}

function mkIo(now: number, infer: LiteIO["infer"] = async () => "{}", extra: Partial<LiteIO> = {}): LiteIO {
  return { now, owner: "王经理", role: "采购", infer, ...extra };
}

test("Phase 0 + Phase 1: LoomWork artifacts, Steps.settling, and topic_key invalidation", (t) => {
  const mkArt = (id: string, edited: boolean, revision: number) => ({
    id,
    kind: "document" as const,
    title: id,
    content: "正文",
    edited,
    revision,
  });
  const snap = productSnapshot({ replyDrafts: [], filePlans: [], artifacts: [mkArt("art-1", true, 1)] });
  assert.equal(snap.artifacts?.[0]?.id, "art-1");
  const preserved = handEdits({ artifacts: [mkArt("art-1", true, 2), mkArt("art-2", false, 1)] });
  assert.equal(preserved?.artifacts?.length, 1);
  assert.equal(preserved?.artifacts?.[0]?.revision, 3);

  const s = createStore(t);
  const tOld = baseNow - 2 * hour;
  const policyOrig = addOrig(s, "orig-policy", "星海项目年度采购上限为 120 万元。", { occurred_at: tOld });
  const imOrig = addOrig(s, "orig-im-work", "请推进星海项目供应商比价。", { source_id: "cli:im" });
  const policyFact = addFact(
    s,
    "fact-policy",
    "星海采购",
    "采购上限 120 万",
    policyOrig,
    { fact_kind: "constraint" },
    tOld,
    true
  );
  const settling = JSON.stringify({ settling: { source: "cli:im", thread: "th-1", until: baseNow + hour } });
  addWorkRow(s, "w-same-topic", "open", "推进星海比价", "星海采购", imOrig, { steps: settling });
  const imCites = JSON.stringify([{ originalId: imOrig }]);
  const cardInput = {
    domain: "work" as const,
    work_id: "w-same-topic",
    work_revision: 1,
    dedupe_key: "c-1",
    title: "推进星海比价",
    prepared_summary: "按 120 万比价",
    card_state: "open" as const,
    citations_json: imCites,
  };
  const openCardId = s.card(cardInput, baseNow - hour);
  const manualId = createManual(s, { op: "create", requestId: "m1", title: "备忘" }, baseNow - hour);
  s.db.prepare("UPDATE work_items SET topic_key='星海采购' WHERE work_id=?").run(manualId);

  s.correct(policyFact, "星海项目年度采购上限下调为 90 万元", tOld, baseNow);
  const updatedWork = getWork(s.db, "w-same-topic")!;
  assert.equal(updatedWork.revision, 2);
  assert.equal(steps(updatedWork).invalidated, 1);
  assert.equal(steps(updatedWork).settling?.until, baseNow + hour);
  const cardRow = qGet<{ card_state: string }>(
    s,
    "SELECT card_state FROM work_cards WHERE card_id=?",
    openCardId
  );
  assert.equal(cardRow?.card_state, "superseded");
  assert.equal(getWork(s.db, manualId)!.revision, 1);
});

test("Phase 1: audience.email, external_clip, EntityAliases, matchesTarget, file hints, fallback cap", async (t) => {
  const binding = mkBind("cli:dingtalk", "cli");
  const mkRow = (id: string, sender: string, senderEmail: string) => ({
    id,
    sender,
    senderId: `s-${id}`,
    senderEmail,
    text: "确认合同",
    createdAt: "2026-12-22T01:00:00Z",
    threadId: "c9",
  });
  const list = async () => ({
    hasMore: false,
    items: [mkRow("m1", "林岚", "LinLan@Acme.com"), mkRow("m2", "张伟", "bad-email")],
  });
  const cap = { option: { grant: { account: "a1" }, events: false }, paths: {}, maxPages: 2, cost: 1, list };
  const gate = { check: () => {}, available: () => true, verify: async () => {} };
  const pages = [];
  const capArg = cap as unknown as Parameters<typeof readRows>[0];
  const gateArg = gate as unknown as Parameters<typeof readRows>[4];
  for await (const p of readRows(capArg, binding, "2026-12-22T02:00:00.000Z", [], gateArg)) pages.push(p);
  assert.equal(pages[0]!.items[0]!.audience?.email, "linlan@acme.com");
  assert.equal(pages[0]!.items[1]!.audience?.email, undefined);

  const rawClip = sampleOriginal("剪藏文本", "cap_1", { when: "2026-12-22T01:00:00.000Z" });
  const clipRow = toLiteOriginal(
    mkBind("capture:work", "capture", "global"),
    { ...rawClip, captureRole: "external_clip" },
    baseNow
  );
  assert.equal(clipRow.origin_class, "group_or_cc");
  assert.equal(JSON.parse(clipRow.metadata_json!).captureRole, "external_clip");

  const imLiteRow = toLiteOriginal(binding, pages[0]!.items[0]!, baseNow);
  assert.equal(JSON.parse(imLiteRow.metadata_json!).audience.email, "linlan@acme.com");

  const s = createStore(t);
  regSrc(s, "cli:dingtalk", "cli");
  s.ingest({ ...imLiteRow, ingest_status: "processed" });

  const sentMeta = JSON.stringify({ mail: { account: "me@acme.com", sentBySelf: true } });
  addOrig(s, "sent-to-chenmo", "陈默你好，直接列要点即可。", {
    source_id: "sent:corp",
    origin_class: "owner",
    actor_id: "me@acme.com",
    recipient_scope: "chenmo@acme.com",
    metadata_json: sentMeta,
    occurred_at: baseNow - day,
  });
  addMail(s, "mail-from-chenmo", "附上最新架构图", "chenmo@acme.com", "陈默");
  addIm(s, "im-from-chenmo", "钉钉同步一下进度", "im_chenmo", "陈默");
  addMail(s, "mail-zw-0", "收到", "zhangwei1@acme.com", "张伟");
  addMail(s, "mail-zw-1", "收到", "zhangwei2@acme.com", "张伟");
  addIm(s, "im-zw", "群回复", "im_zhangwei", "张伟");
  addMail(s, "mail-sq", "外部咨询", "suqing@partner.org", "苏晴");
  addIm(s, "im-sq", "外部群沟通", "im_suqing", "苏晴");

  const aliases = resolveEntityAliases(s.db, { domain: "work", external: true, now: baseNow });
  assert.ok(aliases.areVerifiedSameEntity(imLiteRow.actor_id, "linlan@acme.com"));
  assert.ok(aliases.areVerifiedSameEntity("im_chenmo", "chenmo@acme.com"));
  assert.equal(aliases.areVerifiedSameEntity("im_zhangwei", "zhangwei1@acme.com"), false);
  assert.ok(aliases.isAmbiguousAlias("张伟"));
  assert.ok(aliases.candidateAliasesOf("im_zhangwei").some((c) => c.ambiguousAlias));
  assert.equal(aliases.areVerifiedSameEntity("im_suqing", "suqing@partner.org"), false);
  const voice = queryVerifiedVoiceSamples(s.db, "work", ["im_chenmo"], { aliasIndex: aliases, now: baseNow });
  assert.equal(voice[0]?.original_id, "sent-to-chenmo");

  const expandedSub = aliases.expandVerifiedTargets(["张伟民", "chenlin@other.com", "smith@acme.com"]);
  for (const needle of ["张伟", "lin", "it"]) {
    assert.equal(matchesTarget(needle, expandedSub, aliases), false);
  }
  assert.equal(matchesTarget("chenmo@acme.com", aliases.expandVerifiedTargets(["im_chenmo"]), aliases), true);

  assert.equal(normalizeFileScopeTarget("docs/Q4_Report.DOCX"), "file:docx:q4_report");
  const workHint = {
    counterparty_id: "",
    counterparty_name: "",
    topic_key: "",
    target_file_path: "项目A · docs/Contract.pdf",
  };
  const fileHints = extractTargetHints(
    [{ category: "workspace", external_object: "a/Budget2027.XLSX" }],
    [workHint]
  );
  assert.ok(fileHints.includes("file:xlsx:budget2027") && fileHints.includes("file:pdf:contract"));

  regSrc(s, "owner:work:shared", "agent_decision");
  const ownerOrig = addOrig(s, "owner-pref-orig", "偏好", {
    source_id: "owner:work:shared",
    origin_class: "owner",
  });
  const mkPref = (id: string, kind: "style" | "notification", k1: string, k2: string) => {
    const preference_json = JSON.stringify({
      v: 1,
      kind,
      applicability: "target",
      status: "active",
      evidenceKeys: [k1, k2],
    });
    return addFact(s, id, kind, "规则", ownerOrig, {
      fact_kind: "preference",
      basis_kind: "inferred",
      confidence: 0.8,
      scope_target: "chenmo@acme.com",
      preference_json,
    });
  };
  const stylePrefId = mkPref("pref-style", "style", "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb");
  const notifPrefId = mkPref("pref-notif", "notification", "cccccccccccccccc", "dddddddddddddddd");
  for (let i = 0; i < 14; i += 1) {
    addFact(s, `unrel-${i}`, `无关-${i}`, `无关 ${i}`, "mail-from-chenmo", {}, baseNow - (20 - i) * 60000);
  }
  const sel = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow,
    visible: () => true,
    hits: [],
    targets: ["im_chenmo"],
  });
  const selIds = sel.facts.map((f) => f.fact_id);
  assert.ok(selIds.includes(stylePrefId) && !selIds.includes(notifPrefId));
  assert.equal(sel.fallbackFactIds.size, 6);
});

test("Phase 1 + Phase 2: projectId global sources, 1-hop alias graph, S2 enforcement, reader scope, counter-evidence", async (t) => {
  const s = createStore(t);
  regSrc(s, "ws:proj1", "workspace", "work", "full", "proj-1");
  regSrc(s, "ws:proj2", "workspace", "work", "full", "proj-2");
  regSrc(s, "cal:work", "calendar");
  regSrc(s, "temp:remote", "temporary");

  const globalMailId = addOrig(s, "g-mail", "青鸾计划采购协议已确认", {
    actor_id: "linlan@acme.com",
    actor_name: "林岚",
    title: "青鸾计划合同",
    occurred_at: baseNow - 3 * hour,
  });
  const globalImAliasId = addOrig(s, "g-im", "收款账号尾号变更为 8821", {
    source_id: "cli:im",
    actor_id: "im_linlan",
    actor_name: "林岚",
    metadata_json: JSON.stringify({ audience: { email: "linlan@acme.com" } }),
    occurred_at: baseNow - 2 * hour,
  });
  for (const [id, source_id] of [
    ["p1-doc", "ws:proj1"],
    ["p2-doc", "ws:proj2"],
    ["cal-item", "cal:work"],
    ["temp-item", "temp:remote"],
  ] as const) {
    addOrig(s, id, `青鸾计划来自 ${source_id}`, { source_id, title: "青鸾计划记录" });
  }

  const qStr = JSON.stringify({ v: 1, text: "青鸾计划合同", related: true });
  const proj1Hits = searchLoomDetailed(s.db, qStr, {
    domain: "work",
    external: true,
    projectId: "proj-1",
    at: baseNow,
    knownAt: baseNow,
  });
  const hitIds = proj1Hits.hits.map((h) => h.id);
  assert.ok(hitIds.includes(globalMailId));
  assert.ok(
    proj1Hits.hits.some((h) => h.id === globalImAliasId && h.associationReason === "same_counterparty")
  );
  assert.ok(!hitIds.includes("p2-doc") && !hitIds.includes("cal-item") && !hitIds.includes("temp-item"));

  const cov = buildSourceCoverageSummary(s.db, {
    domain: "work",
    external: true,
    now: baseNow,
    projectId: "proj-1",
  });
  const covCats = cov.categories.map((c) => c.category);
  assert.ok(covCats.includes("mail") && covCats.includes("workspace"));
  assert.ok(!covCats.includes("calendar") && !covCats.includes("temporary"));

  const emptyStore = createStore(t);
  addOrig(emptyStore, "empty-first", "请核对首批订单", { ingest_status: "pending", occurred_at: baseNow });
  const stagesSeen: Request["stage"][] = [];
  const trackStage: LiteIO["infer"] = async (req) => {
    stagesSeen.push(req.stage);
    return "{}";
  };
  await runLoom(emptyStore, mkIo(baseNow + 1000, trackStage, { hasLightModel: true }));
  assert.deepEqual(stagesSeen, ["S2"]);

  regSrc(s, "owner:work:shared", "agent_decision");
  const globalRuleOrig = addOrig(s, "rule-o", "对外报价含税", {
    source_id: "owner:work:shared",
    origin_class: "owner",
  });
  const globalOwnerRule = addFact(s, "f-rule", "报价", "对外报价含税", globalRuleOrig, {
    fact_kind: "constraint",
    basis_kind: "owner",
  });
  const pairedSentReply = addOrig(s, "sent-r", "手机端已回复：同意按含税价签约", {
    source_id: "sent:corp",
    origin_class: "owner",
    actor_id: "me@acme.com",
    recipient_scope: "linlan@acme.com",
    thread_key: "th-ql",
    occurred_at: baseNow - 30 * 60000,
  });
  const incomingId = addOrig(s, "pm-1", "请问青鸾计划含税价是否确认？", {
    actor_id: "linlan@acme.com",
    actor_name: "林岚",
    thread_key: "th-ql",
    ingest_status: "pending",
    occurred_at: baseNow - 45 * 60000,
  });
  const pendingRow = loadOriginal(s.db, incomingId, "work")!;
  const readerBaseIo = mkIo(baseNow, undefined, {
    readerSources: new Set(["mail:corp"]),
    pairedReaderSources: new Map([["mail:corp", ["sent:corp"]]]),
  });
  const isolatedCtx = makeContext(s, readerBaseIo, "work", [pendingRow]);
  assert.ok(isolatedCtx.os.some((o) => o.original_id === pairedSentReply));
  assert.ok(!isolatedCtx.facts.some((f) => f.fact_id === globalOwnerRule));
  const primaryIo = { ...readerBaseIo, primaryLaneReaderSources: new Set(["mail:corp"]) };
  assert.ok(makeContext(s, primaryIo, "work", [pendingRow]).facts.some((f) => f.fact_id === globalOwnerRule));

  for (let i = 0; i < 45; i += 1)
    addWorkRow(s, `filler-${i}`, "open", `常规 ${i}`, `常规-${i}`, globalMailId);
  addWorkRow(s, "done-ql", "done", "完成青鸾计划签约", "青鸾计划", globalMailId, {
    cp: "im_linlan",
    at: baseNow - 2 * day,
  });

  const unrelatedOrig = addOrig(s, "unrelated-99", "周五茶水间供应水果", { occurred_at: baseNow - 5 * hour });
  addFact(s, "unrelated-fact", "茶水间福利", "周五供应水果", unrelatedOrig, {}, baseNow - 5 * hour);
  const anchorFact = addFact(s, "fact-ql-cap", "青鸾计划", "首付改为20%", globalRuleOrig, {
    fact_kind: "constraint",
    basis_kind: "owner",
    supersession_key: "edit:legacy-uuid-123",
    correction_note: "首付改为20%",
  });

  const grpOpts = { source_id: "cli:im", title: "部门项目讨论群", ingest_status: "pending" as const };
  const batchPending = Array.from(
    { length: 7 },
    (_, i) =>
      loadOriginal(
        s.db,
        addOrig(s, `gp-${i}`, `跟进 A${i}`, { ...grpOpts, origin_class: "group_or_cc" }),
        "work"
      )!
  );
  const item8Id = addOrig(s, "gp-8", "大家好，关于青鸾计划合同，谢谢刚才的回复！", {
    ...grpOpts,
    actor_id: "im_linlan",
    actor_name: "林岚",
  });
  const item8 = loadOriginal(s.db, item8Id, "work")!;
  batchPending.push(item8);

  assert.ok(extractHighSignalTermsForOriginal(item8, 3).some((term) => term.includes("青鸾")));
  const fullCtx = makeContext(s, mkIo(baseNow), "work", batchPending);
  assert.ok(fullCtx.works.some((w) => w.work_id === "done-ql"));
  assert.ok(fullCtx.os.some((o) => o.original_id === pairedSentReply));
  assert.ok(!fullCtx.os.some((o) => o.original_id === unrelatedOrig));
  const hasAnchor = fullCtx.candidateKeys?.some(
    (ck) =>
      ck.internalFactId === anchorFact &&
      ck.supersessionKey === "edit:legacy-uuid-123" &&
      ck.hasOwnerCorrection
  );
  assert.ok(hasAnchor);
});

test("Phase 1 + Phase 2: external_clip clamp, conflicting supersession_key flag, and LoomConsolidation", async (t) => {
  const s = createStore(t);
  regSrc(s, "capture:work", "capture");
  regSrc(s, "ws:live", "workspace", "work", "full", "p-live");

  addOrig(s, "clip-orig-1", "外部文章建议：差旅住宿预算上限为 1500 元。", {
    source_id: "capture:work",
    origin_class: "owner",
    metadata_json: JSON.stringify({ captureRole: "external_clip" }),
    ingest_status: "pending",
  });
  const addOp = (basisKind: string, supersessionKey: string, narrative: string) =>
    JSON.stringify({
      memoryOps: [
        {
          op: "add",
          factKind: "constraint",
          basisKind,
          topicKey: "差旅住宿",
          supersessionKey,
          narrative,
          citations: [{ originalId: "O1", quote: narrative }],
        },
      ],
    });
  await runLoom(
    s,
    mkIo(baseNow, async () => addOp("owner", "hotel_cap_v1", "差旅住宿预算上限为 1500 元"))
  );
  const clipFact = qGet<{ basis_kind: string; review_at: number | null }>(
    s,
    "SELECT basis_kind, review_at FROM narrative_facts WHERE topic_key='差旅住宿'"
  )!;
  assert.equal(clipFact.basis_kind, "evidence");
  assert.equal(clipFact.review_at, null);

  addOrig(s, "mail-drift-1", "通知：差旅住宿预算上限调整为 800 元。", {
    ingest_status: "pending",
    occurred_at: baseNow + 1000,
  });
  await runLoom(
    s,
    mkIo(baseNow + 2000, async () =>
      addOp("evidence", "drifted_hotel_budget_limit", "差旅住宿预算上限调整为 800 元")
    )
  );
  const driftRow = qGet<{ review_at: number | null }>(
    s,
    "SELECT review_at FROM narrative_facts WHERE supersession_key='drifted_hotel_budget_limit'"
  );
  assert.equal(driftRow?.review_at, baseNow + 2000);

  const mailOrigIds: string[] = [];
  for (let i = 1; i <= 6; i += 1) {
    const at = baseNow - (10 - i) * hour;
    const oid = addOrig(s, `ev-mail-${i}`, `玄武项目第 ${i} 阶段联调通过`, {
      source_id: i % 2 === 0 ? "cli:im" : "mail:corp",
      metadata_json: JSON.stringify({ reviewPending: 1 }),
      occurred_at: at,
    });
    mailOrigIds.push(oid);
    const cites = JSON.stringify([{ originalId: oid, quote: `第 ${i} 阶段联调通过` }]);
    addFact(
      s,
      `ev-fact-${i}`,
      "玄武联调",
      `玄武项目第 ${i} 阶段联调通过`,
      oid,
      { citations_json: cites },
      at
    );
  }
  const wsOrig = addOrig(s, "ev-ws", "工作区活文档草稿", {
    source_id: "ws:live",
    external_object: "xuanwu.md",
  });
  const wsFactId = addFact(s, "ev-fact-ws", "玄武联调", "活文档备注", wsOrig);
  const decOld = addFact(s, "dec-old", "玄武联调", "定于周五灰度上线", mailOrigIds[0]!, {
    fact_kind: "decision",
    supersession_key: "rel_a",
  });
  const decNew = addFact(s, "dec-new", "玄武联调", "改期至下周一上线", mailOrigIds[5]!, {
    fact_kind: "decision",
    supersession_key: "rel_b",
  });

  const clusters = selectConsolidationClusters(s.db, "work", baseNow + 5000, 2);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.foldableEvents.length, 6);
  assert.ok(!clusters[0]!.foldableEvents.some((f) => f.fact_id === wsFactId));
  assert.equal(shouldRunSleepConsolidation(s, mkIo(baseNow + 5000), "work", { minReviewPending: 6 }), true);

  const consJson = JSON.stringify({
    foldedSummary: { narrative: "玄武项目第 1 至第 6 阶段联调全部通过", tagsText: "玄武 联调" },
    reconciledDecisions: [{ keepFactId: "D2", retireFactIds: ["D1"], supersessionKey: "xuanwu_release" }],
  });
  const consRes = await consolidateDomainMemory(
    s,
    mkIo(baseNow + 5000, async () => consJson),
    "work"
  );
  assert.equal(consRes.foldedEventCount, 6);
  assert.equal(consRes.reconciledDecisionCount, 1);
  const summaryId = consRes.summaryFactIds[0]!;
  const factCol = <T>(sql: string, id: string) => qGet<T>(s, sql, id);
  assert.equal(
    factCol<{ r: number | null }>("SELECT recorded_until AS r FROM narrative_facts WHERE fact_id=?", wsFactId)
      ?.r,
    null
  );
  assert.equal(
    factCol<{ n: number }>("SELECT COUNT(*) AS n FROM narrative_facts WHERE superseded_by=?", summaryId)?.n,
    6
  );
  assert.equal(
    factCol<{ b: string }>("SELECT superseded_by AS b FROM narrative_facts WHERE fact_id=?", decOld)?.b,
    decNew
  );

  s.retire(mailOrigIds[1]!, baseNow + 10000, "withdrawn");
  assert.notEqual(
    factCol<{ r: number | null }>(
      "SELECT recorded_until AS r FROM narrative_facts WHERE fact_id=?",
      summaryId
    )?.r,
    null
  );
  const activeSql =
    "SELECT COUNT(*) AS n FROM narrative_facts WHERE domain='work' AND topic_key='玄武联调' AND fact_kind='event' AND recorded_until IS NULL";
  assert.equal(qGet<{ n: number }>(s, activeSql)?.n, 6);
});

test("Phase 2: LoomCoordination zero-LLM pre-filter + busy time conflict, and LoomShortFts O(1) triggers", async (t) => {
  const dbPath = join(isolatedRoot(t), "short-fts-v2.sqlite");
  const s = createStore(t, dbPath);
  regSrc(s, "mail:personal", "mail", "personal");
  regSrc(s, "cal:personal-full", "calendar", "personal");
  regSrc(s, "cal:personal-busy", "calendar", "personal", "local_only");

  addOrig(s, "p-unrel", "超市积分 320 分", {
    source_id: "mail:personal",
    domain: "personal",
    occurred_at: baseNow - 8 * day,
  });
  const wRoutine = addOrig(s, "w-routine", "构建流水线单测全部通过", {
    ingest_status: "pending",
    occurred_at: baseNow,
  });
  let coordCalls = 0;
  const routineIo = mkIo(
    baseNow,
    async () => {
      coordCalls += 1;
      return JSON.stringify({ links: [] });
    },
    { crossDomain: true }
  );
  const routineCtx = makeContext(s, routineIo, "work", [loadOriginal(s.db, wRoutine, "work")!]);
  assert.equal(await coordinateDomains(s, routineIo, routineCtx), undefined);
  assert.equal(coordCalls, 0);

  const calMeta = (start: string, end: string) =>
    JSON.stringify({ calendar: { start, end, cancelled: false } });
  addOrig(s, "p-busy-secret", "下午就诊 TOP_SECRET_DENTIST", {
    source_id: "cal:personal-busy",
    domain: "personal",
    title: "私密口腔科 TOP_SECRET_DENTIST",
    metadata_json: calMeta(
      new Date(2026, 11, 24, 14, 30, 0).toISOString(),
      new Date(2026, 11, 24, 16, 0, 0).toISOString()
    ),
    occurred_at: baseNow - 40 * day,
  });
  const wMeet = addOrig(s, "w-meet", "定于 2026-12-24 15:00-16:00 召开供应商终审视频会。", {
    ingest_status: "pending",
    occurred_at: baseNow,
  });
  const meetingCtx = makeContext(s, routineIo, "work", [loadOriginal(s.db, wMeet, "work")!]);
  const busyCoord = await coordinateDomains(s, routineIo, meetingCtx);
  assert.equal(coordCalls, 0);
  assert.deepEqual(busyCoord, [{ id: "O1", kind: "time_conflict", support: "schedule" }]);
  assert.doesNotMatch(JSON.stringify(busyCoord), /TOP_SECRET_DENTIST|口腔科/);

  addOrig(s, "p-old-cal", "学校礼堂家长会", {
    source_id: "cal:personal-full",
    domain: "personal",
    title: "孩子家长会",
    metadata_json: calMeta(
      new Date(2026, 11, 24, 14, 0, 0).toISOString(),
      new Date(2026, 11, 24, 15, 30, 0).toISOString()
    ),
    occurred_at: baseNow - 35 * day,
  });
  const seenPrompts: string[] = [];
  const linkJson = JSON.stringify({
    links: [{ current: "O1", other: "P1", kind: "time_conflict", support: "schedule" }],
  });
  const bothCoord = await coordinateDomains(
    s,
    {
      ...routineIo,
      infer: async (req) => {
        seenPrompts.push(req.input);
        return linkJson;
      },
    },
    meetingCtx
  );
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0]!, /孩子家长会/);
  assert.doesNotMatch(seenPrompts[0]!, /TOP_SECRET_DENTIST/);
  assert.ok(bothCoord?.some((c) => c.id === "O1" && c.kind === "time_conflict"));

  addOrig(s, "short-preexisting", "包含青鸾与林岚记录", { occurred_at: baseNow });
  const shortId = addOrig(s, "short-fts-row", "包含虎鲸专名", { occurred_at: baseNow });
  s.close();
  const reopened = new LoomLiteDb(dbPath);
  t.after(() => reopened.close());
  ensureShortFts(reopened.db, ["青鸾", "林岚", "虎鲸"]);
  const coveredCount = () =>
    Number(qGet<{ n: number }>(reopened, "SELECT COUNT(*) AS n FROM temp.lite_bi_covered")?.n ?? 0);
  const coveredBefore = coveredCount();
  assert.ok(coveredBefore >= 3);
  assert.equal(searchLoom(reopened.db, "虎鲸", { domain: "work", at: baseNow, knownAt: baseNow }).length, 1);

  reopened.db.prepare("UPDATE originals SET raw_text='改为海豚专名' WHERE original_id=?").run(shortId);
  assert.equal(coveredCount(), coveredBefore);
  const dirtySql =
    "SELECT 1 FROM temp.lite_bi_dirty WHERE kind=0 AND row_id=(SELECT rowid FROM originals WHERE original_id=?)";
  assert.equal(qGet(reopened, dirtySql, shortId), undefined);
  assert.equal(searchLoom(reopened.db, "虎鲸", { domain: "work", at: baseNow, knownAt: baseNow }).length, 0);
  assert.equal(searchLoom(reopened.db, "海豚", { domain: "work", at: baseNow, knownAt: baseNow }).length, 1);

  const coveredBeforeRetire = coveredCount();
  assert.ok(coveredBeforeRetire >= coveredBefore);
  reopened.retire(shortId, baseNow + 1000);
  assert.equal(coveredCount(), coveredBeforeRetire);
  assert.equal(
    searchLoom(reopened.db, "海豚", { domain: "work", at: baseNow + 2000, knownAt: baseNow + 2000 }).length,
    0
  );
});

test("Phase 1: Cold >180d fullDigest lookback in CoreLookback/LiteSources/EvidenceReader and Office (.xlsx) lookback", async (t) => {
  const baseTarget = {
    source: "workspace:abc",
    object: "old.txt",
    version: hash("ver"),
    origin: key("origin"),
    when: "2026-05-01T00:00:00.000Z",
    start: 0,
    end: 1800,
    digest: hash("prefix"),
  };
  assert.equal(lookbackTarget.safeParse(baseTarget).success, false);
  assert.equal(lookbackTarget.safeParse({ ...baseTarget, fullDigest: hash("full") }).success, true);

  const { rt, selection } = await runtime(t);
  const project = rt.db.listProjects()[0]!;
  const coldDate = new Date(Date.now() - 200 * dayMs);
  const coldTxtPath = join(project.path, "cold_contract.txt");
  const fullTxtBody = `${"历史合同前置背景条款说明段落。".repeat(65)}【尾部关键违约金条款：违约方须赔偿合同总额之 25%】`;
  await writeFile(coldTxtPath, fullTxtBody, "utf8");
  await utimes(coldTxtPath, coldDate, coldDate);

  const coldXlsxPath = join(project.path, "cold_budget.xlsx");
  const wb = new Excel.Workbook();
  const ws = wb.addWorksheet("年度预算");
  ws.addRow(["科目", "金额"]);
  ws.addRow(["星海算力专项", 860000]);
  ws.addRow(["备用金说明", "尾部备注：需法务双签生效".repeat(45)]);
  await wb.xlsx.writeFile(coldXlsxPath);
  await utimes(coldXlsxPath, coldDate, coldDate);

  const accessWithOffice = await findAccess(rt, { ...selection, officeProjectIds: [project.id] }, 0, true);
  const wsBind = await projectBinding(project, "work", "", true);
  const xlsxSample = {
    ...baseTarget,
    source: wsBind.source,
    object: "cold_budget.xlsx",
    origin: key(wsBind.source, wsBind.fingerprint, "cold_budget.xlsx", baseTarget.version),
    fullDigest: hash("full"),
  };
  assert.equal(validTarget(wsBind, xlsxSample, { allowOffice: true }), true);
  assert.equal(validTarget(wsBind, xlsxSample, { allowOffice: false }), false);

  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  syncLiteSources(store, accessWithOffice);

  const ingestWs = (
    text: string,
    obj: string,
    stamp: string,
    whenMs: number,
    ver: string,
    ingest_status: "processed" | "pending" = "processed"
  ) =>
    store.ingest({
      ...toLiteOriginal(wsBind, sampleOriginal(text, obj, { stamp, when: iso(whenMs), version: ver })),
      ingest_status,
    });
  const compactSql =
    "UPDATE originals SET raw_text=substr(raw_text,1,420), metadata_json=json_set(metadata_json,'$.compacted',json('true'),'$.fullDigest',?,'$.fullLength',?) WHERE original_id=?";
  const compactCold = (id: string, fullText: string) =>
    store.db.prepare(compactSql).run(hash(fullText), fullText.length, id);

  const txtInfo = await stat(coldTxtPath);
  const txtStamp = workspaceFileStamp(txtInfo);
  const txtId = ingestWs(
    fullTxtBody,
    "cold_contract.txt",
    txtStamp,
    txtInfo.mtimeMs,
    hash(fullTxtBody, txtStamp)
  );
  compactCold(txtId, fullTxtBody);

  const rawXlsxBytes = await readFile(coldXlsxPath);
  const xlsxInfo = await stat(coldXlsxPath);
  const decoded = await readOfficeText("cold_budget.xlsx", rawXlsxBytes, AbortSignal.timeout(10000));
  const cStamp = officeStamp + workspaceFileStamp(xlsxInfo) + (decoded.partial ? ":partial" : "");
  const cVer = hash(cStamp, createHash("sha256").update(rawXlsxBytes).digest("hex"), decoded.text);
  const coldXlsxId = ingestWs(decoded.text, "cold_budget.xlsx", cStamp, xlsxInfo.mtimeMs, cVer);
  compactCold(coldXlsxId, decoded.text);

  const lookSession = new ReadSession(rt, accessWithOffice);
  try {
    const lookedUp = await lookupLiteOriginals(store, lookSession, [txtId, coldXlsxId]);
    assert.equal(lookedUp[0]!.text, fullTxtBody);
    assert.equal(lookedUp[1]!.text, decoded.text);

    const compactedOrig = loadOriginal(store.db, txtId, "work")!;
    assert.equal(compactedOrig.raw_text.length, 420);
    let evalTurn = 0;
    const cite = [{ originalId: "O2", quote: "违约方须赔偿合同总额之 25%" }];
    const op = {
      op: "add",
      factKind: "constraint",
      basisKind: "evidence",
      topicKey: "违约金",
      narrative: "赔偿总额 25%",
      citations: cite,
    };
    const lookQuoteOp = JSON.stringify({ memoryOps: [op] });
    const lookup = async (ids: string[]) => {
      const s2 = new ReadSession(rt, accessWithOffice);
      try {
        return await lookupLiteOriginals(store, s2, ids);
      } finally {
        s2.close();
      }
    };
    const infer: LiteIO["infer"] = async () => {
      evalTurn += 1;
      return evalTurn === 1 ? JSON.stringify({ lookup: ["O2"] }) : lookQuoteOp;
    };
    const io = mkIo(Date.now(), infer, { lookup });
    const trigId = ingestWs("请复核违约金", "trig.txt", txtStamp, Date.now() - 1000, hash("t"), "pending");
    const ctx = makeContext(store, io, "work", [loadOriginal(store.db, trigId, "work")!]);
    ctx.os = [ctx.pending[0]!, compactedOrig];
    const out = await evaluate(store, io, ctx);
    assert.equal(out.memoryOps.length, 1);
    assert.equal(ctx.evidenceIssue, undefined);
  } finally {
    lookSession.close();
  }

  const accessNoOffice = await findAccess(rt, { ...selection, officeProjectIds: [] }, 0, true);
  syncLiteSources(store, accessNoOffice);
  const noOfficeSession = new ReadSession(rt, accessNoOffice);
  try {
    const [blockedXlsx] = await lookupLiteOriginals(store, noOfficeSession, [coldXlsxId]);
    assert.ok(blockedXlsx?.gap && blockedXlsx.text === undefined);
  } finally {
    noOfficeSession.close();
  }
});
