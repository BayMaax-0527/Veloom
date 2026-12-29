import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Binding } from "@veloom/context-loom/core/Contracts";
import { hash } from "@veloom/context-loom/core/Contracts";
import {
  consolidateDomainMemory,
  selectConsolidationClusters,
} from "@veloom/context-loom/lite/LoomConsolidation";
import { makeContext } from "@veloom/context-loom/lite/LoomContextBuilder";
import { selectApplicableFacts } from "@veloom/context-loom/lite/LoomContextSelection";
import { coordinateDomains, extractOriginalTimeWindows } from "@veloom/context-loom/lite/LoomCoordination";
import {
  type EntityAliasIndex,
  queryVerifiedVoiceSamples,
  resolveEntityAliases,
} from "@veloom/context-loom/lite/LoomEntityAliases";
import {
  type LiteDomain,
  type LiteFact,
  type LiteOriginal,
  LoomLiteDb,
} from "@veloom/context-loom/lite/LoomLiteDb";
import { pendingDirectory, reviewChanges } from "@veloom/context-loom/lite/LoomReview";
import { isVisible, searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { queryCounterEvidenceOriginals } from "@veloom/context-loom/lite/LoomSearchGraph";
import { evaluate, runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { getWork, type LiteIO, original as loadOriginal, steps } from "@veloom/context-loom/lite/LoomWork";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const BASE_NOW = +new Date("2026-12-22T10:00:00+08:00");

function regSrc(
  s: LoomLiteDb,
  source_id: string,
  category: string,
  domain: LiteDomain = "work",
  access_tier: "full" | "local_only" = "full",
  project_scope_id: string | null = null,
  collection_state: "active" | "paused" | "removed" | "restored" = "active"
) {
  s.source({ source_id, category, domain, collection_state, access_tier, project_scope_id });
}

function createStore(t: TestContext, file = ":memory:"): LoomLiteDb {
  const store = new LoomLiteDb(file);
  t.after(() => store.close());
  regSrc(store, "mail:corp", "mail");
  regSrc(store, "sent:corp", "sent");
  regSrc(store, "cli:im", "cli");
  regSrc(store, "owner:work:shared", "agent_decision");
  return store;
}

function addOrig(s: LoomLiteDb, id: string, raw_text: string, opts: Partial<LiteOriginal> = {}): string {
  const at = opts.occurred_at ?? BASE_NOW - HOUR;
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
    observed_at: opts.observed_at ?? at,
    ingest_status: "processed",
    ...opts,
  });
}

const addIm = (s: LoomLiteDb, id: string, text: string, opts: Partial<LiteOriginal>) =>
  addOrig(s, id, text, { source_id: "cli:im", ...opts });

const addSent = (s: LoomLiteDb, id: string, text: string, rcpt: string, extra: Partial<LiteOriginal> = {}) =>
  addOrig(s, id, text, {
    source_id: "sent:corp",
    origin_class: "owner",
    actor_id: "me@acme.com",
    recipient_scope: rcpt,
    ...extra,
  });

function addFact(
  s: LoomLiteDb,
  id: string,
  topic_key: string,
  narrative: string,
  origId: string,
  opts: Partial<LiteFact> = {},
  at = BASE_NOW - HOUR
): string {
  const citations_json = opts.citations_json ?? JSON.stringify([{ originalId: origId }]);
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
    { invalidate: false }
  );
}

function addWork(s: LoomLiteDb, id: string, topic: string, origId: string, nextSteps: object = {}) {
  const at = BASE_NOW - HOUR;
  const cols =
    "work_id,domain,item_kind,origin,revision,progress_state,title,topic_key,counterparty_id,thread_key,next_steps_json,citations_json,evidence_orig_id,created_at,updated_at";
  const sql = `INSERT INTO work_items(${cols}) VALUES(?,'work','owner_todo','inferred',1,'open',?,?,'','',?,?,?,?,?)`;
  const cites = JSON.stringify([{ originalId: origId }]);
  s.db.prepare(sql).run(id, id, topic, JSON.stringify(nextSteps), cites, origId, at, at);
}

function qOne<T>(s: LoomLiteDb, sql: string, ...args: Array<string | number>): T | undefined {
  return s.db.prepare(sql).get(...args) as unknown as T | undefined;
}

const liveCount = (s: LoomLiteDb, topic: string) =>
  qOne<{ n: number }>(
    s,
    "SELECT COUNT(*) AS n FROM narrative_facts WHERE topic_key=? AND recorded_until IS NULL",
    topic
  )?.n ?? 0;

function mkIo(now: number, infer: LiteIO["infer"] = async () => "{}", extra: Partial<LiteIO> = {}): LiteIO {
  return { now, owner: "王经理", role: "采购", infer, ...extra };
}

const EMPTY_OUTCOME = {
  memoryOps: [],
  workOps: [],
  workDecisions: [],
  citations: [],
  factRefs: [],
  lookup: [],
  readMore: [],
  stopReading: [],
  foregroundRefs: [],
  quietOverride: false,
};

