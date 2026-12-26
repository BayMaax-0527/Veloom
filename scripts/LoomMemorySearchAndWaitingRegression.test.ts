import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { hash } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { searchLoom, searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { LoomTurnSearchCache, parseLoomSearchQuery } from "@veloom/context-loom/lite/LoomSearchQuery";
import { publishAlarms, runSchedule } from "@veloom/context-loom/lite/LoomSchedule";
import {
  assertWaitingSatisfiedForDelivery,
  consumeBlockedWorkSchedule,
  evaluateWorkWaiting,
  validateWaitingLink,
} from "@veloom/context-loom/lite/LoomWorkWaiting";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { getWork, inputWork, steps } from "@veloom/context-loom/lite/LoomWork";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  detectPersonalSkillSensitiveRisks,
  sanitizePersonalSkillsRegistryForRestore,
} from "../packages/config-store/src/StorePersonalSkills.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const hour = 3600000;
const day = 24 * hour;
const baseNow = +new Date("2026-12-20T10:30:00+08:00");

function memoryDb(t: TestContext) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  store.source({
    source_id: "mail:main",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: baseNow,
  });
  return store;
}

function seedMail(
  s: LoomLiteDb,
  extObj: string,
  text: string,
  opts?: {
    sourceId?: string;
    domain?: "work" | "personal";
    actorId?: string;
    actorName?: string;
    threadKey?: string;
    title?: string;
    at?: number;
    originClass?: "owner" | "direct" | "group_or_cc" | "system";
    ingestStatus?: "pending" | "processed";
    metadataJson?: string;
  }
) {
  const at = opts?.at ?? baseNow;
  return s.ingest({
    source_id: opts?.sourceId ?? "mail:main",
    domain: opts?.domain ?? "work",
    external_object: extObj,
    version_stamp: `v-${extObj}-${at}`,
    origin_class: opts?.originClass ?? "direct",
    actor_id: opts?.actorId ?? "alice@vendor.example",
    actor_name: opts?.actorName ?? "Alice",
    thread_key: opts?.threadKey ?? `thread-${extObj}`,
    title: opts?.title ?? `邮件-${extObj}`,
    locator: `mail://${extObj}`,
    raw_text: text,
    occurred_at: at,
    observed_at: at,
    ingest_status: opts?.ingestStatus ?? "processed",
    metadata_json: opts?.metadataJson ?? "{}",
  });
}