test("P1-1: untrusted mail senderName, unkeyed connector actor_id, owner Rule 1, generic email paths", async (t) => {
  const s = createStore(t);
  const mMeta = (senderName: string) => JSON.stringify({ mail: { account: "me@acme.com", senderName } });
  addOrig(s, "mail-spoof", "转款", {
    actor_id: "attacker@vendor.com",
    actor_name: "attacker@vendor.com",
    metadata_json: mMeta("张总"),
  });
  addSent(s, "sent-cm", "请看附件", "chenmo@acme.com", {
    metadata_json: JSON.stringify({ mail: { account: "me@acme.com", sentBySelf: true } }),
  });
  addOrig(s, "mail-cm", "收到", {
    actor_id: "chenmo@acme.com",
    actor_name: "chenmo@acme.com",
    metadata_json: mMeta("陈默"),
  });
  for (const [id, email] of [
    ["im-u1", "zhangwei1@acme.com"],
    ["im-u2", "zhangwei2@acme.com"],
  ] as const) {
    const metadata_json = JSON.stringify({ audience: { email } });
    addIm(s, id, "方案", { actor_id: "张伟", actor_name: "张伟", metadata_json });
  }
  const ownMeta = JSON.stringify({
    audience: { actorId: "im_owner_self", email: "colleague@acme.com", sentBySelf: true },
  });
  addIm(s, "im-own", "我跟进", {
    origin_class: "owner",
    actor_id: "im_owner_self",
    actor_name: "王经理",
    metadata_json: ownMeta,
  });

  const a = resolveEntityAliases(s.db, { domain: "work", external: true, now: BASE_NOW });
  assert.equal(a.areVerifiedSameEntity("张总", "attacker@vendor.com"), false);
  assert.equal(a.verifiedAliasesOf("attacker@vendor.com").has("张总"), false);
  assert.equal(a.areVerifiedSameEntity("陈默", "chenmo@acme.com"), true);
  assert.equal(a.areVerifiedSameEntity("zhangwei1@acme.com", "zhangwei2@acme.com"), false);
  assert.equal(a.areVerifiedSameEntity("张伟", "zhangwei1@acme.com"), false);
  assert.equal(a.areVerifiedSameEntity("张伟", "张伟"), false);
  assert.equal(a.isAmbiguousAlias("张伟"), true);
  assert.equal(a.areVerifiedSameEntity("im_owner_self", "colleague@acme.com"), false);

  const binding: Binding = {
    source: "cli:ding",
    category: "cli",
    label: "cli:ding",
    account: "a1",
    domain: "work",
    fingerprint: hash("cli:ding"),
  };
  const items = [
    {
      id: "r1",
      sender: "张伟",
      user: { email: "owner@acme.com" },
      email: "group@acme.com",
      text: "测试",
      createdAt: "2026-12-22T01:00:00Z",
      threadId: "t1",
    },
    {
      id: "r2",
      sender: "林岚",
      senderId: "u_linlan",
      from: { address: "LinLan@Acme.com" },
      text: "测试2",
      createdAt: "2026-12-22T01:01:00Z",
      threadId: "t1",
    },
  ];
  const cap = {
    option: { grant: { account: "a1" }, events: false },
    paths: {},
    maxPages: 2,
    cost: 1,
    list: async () => ({ hasMore: false, items }),
  };
  const gate = { check: () => {}, available: () => true, verify: async () => {} };
  const pages = [];
  for await (const p of readRows(
    cap as unknown as Parameters<typeof readRows>[0],
    binding,
    "2026-12-22T02:00:00.000Z",
    [],
    gate as unknown as Parameters<typeof readRows>[4]
  ))
    pages.push(p);
  assert.equal(pages[0]!.items[0]!.audience?.email, undefined);
  assert.equal(pages[0]!.items[1]!.audience?.email, "linlan@acme.com");
});

test("P1-2: Rule 2 rejects negations, multi-person prose, substring ASCII IDs, inactive/local_only cites", (t) => {
  const s = createStore(t);
  regSrc(s, "owner:work:local", "agent_decision", "work", "local_only");
  const actors = [
    ["im-zw", "im_zw", "张伟"],
    ["im-lh", "im_lh", "李华"],
    ["im-zs", "im_zs", "张三"],
    ["im-ww", "im_ww", "王五"],
    ["im-li", "li", "李明"],
    ["im-hr", "hr", "人事"],
    ["im-cm", "im_chenmo", "陈默"],
  ] as const;
  for (const [id, actor_id, actor_name] of actors) addIm(s, id, "同步", { actor_id, actor_name });
  const ownOk = addOrig(s, "own-ok", "确认", { source_id: "owner:work:shared", origin_class: "owner" });
  const ownRet = addOrig(s, "own-ret", "撤回", { source_id: "owner:work:shared", origin_class: "owner" });
  const ownLoc = addOrig(s, "own-loc", "本机", { source_id: "owner:work:local", origin_class: "owner" });
  const oFact = (id: string, topic: string, text: string, orig: string, extra: Partial<LiteFact> = {}) =>
    addFact(s, id, topic, text, orig, { basis_kind: "owner", ...extra });

  oFact("f-neg1", "同人", "张伟和李华不是同一人，请勿混淆", ownOk, { supersession_key: "alias:d" });
  oFact("f-neg2", "alias", "im_zs and im_ww are not the same person", ownOk);
  oFact("f-prose", "周会", "今天张三、李华和王五开会，王五的邮箱是 wangwu@partner.org", ownOk);
  oFact("f-bnd", "别名", "alice@acme.com 和 christopher@acme.com 是同一人", ownOk, {
    supersession_key: "alias:a",
  });
  oFact("f-ok2", "联系人", "陈默的邮箱是 chenmo@partner.org", ownOk);
  oFact("f-ret", "别名", "ret_a@acme.com 和 ret_b@acme.com 是同一人", ownRet, {
    supersession_key: "alias:r",
  });
  s.retire(ownRet, BASE_NOW - 1000, "withdrawn");
  const baseF = oFact("f-base", "记录", "核对联系人", ownOk);
  oFact("f-tr", "别名", "trans_a@acme.com 和 trans_b@acme.com 是同一人", ownOk, {
    supersession_key: "alias:t",
    citations_json: JSON.stringify([{ factId: baseF }]),
  });
  oFact("f-loc", "别名", "loc_a@acme.com 和 loc_b@acme.com 是同一人", ownLoc, {
    supersession_key: "alias:l",
  });

  const ext = resolveEntityAliases(s.db, { domain: "work", external: true, now: BASE_NOW });
  const checks = [
    ["im_zw", "im_lh", false],
    ["im_zs", "im_ww", false],
    ["im_zs", "wangwu@partner.org", false],
    ["alice@acme.com", "christopher@acme.com", true],
    ["li", "alice@acme.com", false],
    ["hr", "christopher@acme.com", false],
    ["im_chenmo", "chenmo@partner.org", true],
    ["ret_a@acme.com", "ret_b@acme.com", false],
    ["trans_a@acme.com", "trans_b@acme.com", true],
    ["loc_a@acme.com", "loc_b@acme.com", false],
  ] as const;
  for (const [x, y, want] of checks) assert.equal(ext.areVerifiedSameEntity(x, y), want, `${x}<->${y}`);
  const loc = resolveEntityAliases(s.db, { domain: "work", external: false, now: BASE_NOW });
  assert.equal(loc.areVerifiedSameEntity("loc_a@acme.com", "loc_b@acme.com"), true);
});

test("P1-3: anchorRows & Step 2/3 enforce preference/target isolation and anchor priority order", (t) => {
  const s = createStore(t);
  const ownO = addOrig(s, "own-p13", "规则", { source_id: "owner:work:shared", origin_class: "owner" });
  const pendId = addOrig(s, "pend-alice", "关于星云交付进度请确认", {
    actor_id: "alice@acme.com",
    actor_name: "Alice",
    ingest_status: "pending",
    occurred_at: BASE_NOW,
  });
  const cePref = JSON.stringify({
    v: 1,
    applicability: "target",
    status: "active",
    evidenceKeys: ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
    counterexampleKeys: ["cccccccccccccccc"],
  });
  const bob = { scope_target: "bob@acme.com" };
  const alice = { scope_target: "alice@acme.com" };
  addFact(s, "a-bob-p", "星云交付", "给Bob发英文", ownO, {
    ...bob,
    fact_kind: "preference",
    basis_kind: "owner",
    supersession_key: "p:b",
  });
  addFact(s, "a-low-p", "星云交付", "低置信偏好", ownO, {
    ...alice,
    fact_kind: "preference",
    basis_kind: "inferred",
    confidence: 0.25,
    supersession_key: "p:l",
  });
  addFact(s, "a-ce-p", "星云交付", "带反例偏好", ownO, {
    ...alice,
    fact_kind: "preference",
    basis_kind: "inferred",
    confidence: 0.9,
    supersession_key: "p:c",
    preference_json: cePref,
  });
  addFact(s, "a-bob-c", "星云交付", "Bob专属约束", ownO, {
    ...bob,
    fact_kind: "constraint",
    supersession_key: "c:b",
  });
  const mailO = addOrig(s, "mail-p13", "星云通知", { actor_id: "alice@acme.com", actor_name: "Alice" });
  addFact(s, "a-old", "星云交付", "较早口径", mailO, { supersession_key: "s:1" }, BASE_NOW - 3 * HOUR);
  addFact(s, "a-new", "星云交付", "最新口径", mailO, { supersession_key: "s:2" }, BASE_NOW - HOUR);
  addWork(s, "w-xy", "星云交付", pendId);
  s.db.prepare("UPDATE work_items SET counterparty_id='alice@acme.com' WHERE work_id='w-xy'").run();

  const ctx = makeContext(s, mkIo(BASE_NOW), "work", [loadOriginal(s.db, pendId, "work")!]);
  const ids = ctx.facts.map((f) => f.fact_id);
  for (const id of ["a-bob-p", "a-low-p", "a-ce-p", "a-bob-c"]) assert.equal(ids.includes(id), false);
  assert.ok(ids.includes("a-new") && ids.includes("a-old"));
  assert.ok(ids.indexOf("a-new") < ids.indexOf("a-old"));

  addFact(s, "fb-bob-d", "其他主题", "Bob专属决定", mailO, { ...bob, fact_kind: "decision" });
  const sel = selectApplicableFacts(s.db, {
    domain: "work",
    now: BASE_NOW,
    visible: () => true,
    hits: [],
    targets: ["alice@acme.com"],
  });
  assert.equal(
    sel.facts.some((f) => f.fact_id === "fb-bob-d" || f.fact_id === "a-bob-c"),
    false
  );
});