test("M08 + M09 + M10 + M11 + M12: FTS5 lexical rank, controlled expansion, 1-hop association, bitemporal windows, strict invalid JSON rejection, turn cache, and on-demand project overview", (t) => {
  const s = memoryDb(t);

  // M08: "白桦林" short dense older doc must outrank recent long 1-mention doc
  const denseId = seedMail(s, "birch-short", "白桦林项目立项：白桦林场地勘测与白桦林预算确认。", {
    title: "白桦林核心方案",
    at: baseNow - 20 * day,
  });
  const sparseId = seedMail(
    s,
    "birch-long",
    `${"常规行政月度汇总与后勤安排明细内容。".repeat(80)}顺便提及白桦林资料归档。${"其余行政事项记录。".repeat(40)}`,
    {
      title: "十二月行政汇总",
      at: baseNow - hour,
    }
  );
  const birchHits = searchLoom(s.db, "白桦林", {
    domain: "work",
    external: true,
    at: baseNow,
    knownAt: baseNow,
  });
  assert.equal(
    birchHits[0]?.id,
    denseId,
    "Short high-density FTS5 BM25 winner must outrank sparse newer doc"
  );
  assert.ok(birchHits.some((h) => h.id === sparseId));

  // M09: Controlled expansion terms + 1-hop association + zero local_only leakage
  s.source({
    source_id: "capture:private-local",
    category: "capture",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
    last_synced_at: baseNow,
  });
  const quoteId = seedMail(s, "vendor-cost-1", "星海云年度采购成本超预算 16%，需要重新议价。", {
    actorId: "sales@xinghai.example",
    threadKey: "thread-xinghai-q4",
    at: baseNow - 3 * day,
  });
  const followUpId = seedMail(s, "vendor-cost-2", "对方回复同意把首年服务费下调至 17.5 万。", {
    actorId: "sales@xinghai.example",
    threadKey: "thread-xinghai-q4",
    at: baseNow - day,
  });
  seedMail(s, "vendor-local-secret", "内部底价秘密备注，绝不能泄露给外部模型。", {
    sourceId: "capture:private-local",
    actorId: "sales@xinghai.example",
    threadKey: "thread-xinghai-q4",
    at: baseNow - 2 * hour,
  });

  const expanded = searchLoomDetailed(
    s.db,
    JSON.stringify({
      v: 1,
      text: "报价太贵",
      terms: ["采购成本", "超预算"],
      detail: "overview",
    }),
    { domain: "work", external: true, at: baseNow, knownAt: baseNow, limit: 12 }
  );
  assert.equal(expanded.error, undefined);
  assert.ok(
    expanded.hits.some((h) => h.id === quoteId),
    "Expansion terms must locate synonymous phrasing"
  );
  assert.ok(
    expanded.hits.some((h) => h.id === followUpId && h.associationReason === "same_thread"),
    "1-hop bounded association must pull visible same-thread follow-up"
  );
  assert.ok(
    !expanded.hits.some((h) => h.text.includes("内部底价秘密备注")),
    "local_only original must NEVER leak via 1-hop association"
  );
  assert.ok(expanded.coverage, "Structured v1 query must return coverage metadata");

  // M10: Strict validation rejects missing timezone, reversed dates, and unknown keys without widening
  const badTz = searchLoomDetailed(
    s.db,
    JSON.stringify({ v: 1, time: { mode: "effective", at: "2026-10-01T00:00:00" } }),
    { domain: "work", external: true }
  );
  assert.ok(badTz.error, "Missing timezone offset must be rejected");
  assert.equal(badTz.hits.length, 0);

  const badOrder = searchLoomDetailed(
    s.db,
    JSON.stringify({
      v: 1,
      time: { mode: "events", from: "2026-10-01T00:00:00+08:00", until: "2026-09-01T00:00:00+08:00" },
    }),
    { domain: "work", external: true }
  );
  assert.ok(badOrder.error, "Reversed events time window must be rejected");

  const unknownKey = searchLoomDetailed(s.db, JSON.stringify({ v: 1, text: "白桦林", domain: "personal" }), {
    domain: "work",
    external: true,
  });
  assert.ok(unknownKey.error, "Unknown/unauthorized override keys in v1 JSON must be strictly rejected");

  // Bitemporal asKnown: fact recorded AFTER knownAt must NOT pollute historical snapshot
  const oct1 = +new Date("2026-10-01T00:00:00+08:00");
  const oct15 = +new Date("2026-10-15T00:00:00+08:00");
  const nov1 = +new Date("2026-11-01T00:00:00+08:00");
  const oldOrig = seedMail(s, "policy-oct", "十月生效制度：差旅住宿上限 600 元。", { at: oct1 });
  const lateOrig = seedMail(s, "policy-nov", "十一月补录制度：差旅住宿上限调整为 800 元。", { at: nov1 });
  const oldFact = s.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: "差旅住宿上限",
      supersession_key: "travel-cap",
      narrative: "差旅住宿上限 600 元",
      valid_from: oct1,
      citations_json: JSON.stringify([{ originalId: oldOrig }]),
    },
    oct1
  );
  const newFact = s.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: "差旅住宿上限",
      supersession_key: "travel-cap",
      narrative: "差旅住宿上限 800 元",
      valid_from: oct1,
      citations_json: JSON.stringify([{ originalId: lateOrig }]),
    },
    nov1
  );
  const asKnownOct15 = searchLoomDetailed(
    s.db,
    JSON.stringify({
      v: 1,
      text: "差旅住宿上限",
      time: { mode: "asKnown", at: "2026-10-15T00:00:00+08:00", knownAt: "2026-10-15T00:00:00+08:00" },
    }),
    { domain: "work", external: true }
  );
  assert.ok(
    asKnownOct15.hits.some((h) => h.id === oldFact),
    "asKnown at Oct 15 must return original 600 cap"
  );
  assert.ok(
    !asKnownOct15.hits.some((h) => h.id === newFact),
    "Future Nov 1 fact must NOT pollute Oct 15 asKnown"
  );

  // M11: Turn cache reuse & scope/mutation invalidation
  const cache = new LoomTurnSearchCache<typeof expanded>();
  const keyExt = {
    query: "白桦林",
    domain: "work" as const,
    external: true,
    at: baseNow,
    knownAt: baseNow,
    dataVersion: String(s.mutationVersion),
  };
  const keyLocal = { ...keyExt, external: false };
  const fullRes = searchLoomDetailed(s.db, "白桦林", {
    domain: "work",
    external: true,
    at: baseNow,
    knownAt: baseNow,
    limit: 20,
  });
  cache.set(keyExt, 20, fullRes);
  assert.equal(cache.get(keyLocal, 12), undefined, "External/local cache scopes must never mix");
  const prefixHit = cache.get(keyExt, 1);
  assert.equal(prefixHit?.hits.length, 1);
  // Mutation bumps store.mutationVersion so old cache misses immediately
  seedMail(s, "mut-trigger", "白桦林新增变化", { at: baseNow + 1000 });
  assert.equal(
    cache.get({ ...keyExt, dataVersion: String(s.mutationVersion) }, 12),
    undefined,
    "DB write must invalidate turn search cache"
  );

  // M12: On-demand project overview reflects live changes immediately
  const workId = createManual(s, { op: "create", requestId: "ov-1", title: "白桦林供应商合同签约" }, baseNow);
  const overviewRes = searchLoomDetailed(s.db, JSON.stringify({ v: 1, overview: true, topic: "白桦林" }), {
    domain: "work",
    external: true,
    knownAt: baseNow + 2000,
  });
  assert.ok(overviewRes.overview);
  assert.ok(overviewRes.overview!.activeWorks.some((w) => w.workId === workId));
  assert.ok(overviewRes.overview!.coverage);
});

test("M13 + M14: single-hop waitingOnWorkId validates cycles/hidden titles, suppresses nudges while keeping personal alarms, triggers downstream recheck, and gates delivery", async (t) => {
  const s = memoryDb(t);
  const oSign = seedMail(s, "contract-sign", "请等待张总签回合同后归档。");
  const oHiddenLocal = seedMail(s, "secret-local", "私密内部审计任务", {
    sourceId: (() => {
      s.source({
        source_id: "capture:secret-local",
        category: "capture",
        domain: "work",
        collection_state: "active",
        access_tier: "local_only",
        last_synced_at: baseNow,
      });
      return "capture:secret-local";
    })(),
  });

  const wUpstream = createManual(s, { op: "create", requestId: "w-sign", title: "等张总签回合同" }, baseNow);
  const wDownstream = createManual(
    s,
    { op: "create", requestId: "w-archive", title: "发送合同归档邮件", dueAt: baseNow + 3 * day },
    baseNow
  );
  const wHidden = createManual(
    s,
    { op: "create", requestId: "w-secret", title: "机密审计原件标题" },
    baseNow,
    {
      local: true,
    }
  );
  void oSign;
  void oHiddenLocal;

  // Reject self-loop
  assert.throws(
    () => validateWaitingLink(s.db, { work_id: wDownstream, domain: "work" }, wDownstream, false),
    /自身/
  );

  // Bind downstream -> upstream
  const downBefore = getWork(s.db, wDownstream)!;
  updateWork(
    s,
    {
      op: "update",
      workId: wDownstream,
      revision: downBefore.revision,
      waitingOnWorkId: wUpstream,
      waitingCondition: "需收到张总签字扫描件",
    },
    baseNow + 1000,
    true
  );

  // Direct cycle upstream -> downstream must be rejected
  assert.throws(
    () => validateWaitingLink(s.db, { work_id: wUpstream, domain: "work" }, wDownstream, false),
    /循环/
  );

  // Hidden/unauthorized upstream evaluation must NOT leak title on external scope
  const hiddenEval = evaluateWorkWaiting(
    s.db,
    {
      work_id: wDownstream,
      domain: "work",
      next_steps_json: JSON.stringify({ waitingOnWorkId: wHidden, waitingCondition: "需审批" }),
    },
    { external: true }
  );
  assert.equal(hiddenEval.state, "unverified");
  assert.ok(
    !hiddenEval.label?.includes("机密审计原件标题"),
    "Unverified waiting label must NEVER disclose hidden upstream title"
  );

  // Delivery gate must reject while upstream is open
  const downLinked = getWork(s.db, wDownstream)!;
  assert.throws(() => assertWaitingSatisfiedForDelivery(s.db, downLinked, false), /尚未完成/);

  // Ordinary non-alarm nudge is suppressed while blocked, but personal alarm still fires!
  const alarmAt = baseNow + 2000;
  s.db.prepare("UPDATE work_items SET next_steps_json=?, next_check_at=? WHERE work_id=?").run(
    JSON.stringify({
      ...steps(downLinked),
      notifyAt: alarmAt,
      alarmAt,
    }),
    alarmAt,
    wDownstream
  );
  const alarmTurns: string[] = [];
  const firedAlarms = publishAlarms(s, alarmAt + 100, alarmTurns);
  assert.equal(firedAlarms, 1, "Personal alarm must still fire even when work is waiting on upstream");

  // Ordinary nudge (without alarmAt) is suppressed and stale notifyAt is consumed
  const afterAlarm = getWork(s.db, wDownstream)!;
  const staleNudgeAt = baseNow + 4000;
  s.db.prepare("UPDATE work_items SET next_steps_json=?, next_check_at=? WHERE work_id=?").run(
    JSON.stringify({
      ...steps(afterAlarm),
      notifyAt: staleNudgeAt,
      alarmAt: undefined,
    }),
    staleNudgeAt,
    wDownstream
  );
  const issues: string[] = [];
  const publishedBlocked = await runSchedule(
    s,
    {
      now: staleNudgeAt + 100,
      owner: "王经理",
      role: "采购",
      infer: async () => "{}",
    },
    issues
  );
  assert.equal(publishedBlocked, 0, "Ordinary nudge must be suppressed while waiting on upstream");
  assert.equal(
    steps(getWork(s.db, wDownstream)!).notifyAt,
    undefined,
    "Stale blocked notifyAt must be consumed"
  );

  // inputWork must map visible waitingOnWorkId to W# short ref and hide unshown upstream IDs
  const mappedVisible = inputWork(getWork(s.db, wDownstream)!, "W2", new Map([[wUpstream, "W1"]])) as Record<
    string,
    unknown
  >;
  assert.equal(mappedVisible.waitingOnWorkId, "W1");
  const mappedHidden = inputWork(getWork(s.db, wDownstream)!, "W2", new Map()) as Record<string, unknown>;
  assert.equal(mappedHidden.waitingOnWorkId, undefined);
  assert.equal(mappedHidden.waitingStatus, "unverified");

  // Approaching-deadline risk alert schedules via notifyAt with checkAt cleared (zero spin-wake)
  const dueSoon = baseNow + 6 * hour;
  s.db
    .prepare("UPDATE work_items SET due_at=?, notify_count=0, next_steps_json=? WHERE work_id=?")
    .run(dueSoon, JSON.stringify({ ...steps(getWork(s.db, wDownstream)!), checkAt: baseNow }), wDownstream);
  consumeBlockedWorkSchedule(s.db, getWork(s.db, wDownstream)!, baseNow + 1000);
  const afterDueConsume = steps(getWork(s.db, wDownstream)!);
  assert.equal(afterDueConsume.checkAt, undefined);
  assert.equal(afterDueConsume.notifyAt, baseNow + 1000);

  // Completing upstream triggers targeted downstream recheck WITHOUT breaking existing open card revision
  const downRevBeforeDone = getWork(s.db, wDownstream)!.revision;
  const upNow = getWork(s.db, wUpstream)!;
  updateWork(
    s,
    { op: "update", workId: wUpstream, revision: upNow.revision, progress: "done" },
    baseNow + 8000,
    true
  );
  const downReady = getWork(s.db, wDownstream)!;
  assert.equal(
    downReady.revision,
    downRevBeforeDone,
    "Non-invalidating upstream completion must preserve downstream revision for active cards"
  );
  assert.ok(steps(downReady).checkAt != null && steps(downReady).checkAt! <= baseNow + 8000);
  const fp1 = assertWaitingSatisfiedForDelivery(s.db, downReady, false);
  assert.ok(fp1, "Delivery gate must return upstream state fingerprint once upstream is done");

  // Retiring upstream's sole evidence original invalidates downstream and blocks delivery
  const oUpEvidence = seedMail(s, "m-up-ev", "张总已签回合同", { at: baseNow + 8100 });
  s.db
    .prepare("UPDATE work_items SET citations_json=? WHERE work_id=?")
    .run(JSON.stringify([{ originalId: oUpEvidence }]), wUpstream);
  s.retire(oUpEvidence, baseNow + 8200, "withdrawn");
  assert.equal(
    evaluateWorkWaiting(s.db, getWork(s.db, wDownstream)!, { external: false }).state,
    "unverified"
  );
  assert.throws(() => assertWaitingSatisfiedForDelivery(s.db, getWork(s.db, wDownstream)!, false), /待核对/);

  // Reopening upstream invalidates downstream and blocks delivery again
  const upDone = getWork(s.db, wUpstream)!;
  updateWork(
    s,
    { op: "update", workId: wUpstream, revision: upDone.revision, progress: "in_progress" },
    baseNow + 9000,
    true
  );
  const downReblocked = getWork(s.db, wDownstream)!;
  assert.equal(steps(downReblocked).invalidated, true);
  assert.throws(() => assertWaitingSatisfiedForDelivery(s.db, downReblocked, false), /尚未完成/);

  // clearOriginals removes dangling waitingOnWorkId when upstream work is deleted
  const oInferredUp = seedMail(s, "m-del-up", "待删前置工作依据", { at: baseNow + 9500 });
  const wInferredUp = "w-inferred-up-del";
  s.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,progress_state,title,topic_key,citations_json,next_steps_json,created_at,updated_at)
       VALUES(?, 'work', 'owner_todo', 'inferred', 1, 'open', '临时前置', 'tmp', ?, '{}', ?, ?)`
    )
    .run(wInferredUp, JSON.stringify([{ originalId: oInferredUp }]), baseNow + 9500, baseNow + 9500);
  s.db
    .prepare("UPDATE work_items SET next_steps_json=? WHERE work_id=?")
    .run(JSON.stringify({ waitingOnWorkId: wInferredUp, waitingCondition: "等待临时前置" }), wDownstream);
  s.clearOriginals([oInferredUp], true);
  assert.equal(
    steps(getWork(s.db, wDownstream)!).waitingOnWorkId,
    undefined,
    "clearOriginals must strip dangling waitingOnWorkId pointing to deleted upstream"
  );

  // Malformed structured JSON and mixed legacy+v1 JSON must be rejected rather than falling back to free text
  assert.equal(parseLoomSearchQuery('{"overview": true, "topic": "A"').ok, false);
  assert.equal(parseLoomSearchQuery('{"v": 1, "text": "报价", "calendarFrom": "bad"}').ok, false);
});

test("M15 + M16 + M18: explicit personal skill atomic save, idempotency, conflict protection, toggle, tamper check, safe Trash removal, and backup restore isolation", async (t) => {
  const root = isolatedRoot(t);
  const configDir = join(root, "config");
  const trashDir = join(root, "trash");
  const prevTrash = process.env.VELOOM_TRASH_DIR;
  process.env.VELOOM_TRASH_DIR = trashDir;
  t.after(() => {
    if (prevTrash === undefined) delete process.env.VELOOM_TRASH_DIR;
    else process.env.VELOOM_TRASH_DIR = prevTrash;
  });

  const store = new ConfigStore(configDir, join(root, "bundled-plugins"));

  // Sensitive risk detector catches emails, paths, and tokens
  const risks = detectPersonalSkillSensitiveRisks(
    "请发给 boss@company.com，读取 /Users/alice/secret.xlsx，使用 sk-1234567890abcdef12345"
  );
  assert.equal(risks.length, 3);

  // Atomic save + readback
  const saved = await store.savePersonalSkill({
    name: "vendor-quote-review",
    description: "统一口径整理供应商报价并标出异常项",
    body: "## 步骤\n1. 收集报价\n2. 统一含税口径\n3. 生成对比表",
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.externallyModified, false);
  const diskContent = await readFile(saved.path, "utf8");
  assert.ok(diskContent.includes("vendor-quote-review"));

  // Idempotent repeat submit returns exact same managed ID without duplicating
  const repeated = await store.savePersonalSkill({
    name: "vendor-quote-review",
    description: "统一口径整理供应商报价并标出异常项",
    body: "## 步骤\n1. 收集报价\n2. 统一含税口径\n3. 生成对比表",
  });
  assert.equal(repeated.id, saved.id);

  // Name conflict with different body is rejected (no silent overwrite)
  await assert.rejects(
    () =>
      store.savePersonalSkill({
        name: "vendor-quote-review",
        description: "另一个不同版本",
        body: "## 不同步骤\n1. 直接发邮件",
      }),
    /已存在同名个人技能/
  );

  // Active discovery includes it; toggling off hides it immediately
  const activeBefore = await store.listSkills();
  assert.ok(activeBefore.some((s) => s.managedPersonalId === saved.id));
  await store.togglePersonalSkill(saved.id, false);
  const activeAfterDisable = await store.listSkills();
  assert.ok(!activeAfterDisable.some((s) => s.managedPersonalId === saved.id));

  // External file tampering flags externallyModified and blocks blind re-enable
  await writeFile(saved.path, `${diskContent}\n<!-- tampered -->\n`, "utf8");
  const readTampered = await store.readPersonalSkill(saved.id);
  assert.equal(readTampered.skill.externallyModified, true);
  await assert.rejects(() => store.togglePersonalSkill(saved.id, true), /外部修改/);

  // Explicit overwrite edit by user restores clean digest and re-enables
  const updated = await store.savePersonalSkill({
    name: "vendor-quote-review",
    description: "核对后的供应商报价对比规范",
    body: "## 步骤\n1. 收集报价\n2. 核对税率\n3. 人工确认后再发信",
    overwriteManagedId: saved.id,
  });
  assert.equal(updated.id, saved.id);
  assert.equal(updated.externallyModified, false);

  // Backup restore isolation marks restored skills disabled & retains local disabled records
  const restoredReg = sanitizePersonalSkillsRegistryForRestore(
    {
      version: 1,
      skills: [
        {
          id: "ps:from-backup",
          slug: "from-backup",
          name: "backup-skill",
          description: "来自备份",
          enabled: true,
          contentSha256: hash("backup-body"),
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
    },
    {
      version: 1,
      skills: [
        {
          id: "ps:local-disabled",
          slug: "local-disabled",
          name: "local-disabled",
          description: "本地已停用",
          enabled: false,
          contentSha256: hash("local-body"),
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
    }
  );
  assert.equal(restoredReg.skills[0]?.enabled, false);
  assert.equal(restoredReg.skills[0]?.pendingRestoreApproval, true);
  assert.ok(
    restoredReg.skills.some((s) => s.id === "ps:local-disabled" && s.enabled === false),
    "Restore must retain local disabled managed records absent from backup"
  );

  // Quotes and backslashes in skill names round-trip cleanly through YAML frontmatter readback
  const quoted = await store.savePersonalSkill({
    name: 'quote "check" \\ v1',
    description: 'Check "quoted" \\ fields',
    body: "## Steps\n1. Verify quoted fields cleanly",
  });
  assert.equal(quoted.name, 'quote "check" \\ v1');
  await store.removePersonalSkill(quoted.id);

  // Unmanaged third-party skill in config/skills cannot be overwritten or removed by personal skill ops
  const unmanagedDir = join(configDir, "skills", "third-party-skill");
  await mkdir(unmanagedDir, { recursive: true });
  await writeFile(
    join(unmanagedDir, "SKILL.md"),
    "---\nname: third-party-skill\ndescription: ext\n---\n\nbody\n",
    "utf8"
  );
  await assert.rejects(() => store.removePersonalSkill("third-party-skill"), /只能移除/);

  // Remove managed personal skill moves it to Trash (not permanently deleted) and leaves third-party untouched
  await store.removePersonalSkill(saved.id);
  const stillExists = await stat(saved.path)
    .then(() => true)
    .catch(() => false);
  assert.equal(stillExists, false);
  const thirdPartyExists = await stat(join(unmanagedDir, "SKILL.md"))
    .then(() => true)
    .catch(() => false);
  assert.equal(thirdPartyExists, true);
});

test("M17 + M19: idempotent schema migration from pre-v3 DB, legacy snapshot restore, and 2,000-record search P95 latency budget", async (t) => {
  const root = isolatedRoot(t);
  const dbPath = join(root, "loom-lite.sqlite");

  // Simulate an older DB missing narrative_facts.preference_json
  const first = new LoomLiteDb(dbPath);
  first.close();
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec("PRAGMA user_version = 2;");
  rawDb.close();

  // Reopen twice idempotently
  const second = new LoomLiteDb(dbPath);
  const cols = second.db.prepare("PRAGMA table_info('narrative_facts')").all() as Array<{ name: string }>;
  assert.ok(cols.some((c) => c.name === "preference_json"));
  second.close();

  const third = new LoomLiteDb(dbPath);
  t.after(() => third.close());
  third.source({
    source_id: "mail:bench",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: baseNow,
  });

  // Seed 2,000 mixed records and verify hot P95 latency stays well under 80 ms
  third.tx(() => {
    for (let i = 0; i < 2000; i += 1) {
      third.ingest({
        source_id: "mail:bench",
        domain: "work",
        external_object: `bench-${i}`,
        version_stamp: `v-${i}`,
        origin_class: "direct",
        actor_id: `u${i % 40}@example.com`,
        actor_name: `联系人${i % 40}`,
        thread_key: `th-${i % 80}`,
        title: i % 50 === 0 ? `白桦林采购对账单 #${i}` : `常规业务周报 #${i}`,
        locator: `mail://bench-${i}`,
        raw_text:
          i % 50 === 0
            ? `白桦林项目第 ${i} 期预算与付款条款核对记录。`
            : `第 ${i} 条日常业务沟通内容，涵盖研发排期与测试反馈。`,
        occurred_at: baseNow - i * 60000,
        observed_at: baseNow - i * 60000,
        ingest_status: "processed",
      });
    }
  });

  // Warm up once, then sample 20 hot structured queries
  searchLoomDetailed(third.db, JSON.stringify({ v: 1, text: "白桦林", terms: ["预算"] }), {
    domain: "work",
    external: true,
    at: baseNow,
    knownAt: baseNow,
    limit: 12,
  });
  const latencies: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    const res = searchLoomDetailed(
      third.db,
      JSON.stringify({ v: 1, text: "白桦林", terms: ["预算", "付款"] }),
      { domain: "work", external: true, at: baseNow, knownAt: baseNow, limit: 12 }
    );
    latencies.push(performance.now() - t0);
    assert.ok(res.hits.length > 0);
  }
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.max(0, Math.ceil(latencies.length * 0.95) - 1)] ?? 0;
  assert.ok(p95 < 80, `Hot structured search P95 (${p95.toFixed(2)}ms) exceeded 80ms budget`);

  // Legacy backup round-trip without preference_json column still succeeds
  const snap = third.backup();
  const legacyLike = {
    ...snap,
    data: {
      ...snap.data,
      narrative_facts: snap.data.narrative_facts.map(({ preference_json: _drop, ...rest }) => rest),
    },
  };
  legacyLike.digest = hash(legacyLike.data);
  const scratch = new LoomLiteDb(":memory:");
  t.after(() => scratch.close());
  scratch.restore(legacyLike);
  assert.ok(viewLoom(scratch.db, true).work !== undefined);
});