test("P1-4: topic-only invalidation isolates local_only/restored facts and exact project_scope_id", (t) => {
  const s = createStore(t);
  regSrc(s, "ws:local", "workspace", "work", "local_only", null);
  regSrc(s, "ws:restored", "workspace", "work", "full", null, "active");
  regSrc(s, "ws:projA", "workspace", "work", "full", "proj-A");
  regSrc(s, "ws:projB", "workspace", "work", "full", "proj-B");

  const gMail = addOrig(s, "o-gm", "星辰采购邮件");
  const locO = addOrig(s, "o-loc", "星辰机密", { source_id: "ws:local" });
  const restO = addOrig(s, "o-rest", "星辰历史", { source_id: "ws:restored" });
  const pAO = addOrig(s, "o-pA", "星辰A", { source_id: "ws:projA" });
  const pBO = addOrig(s, "o-pB", "星辰B", { source_id: "ws:projB" });

  addWork(s, "w-gm", "星辰采购", gMail, { notifyAt: BASE_NOW + HOUR });
  const cardId = s.card(
    {
      domain: "work",
      work_id: "w-gm",
      work_revision: 1,
      dedupe_key: "c-gm",
      title: "星辰采购",
      prepared_summary: "报价",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: gMail }]),
    },
    BASE_NOW - HOUR
  );
  addWork(s, "w-pA", "星辰采购", pAO, { notifyAt: BASE_NOW + HOUR });
  addWork(s, "w-pB", "星辰采购", pBO, { notifyAt: BASE_NOW + HOUR });

  const locF = addFact(s, "f-loc4", "星辰采购", "底价100万", locO, { fact_kind: "constraint" });
  s.correct(locF, "底价95万", BASE_NOW - HOUR, BASE_NOW);
  assert.equal(getWork(s.db, "w-gm")!.revision, 1);
  assert.equal(steps(getWork(s.db, "w-gm")!).notifyAt, BASE_NOW + HOUR);
  assert.equal(
    qOne<{ c: string }>(s, "SELECT card_state c FROM work_cards WHERE card_id=?", cardId)?.c,
    "open"
  );

  const restF = addFact(s, "f-rest4", "星辰采购", "历史口径", restO);
  regSrc(s, "ws:restored", "workspace", "work", "full", null, "restored");
  s.withdrawFact(restF, BASE_NOW + 1000);
  assert.equal(getWork(s.db, "w-gm")!.revision, 1);

  const pBF = addFact(s, "f-pB4", "星辰采购", "B预算50万", pBO, { fact_kind: "constraint" });
  s.correct(pBF, "B预算40万", BASE_NOW - HOUR, BASE_NOW + 2000);
  const gmAfter = getWork(s.db, "w-gm")!;
  assert.equal(gmAfter.revision, 1);
  assert.equal(
    isVisible(s.db, gmAfter.citations_json, { domain: "work", external: true, projectId: "proj-A" }),
    true
  );
  assert.equal(getWork(s.db, "w-pA")!.revision, 1);
  assert.equal(getWork(s.db, "w-pB")!.revision, 2);
  assert.equal(steps(getWork(s.db, "w-pB")!).invalidated, 1);
});

test("P1-5: 0-processed no 12h lock, focus gates periodic review, periodic does not starve consolidation", async (t) => {
  const s = createStore(t);
  for (let i = 1; i <= 16; i += 1) {
    const at = BASE_NOW - (20 - i) * HOUR;
    const source_id = i % 2 === 0 ? "cli:im" : "mail:corp";
    const metadata_json = JSON.stringify({ reviewPending: 1 });
    const oid = addOrig(s, `p5-o-${i}`, `曙光联调阶段 ${i}`, { source_id, metadata_json, occurred_at: at });
    if (i <= 6) addFact(s, `p5-e-${i}`, "曙光联调", `曙光第 ${i} 次联调完成`, oid, {}, at);
  }

  const zero = await consolidateDomainMemory(
    s,
    mkIo(BASE_NOW, async () => "{}", { remainingCalls: () => 0 }),
    "work"
  );
  assert.equal(zero.clustersProcessed, 0);
  const cur = qOne<{ t: number }>(
    s,
    "SELECT last_synced_at t FROM sources_cursor WHERE source_id='consolidate:work'"
  );
  assert.equal(cur?.t ?? 0, 0);

  regSrc(s, "review:work", "agent_decision", "work", "full", null, "paused");
  s.db
    .prepare("UPDATE sources_cursor SET last_synced_at=? WHERE source_id='review:work'")
    .run(BASE_NOW - HOUR);
  let focusedCalls = 0;
  await reviewChanges(
    s,
    mkIo(BASE_NOW, async () => "{}", { review: true, focus: ["mail:corp"] }),
    "work",
    [],
    makeContext,
    async () => {
      focusedCalls += 1;
      return EMPTY_OUTCOME;
    }
  );
  assert.equal(focusedCalls, 0);

  const prompts: string[] = [];
  const consReply = JSON.stringify({
    foldedSummary: { narrative: "曙光 1-6 阶段联调完成", tagsText: "曙光" },
    reconciledDecisions: [],
  });
  await runLoom(
    s,
    mkIo(
      BASE_NOW,
      async (req) => {
        prompts.push(req.system);
        return req.system.includes("睡眠期主题记忆整合")
          ? consReply
          : JSON.stringify({ memoryOps: [], workOps: [], workDecisions: [] });
      },
      { review: true }
    )
  );
  assert.ok(prompts.some((p) => p.includes("定向复核")));
  assert.ok(prompts.some((p) => p.includes("睡眠期主题记忆整合")));
  assert.equal(liveCount(s, "曙光联调"), 1);
});

test("P1-6: project-partitioned consolidation, keep supersession_key/review_at, 3 recovery paths", async (t) => {
  const dbPath = join(isolatedRoot(t), "p1-6-recovery.sqlite");
  const s = createStore(t, dbPath);
  regSrc(s, "ws:projA", "workspace", "work", "full", "proj-A");
  regSrc(s, "ws:projB", "workspace", "work", "full", "proj-B");

  addFact(s, "d-pA", "发布策略", "A灰度", addOrig(s, "p6-a", "A", { source_id: "ws:projA" }), {
    fact_kind: "decision",
  });
  addFact(s, "d-pB", "发布策略", "B全量", addOrig(s, "p6-b", "B", { source_id: "ws:projB" }), {
    fact_kind: "decision",
  });
  assert.equal(selectConsolidationClusters(s.db, "work", BASE_NOW, 4).length, 0);

  const futureVerify = BASE_NOW + 5 * DAY;
  addFact(s, "d-g1", "部署窗口", "周三", addOrig(s, "p6-g1", "旧"), {
    fact_kind: "decision",
    supersession_key: "old_k",
  });
  addFact(s, "d-g2", "部署窗口", "周五", addOrig(s, "p6-g2", "新"), {
    fact_kind: "decision",
    supersession_key: "keep_k",
    review_json: JSON.stringify({ verifyAt: futureVerify }),
  });
  const recJson = JSON.stringify({
    reconciledDecisions: [{ keepFactId: "D2", retireFactIds: ["D1"], supersessionKey: "override_k" }],
  });
  await consolidateDomainMemory(
    s,
    mkIo(BASE_NOW, async () => recJson),
    "work"
  );
  const kept = qOne<{ k: string; r: number | null }>(
    s,
    "SELECT supersession_key k, review_at r FROM narrative_facts WHERE fact_id='d-g2'"
  )!;
  assert.equal(kept.k, "keep_k");
  assert.equal(kept.r, futureVerify);

  const seedFolded = async (prefix: string) => {
    const oids: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const at = BASE_NOW - (10 - i) * HOUR;
      const oid = addOrig(s, `${prefix}-o-${i}`, `${prefix} ${i}`, { occurred_at: at });
      oids.push(oid);
      addFact(s, `${prefix}-f-${i}`, prefix, `${prefix} 节点 ${i}`, oid, {}, at);
    }
    const foldJson = JSON.stringify({
      foldedSummary: { narrative: `${prefix} 摘要` },
      reconciledDecisions: [],
    });
    const res = await consolidateDomainMemory(
      s,
      mkIo(BASE_NOW, async () => foldJson),
      "work",
      { maxClusters: 4 }
    );
    return { oids, summaryId: res.summaryFactIds[0]! };
  };

  const p1 = await seedFolded("折叠撤回");
  s.withdrawFact(p1.summaryId, BASE_NOW + 1000);
  assert.equal(liveCount(s, "折叠撤回"), 6);

  const p2 = await seedFolded("折叠清理");
  s.clearOriginals([p2.oids[0]!], true);
  assert.equal(liveCount(s, "折叠清理"), 5);

  const p3 = await seedFolded("折叠启动");
  s.db.prepare("UPDATE originals SET active=0 WHERE original_id=?").run(p3.oids[0]!);
  s.close();
  const reopened = new LoomLiteDb(dbPath);
  t.after(() => reopened.close());
  assert.equal(liveCount(reopened, "折叠启动"), 5);
});

test("P1-7: external_clip keeps hypothesis/inferred as inferred while blocking owner promotion", async (t) => {
  const s = createStore(t);
  regSrc(s, "capture:work", "capture");
  addOrig(s, "clip-p7", "外摘猜测：明年 Q2 可能会调整报销流程，且推荐默认简短回复。", {
    source_id: "capture:work",
    origin_class: "owner",
    metadata_json: JSON.stringify({ captureRole: "external_clip" }),
    ingest_status: "pending",
    occurred_at: BASE_NOW,
  });
  const mkOp = (factKind: string, basisKind: string, topicKey: string, narrative: string, quote: string) => ({
    op: "add",
    factKind,
    basisKind,
    topicKey,
    narrative,
    citations: [{ originalId: "O1", quote }],
  });
  const resp = JSON.stringify({
    memoryOps: [
      mkOp("hypothesis", "owner", "外摘猜测", "明年 Q2 可能会调整报销流程", "明年 Q2 可能会调整报销流程"),
      mkOp("decision", "inferred", "外摘推断", "可能倾向简化审批", "调整报销流程"),
      mkOp("preference", "owner", "外摘偏好", "默认简短回复", "默认简短回复"),
    ],
  });
  await runLoom(
    s,
    mkIo(BASE_NOW, async () => resp)
  );
  const rows = s.db
    .prepare("SELECT topic_key, basis_kind FROM narrative_facts WHERE domain='work'")
    .all() as Array<{
    topic_key: string;
    basis_kind: string;
  }>;
  const byTopic = new Map(rows.map((r) => [r.topic_key, r.basis_kind]));
  assert.equal(byTopic.get("外摘猜测"), "inferred");
  assert.equal(byTopic.get("外摘推断"), "inferred");
  assert.equal(byTopic.get("外摘偏好"), "inferred");
});

test("P1-8: Slot A & voice samples filter comm categories, observed_at, 1:1 IM DM, exclude group @ threads", (t) => {
  const s = createStore(t);
  regSrc(s, "chat:noise", "chat");
  const aud = JSON.stringify({ audience: { actorId: "im_linlan", email: "linlan@acme.com" } });
  const dmOwner = (id: string, text: string, th: string, rcpt: string, occ: number, obs = occ) =>
    addIm(s, id, text, {
      origin_class: "owner",
      actor_id: "me",
      recipient_scope: rcpt,
      thread_key: th,
      occurred_at: occ,
      observed_at: obs,
    });
  addIm(s, "im-dm-in", "林岚私聊", {
    actor_id: "im_linlan",
    actor_name: "林岚",
    thread_key: "dm-ll",
    metadata_json: aud,
    occurred_at: BASE_NOW - 3 * HOUR,
  });
  dmOwner("im-dm-reply", "我已签完", "dm-ll", "ch-ll", BASE_NOW - 2 * HOUR);
  dmOwner("im-dm-fut", "未来回复", "dm-ll", "ch-ll", BASE_NOW - HOUR, BASE_NOW + HOUR);
  addIm(s, "grp-at", "@王经理 请确认", {
    actor_id: "im_linlan",
    actor_name: "林岚",
    thread_key: "grp-m",
    occurred_at: BASE_NOW - 3 * HOUR,
  });
  addIm(s, "grp-bob", "赞同", {
    origin_class: "group_or_cc",
    actor_id: "im_bob",
    actor_name: "Bob",
    thread_key: "grp-m",
    occurred_at: BASE_NOW - 2.5 * HOUR,
  });
  dmOwner("grp-own", "辛苦了", "grp-m", "grp-m", BASE_NOW - 2 * HOUR);
  addIm(s, "im-chen-in", "陈总私聊", {
    actor_id: "im_chen",
    actor_name: "陈总",
    thread_key: "dm-ch",
    occurred_at: BASE_NOW - 3 * HOUR,
  });
  for (let i = 1; i <= 3; i += 1) {
    dmOwner(`im-chen-r-${i}`, `给陈总回复 ${i}`, "dm-ch", "ch-ch", BASE_NOW - (60 - i) * 60000);
  }
  for (let i = 0; i < 180; i += 1) {
    addOrig(s, `chat-${i}`, `对话 ${i}`, {
      source_id: "chat:noise",
      origin_class: "owner",
      actor_id: "me",
      occurred_at: BASE_NOW - 10_000 + i,
    });
  }
  const pendMail = addOrig(s, "mail-ll-p", "邮件催促", {
    actor_id: "linlan@acme.com",
    actor_name: "林岚",
    thread_key: "mail-th-1",
    ingest_status: "pending",
    occurred_at: BASE_NOW - 4 * HOUR,
  });
  const aliases = resolveEntityAliases(s.db, { domain: "work", external: true, now: BASE_NOW });
  const cIds = queryCounterEvidenceOriginals(s.db, {
    domain: "work",
    now: BASE_NOW,
    pending: [loadOriginal(s.db, pendMail, "work")!],
    aliasIndex: aliases,
    background: true,
  }).map((o) => o.original_id);
  assert.ok(cIds.includes("im-dm-reply") && !cIds.includes("grp-own") && !cIds.includes("im-dm-fut"));

  const vIds = queryVerifiedVoiceSamples(s.db, "work", ["im_linlan", "im_chen"], {
    aliasIndex: aliases,
    now: BASE_NOW,
  }).map((o) => o.original_id);
  assert.ok(vIds.includes("im-dm-reply") && vIds.includes("im-chen-r-3"));
  assert.equal(vIds.includes("grp-own") || vIds.includes("im-dm-fut"), false);
  assert.equal(vIds.length, 4);
});

test("P2-7: precomputed aliasIndex reuse, owner skips same_counterparty, partial index, multi-recipient", (t) => {
  const s = createStore(t);
  const idx = qOne<{ name: string }>(
    s,
    "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_originals_actor_lower'"
  );
  assert.equal(idx?.name, "idx_originals_actor_lower");

  addSent(s, "own-seed", "蓝鲸架构定稿", "dev@acme.com", { thread_key: "th-w" });
  addSent(s, "own-unrel", "周末订餐", "hr@acme.com", { thread_key: "th-d" });
  const q1 = JSON.stringify({ v: 1, text: "蓝鲸架构", related: true });
  const ownerRes = searchLoomDetailed(s.db, q1, {
    domain: "work",
    external: true,
    at: BASE_NOW,
    knownAt: BASE_NOW,
  });
  assert.equal(
    ownerRes.hits.some((h) => h.id === "own-unrel"),
    false
  );

  addOrig(s, "mail-ll", "白鹭项目询价单", { actor_id: "linlan@acme.com", actor_name: "林岚" });
  addSent(s, "sent-multi", "已回复报价", "boss@acme.com, linlan@acme.com");
  addSent(s, "sent-sub", "误匹配测试", "notlinlan@acme.com");
  const calls: string[] = [];
  const baseAliases = resolveEntityAliases(s.db, { domain: "work", external: true, now: BASE_NOW });
  const spy: EntityAliasIndex = {
    ...baseAliases,
    verifiedCounterpartyIdsOf(id) {
      calls.push(String(id));
      return baseAliases.verifiedCounterpartyIdsOf(id);
    },
  };
  const q2 = JSON.stringify({ v: 1, text: "白鹭项目", related: true });
  const res = searchLoomDetailed(s.db, q2, {
    domain: "work",
    external: true,
    aliasIndex: spy,
    at: BASE_NOW,
    knownAt: BASE_NOW,
  });
  assert.ok(calls.length > 0);
  assert.ok(res.hits.some((h) => h.id === "sent-multi" && h.associationReason === "same_counterparty"));
  assert.equal(
    res.hits.some((h) => h.id === "sent-sub"),
    false
  );
});

test("P2-8: LoomCoordination date parsing (zero/space + Dec->Jan), observed_at, >256 calendar windowing", async (t) => {
  const dec28 = new Date(2026, 11, 28, 10, 0, 0).getTime();
  const parseSlot = (raw_text: string) =>
    new Date(
      extractOriginalTimeWindows({ title: "排期", raw_text, metadata_json: "{}", occurred_at: dec28 }, dec28)
        .preciseSlots[0]!.start
    );
  const d0 = parseSlot("定于 2027年01月05日 14:00-15:00 评审");
  assert.deepEqual([d0.getFullYear(), d0.getMonth(), d0.getDate()], [2027, 0, 5]);
  assert.equal(parseSlot("安排在 2027年 1月5日 10:00 沟通").getFullYear(), 2027);
  const dRoll = parseSlot("暂定 1月5日 10:00-11:00 复盘");
  assert.deepEqual([dRoll.getFullYear(), dRoll.getMonth()], [2027, 0]);

  const s = createStore(t);
  regSrc(s, "cal:personal-full", "calendar", "personal", "full");
  regSrc(s, "cal:personal-busy", "calendar", "personal", "local_only");
  const addCal = (id: string, title: string, src: string, span: [string, string], occ: number, obs: number) =>
    addOrig(s, id, title, {
      source_id: src,
      domain: "personal",
      title,
      metadata_json: JSON.stringify({ calendar: { start: span[0], end: span[1], cancelled: false } }),
      occurred_at: occ,
      observed_at: obs,
    });
  for (let i = 0; i < 270; i += 1) {
    const t0 = +new Date("2025-01-01T09:00:00+08:00") + i * DAY;
    const span: [string, string] = [new Date(t0).toISOString(), new Date(t0 + HOUR).toISOString()];
    addCal(`old-c-${i}`, `旧日程 ${i}`, "cal:personal-full", span, dec28 - (400 - i) * DAY, dec28 - DAY);
  }
  const jan5: [string, string] = [
    new Date(2027, 0, 5, 10, 0, 0).toISOString(),
    new Date(2027, 0, 5, 12, 0, 0).toISOString(),
  ];
  addCal("up-c", "新年家庭聚餐", "cal:personal-full", jan5, dec28 - 10 * DAY, dec28 - DAY);
  addCal("busy-fut", "私密行程", "cal:personal-busy", jan5, dec28 - DAY, dec28 + HOUR);

  const wMeet = addOrig(s, "w-j5", "请于 1月5日 10:00-11:00 参加项目复盘会", {
    ingest_status: "pending",
    occurred_at: dec28,
    observed_at: dec28,
  });
  const inputs: string[] = [];
  const io = mkIo(
    dec28,
    async (req) => {
      inputs.push(req.input);
      return JSON.stringify({
        links: [{ current: "O1", other: "P1", kind: "time_conflict", support: "schedule" }],
      });
    },
    { crossDomain: true }
  );
  const coord = await coordinateDomains(
    s,
    io,
    makeContext(s, io, "work", [loadOriginal(s.db, wMeet, "work")!])
  );
  assert.equal(inputs.length, 1);
  assert.match(inputs[0]!, /新年家庭聚餐/);
  assert.deepEqual(coord, [{ id: "O1", kind: "time_conflict", support: undefined }]);
});

test("P2-9: same-batch drift sets conflictDrift, survives reviewChanges, clears on consolidation", async (t) => {
  const s = createStore(t);
  addOrig(s, "drift-b", "通知：报销审批额度分别提到 5000 元和 3000 元。", {
    ingest_status: "pending",
    occurred_at: BASE_NOW,
  });
  const futureVerify = new Date(BASE_NOW + 10 * DAY).toISOString();
  const mkDecOp = (key: string, amount: string, verifyAt?: string) => ({
    op: "add",
    factKind: "decision",
    basisKind: "evidence",
    topicKey: "报销额度",
    supersessionKey: key,
    narrative: `差旅报销审批额度上限为 ${amount}`,
    ...(verifyAt ? { verifyAt } : {}),
    citations: [{ originalId: "O1", quote: amount }],
  });
  const batchResp = JSON.stringify({
    memoryOps: [mkDecOp("cap_a", "5000 元"), mkDecOp("cap_b", "3000 元", futureVerify)],
  });
  await runLoom(
    s,
    mkIo(BASE_NOW, async () => batchResp)
  );
  const dr = qOne<{ id: string; r: number | null; j: string | null }>(
    s,
    "SELECT fact_id id, review_at r, review_json j FROM narrative_facts WHERE supersession_key='cap_b'"
  )!;
  assert.equal(dr.r, Date.parse(futureVerify));
  assert.equal(JSON.parse(dr.j!).conflictDrift, true);

  s.db.prepare("UPDATE narrative_facts SET review_at=? WHERE fact_id=?").run(BASE_NOW + 10 * DAY, dr.id);
  const clusters = selectConsolidationClusters(s.db, "work", BASE_NOW + 1000, 2);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.backlogScore, 11);

  const rec = JSON.stringify({ reconciledDecisions: [{ keepFactId: "D2", retireFactIds: ["D1"] }] });
  await consolidateDomainMemory(
    s,
    mkIo(BASE_NOW + 1000, async () => rec),
    "work"
  );
  const after = qOne<{ r: number | null; j: string | null }>(
    s,
    "SELECT review_at r, review_json j FROM narrative_facts WHERE fact_id=?",
    dr.id
  )!;
  assert.equal(JSON.parse(after.j!).conflictDrift, undefined);
  assert.equal(after.r, Date.parse(futureVerify));
});

test("P1-11 backup settling strip & P3-3 paired reader sources in pendingDirectory and io.gaps", async (t) => {
  const s = createStore(t);
  addWork(s, "w-sb", "群讨论", addOrig(s, "o-sb", "群讨论"), {
    paths: ["a.md"],
    settling: { source: "cli:im", thread: "th-1", until: BASE_NOW + HOUR },
    notifyAt: BASE_NOW + HOUR,
  });
  const snap = s.backup();
  const restored = new LoomLiteDb(":memory:");
  t.after(() => restored.close());
  restored.restore(snap);
  const rSteps = JSON.parse(
    String(qOne<{ n: string }>(restored, "SELECT next_steps_json n FROM work_items WHERE work_id='w-sb'")!.n)
  );
  assert.equal(rSteps.settling, undefined);
  assert.equal(rSteps.notifyAt, undefined);

  const mailP = addOrig(s, "mail-p33", "请确认交付", {
    ingest_status: "pending",
    occurred_at: BASE_NOW - 1000,
  });
  addSent(s, "sent-p33", "已发送回执", "linlan@acme.com", {
    ingest_status: "pending",
    occurred_at: BASE_NOW - 500,
  });
  const gapCalls: Array<string | undefined> = [];
  let seenInput = "";
  const pairedIo = mkIo(
    BASE_NOW,
    async (req) => {
      seenInput = req.input;
      return "{}";
    },
    {
      readerSources: new Set(["mail:corp"]),
      pairedReaderSources: new Map([["mail:corp", ["sent:corp"]]]),
      gaps: (_d, src) => {
        gapCalls.push(src);
        return src === "sent:corp" ? ["已发邮件 · 同步缺口"] : src === "mail:corp" ? ["收件箱 · 缺口"] : [];
      },
    }
  );
  const ctx = makeContext(s, pairedIo, "work", [loadOriginal(s.db, mailP, "work")!]);
  const dir = pendingDirectory(s, ctx, pairedIo, ctx.allowedDedicatedSources);
  assert.equal(dir.length, 1);
  assert.equal(dir[0]!.kind, "sent");
  await evaluate(s, pairedIo, ctx);
  assert.deepEqual(gapCalls, ["mail:corp", "sent:corp"]);
  const payload = JSON.parse(seenInput).context;
  assert.deepEqual(payload.gaps, ["收件箱 · 缺口", "已发邮件 · 同步缺口"]);
  assert.equal(payload.directory.length, 1);
  assert.equal(payload.directory[0].kind, "sent");
});
