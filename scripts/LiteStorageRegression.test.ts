import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  LoomLiteDb,
  type LiteFact,
  type LiteOriginal,
  type LiteCard,
} from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { searchLoom, isVisible } from "../packages/context-loom/src/lite/LoomSearch.js";
import { storageUsage } from "../packages/context-loom/src/lite/LoomRetention.js";
import { hash } from "../packages/context-loom/src/core/Contracts.js";

const scope = { domain: "work" as const };
const day = 86400000;
const refs = (...ids: string[]) => JSON.stringify(ids.map((originalId) => ({ originalId })));
const input = (key: string, s = "mail", raw = key): LiteOriginal => ({
  original_id: key,
  source_id: s,
  external_object: key,
  version_stamp: "v1",
  origin_class: "direct",
  raw_text: raw,
  occurred_at: 1,
  observed_at: 1,
  locator: key,
  ingest_status: "processed",
});
const fact = (id: string, from: number, amount: number, source = "a"): LiteFact => ({
  fact_id: id,
  topic_key: "星海扩容",
  fact_kind: "constraint",
  basis_kind: "evidence",
  supersession_key: "cap",
  valid_from: from,
  narrative: "采购预算上限 " + amount,
  citations_json: refs(source),
});
function seed(t: TestContext, file = ":memory:") {
  const store = new LoomLiteDb(file);
  t.after(() => store.close());
  store.source({
    source_id: "mail",
    category: "mail",
    access_tier: "full",
    collection_state: "active",
    project_scope_id: "p1",
  });
  store.source({
    source_id: "private",
    category: "chat",
    access_tier: "local_only",
    collection_state: "active",
    project_scope_id: "p1",
  });
  store.ingest(input("a", "mail", "星海扩容方案，请林岚核对。"));
  store.ingest(input("b", "private", "额外授权仅本机"));
  return store;
}
function work(store: LoomLiteDb, id = "w", citations = refs("a"), manual = false) {
  store.db
    .prepare(
      "INSERT INTO work_items(work_id,item_kind,title,origin,citations_json,next_check_at,created_at,updated_at) VALUES(?,'owner_todo',?,?,?,7,1,1)"
    )
    .run(id, id, manual ? "manual" : "inferred", citations);
}
const activeCard = (citations_json = refs("a")): LiteCard => ({
  ...scope,
  work_id: "w",
  work_revision: 1,
  dedupe_key: "key",
  title: "采购待办",
  prepared_summary: "方案",
  citations_json,
});

test("Lite 授权、两字精确命中、暂停、重开、项目与混合来源", async (t) => {
  const path = mkdtempSync(join(tmpdir(), "LoomLiteStore"));
  const file = join(path, "loom-lite.sqlite");
  let store: LoomLiteDb | undefined;
  try {
    store = seed(t, file);
    store.ingest({ ...input("c", "mail", "其他材料"), title: "致林岚" });
    store.ingest({ ...input("d", "mail", "岚山"), actor_name: "森林" });
    store.fact({ ...fact("f1", 1, 120), citations_json: refs("a", "b") }, 1);
    store.source({ source_id: "private", category: "chat", collection_state: "paused" });
    store.source({ source_id: "mail", category: "mail", collection_state: "paused" });
    store.close();
    store = new LoomLiteDb(file);
    const { db } = store;
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM pragma_table_list WHERE type='table' AND schema='main' AND name NOT LIKE 'sqlite_%'"
        )
        .get()?.n,
      9
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM surface_states").get()?.n, 0);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM pragma_table_list WHERE type='virtual' AND schema='main'").get()
        ?.n,
      6
    );
    assert.throws(() => store!.ingest(input("e")), /已暂停/);
    assert.deepEqual(
      searchLoom(db, "林岚", scope)
        .map((x) => x.id)
        .sort(),
      ["a", "c"]
    );
    assert.deepEqual(
      searchLoom(db, "星海扩容", scope)
        .map((x) => x.id)
        .sort(),
      ["a", "f1"]
    );
    assert.deepEqual(searchLoom(db, "采购预算上限", { ...scope, external: true }), []);
    assert.deepEqual(searchLoom(db, "星海扩容", { ...scope, projectId: "p2" }), []);
    assert.deepEqual(
      searchLoom(db, "星海扩容", { ...scope, projectId: "p1", external: true }).map((x) => x.id),
      ["a"]
    );
    assert.deepEqual(
      searchLoom(db, "星海扩容", { ...scope, sourceIds: ["mail"] }).map((x) => x.id),
      ["a"]
    );
    assert.deepEqual(searchLoom(db, "星海扩容", { ...scope, sourceIds: [] }), []);
    assert.deepEqual(searchLoom(db, "星海扩容", { domain: "personal" }), []);
    assert.equal(isVisible(db, "[]", { ...scope, external: true }), false);
    assert.equal(isVisible(db, "[]", { ...scope, projectId: "p1" }), false);
    assert.equal(
      isVisible(db, JSON.stringify([{ originalId: "a", factId: "f1" }]), { ...scope, external: true }),
      false
    );
    assert.equal(isVisible(db, "{", scope), false);
    assert.doesNotThrow(() => searchLoom(db, 'x") OR "', scope));
    store.remove("private");
    assert.deepEqual(searchLoom(db, "采购预算上限", scope), []);
    store.source({ source_id: "private", category: "chat", collection_state: "active" });
    assert.deepEqual(
      searchLoom(db, "采购预算上限", scope).map((x) => x.id),
      ["f1"]
    );
  } finally {
    store?.close();
    await moveToSystemTrash(path);
  }
});

test("Lite 双时态保留当时判断、迟到旧规则不会覆盖未来生效项", (t) => {
  const s = seed(t);
  s.fact(fact("f1", 1, 120), 1);
  s.fact(fact("f2", 100, 150), 5);
  s.fact(fact("f3", 25, 130), 40);
  const cap = (at: number, knownAt: number) =>
    searchLoom(s.db, "预算上限", { ...scope, at, knownAt }).map((x) => x.text);
  assert.deepEqual(cap(100, 4), ["采购预算上限 120"]);
  assert.deepEqual(cap(99, 5), ["采购预算上限 120"]);
  assert.deepEqual(cap(99, 40), ["采购预算上限 130"]);
  assert.deepEqual(cap(100, 100), ["采购预算上限 150"]);
  assert.deepEqual(cap(25, 39), ["采购预算上限 120"]);
  assert.deepEqual(cap(25, 40), ["采购预算上限 130"]);
  assert.deepEqual(cap(24, 40), ["采购预算上限 120"]);
});

test("Lite 原子写入，未知版本、重放和旧卡无法覆盖已编辑成果", (t) => {
  const s = seed(t),
    db = s.db;
  assert.throws(
    () =>
      s.tx(() => {
        s.ingest(input("rolled"));
        s.fact(fact("rollback", 1, 150, "rolled"), 1);
        throw Error("interrupt");
      }),
    /interrupt/
  );
  assert.equal(db.prepare("SELECT * FROM originals WHERE original_id='rolled'").get(), undefined);
  assert.equal(db.prepare("SELECT * FROM narrative_facts WHERE fact_id='rollback'").get(), undefined);
  work(s);
  const first = s.card(
    { ...activeCard(), facets_json: '{"replyDrafts":[{"id":"d","bodyText":"手改","edited":true}]}' },
    2
  );
  db.exec(
    "INSERT INTO agent_turns(turn_id,role,content_md,created_at) VALUES ('t','assistant_proactive','汇总',3)"
  );
  const replay = s.card(
    {
      ...activeCard(),
      card_state: "open",
      turn_id: "t",
      facets_json: '{"advice":{},"replyDrafts":[{"id":"d","bodyText":"覆盖"}]}',
    },
    3
  );
  assert.equal(first, replay);
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM work_cards WHERE turn_id='t' AND card_state='open' AND json_extract(facets_json,'$.replyDrafts[0].bodyText')='手改'"
      )
      .get()?.n,
    1
  );
  db.exec("UPDATE work_items SET revision=2");
  assert.throws(() => s.card({ ...activeCard(), dedupe_key: "new" }, 4), /工作已更新/);
  s.card({ ...activeCard(), dedupe_key: "new", work_revision: 2 }, 5);
  assert.equal(
    db.prepare("SELECT card_state FROM work_cards WHERE card_id=?").get(first)?.card_state,
    "superseded"
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM work_cards WHERE card_state IN ('prepared','open')").get()?.n,
    1
  );
});

test("Lite 纠偏只暂停相关动作，手改继承权限，未来任命不被撤销覆盖", (t) => {
  const s = seed(t),
    db = s.db;
  s.fact(fact("f1", 10, 120), 10);
  work(s);
  work(s, "other", refs("b"));
  s.card(activeCard(), 20);
  const corrected = s.correct("f1", "采购预算上限 130", 5, 25);
  const owner = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get(corrected)!;
  assert.equal(
    isVisible(db, String(owner.citations_json), { ...scope, external: true, projectId: "p1" }),
    true
  );
  assert.equal(db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
  assert.equal(
    db.prepare("SELECT next_check_at FROM work_items WHERE work_id='w'").get()?.next_check_at,
    null
  );
  assert.equal(
    db.prepare("SELECT next_check_at FROM work_items WHERE work_id='other'").get()?.next_check_at,
    7
  );
  const match = (at: number) => searchLoom(db, "预算上限", { ...scope, at }).map((x) => x.text);
  assert.deepEqual(match(6), ["采购预算上限 130"]);
  s.fact(fact("f2", 50, 150), 30);
  s.undoCorrection(corrected, 35);
  assert.deepEqual(match(30), ["采购预算上限 120"]);
  assert.deepEqual(match(50), ["采购预算上限 150"]);
  assert.throws(() => s.undoCorrection(corrected, 40), /更正已失效/);
  s.fact({ ...fact("private", 10, 90, "b"), supersession_key: "other" }, 45);
  const p = s.correct("private", "私域限额 60", 10, 51);
  const protectedRefs = String(
    db.prepare("SELECT citations_json FROM narrative_facts WHERE fact_id=?").get(p)?.citations_json
  );
  assert.equal(isVisible(db, protectedRefs, { ...scope, external: true }), false);
  assert.equal(isVisible(db, protectedRefs, scope), true);
});

test("Lite 清除切断混合派生链，仅留可防回流的散列，保留其它依据与独立手改", (t) => {
  const s = seed(t),
    { db } = s;
  s.fact({ ...fact("mixed", 1, 120), narrative: "本机与邮件混合原句", citations_json: refs("a", "b") }, 1);
  s.fact({ ...fact("other", 1, 10, "b"), supersession_key: "private" }, 1);
  s.fact({ ...fact("edit", 1, 11), supersession_key: "edited" }, 1);
  s.correct("edit", "本人独立录入", 1, 2);
  work(s, "w", refs("a", "b"));
  work(s, "manual", refs("a"), true);
  db.exec(
    "INSERT INTO agent_turns(turn_id,role,content_md,created_at) VALUES ('turn','assistant_proactive','混合原句',3)"
  );
  s.card({ ...activeCard(refs("a", "b")), card_state: "open", turn_id: "turn" }, 4);
  s.clear("mail");
  assert.equal(searchLoom(db, "混合原句", { ...scope, history: true }).length, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM facts_fts WHERE facts_fts MATCH '混合原句'").get()?.n,
    0
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM originals_fts WHERE originals_fts MATCH '星海扩容'").get()?.n,
    0
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_cards").get()?.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_turns").get()?.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_items").get()?.n, 1);
  assert.equal(db.prepare("SELECT title FROM work_items").get()?.title, "manual");
  assert.equal(searchLoom(db, "本人独立录入", scope).length > 0, true);
  assert.equal(
    db.prepare("SELECT ingest_status FROM originals WHERE original_id='b'").get()?.ingest_status,
    "pending"
  );
  s.source({ source_id: "mail", category: "mail", collection_state: "active" });
  s.ingest(input("a", "mail", "已清除的机密"));
  assert.equal(db.prepare("SELECT raw_text FROM originals WHERE original_id='a'").get()?.raw_text, "");
  s.resetClear("mail");
  s.ingest(input("a", "mail", "手动重读"));
  assert.equal(
    db.prepare("SELECT raw_text FROM originals WHERE original_id='a'").get()?.raw_text,
    "手动重读"
  );
});

test("Lite 净化快照，恢复不重放历史动作，坏快照回滚，重建全文索引", (t) => {
  const s = seed(t);
  s.source({
    source_id: "mail",
    category: "mail",
    cursor_token: "unsafe",
    plan_cache_json: '{"secret":"unsafe"}',
  });
  s.ingest({
    ...input("c", "mail", "财务批复"),
    metadata_json: '{"dispatch":{"token":"unsafe"},"stamp":"stamp"}',
  });
  s.fact(fact("f1", 1, 120), 1);
  s.fact(fact("f2", 100, 150), 2);
  work(s);
  s.card({ ...activeCard(), facets_json: '{"filePlans":[{"seal":"unsafe","verified":true}]}' });
  const backup = s.backup();
  assert.equal(JSON.stringify(backup).includes("unsafe"), false);
  s.clear("mail");
  for (const x of [s, new LoomLiteDb(":memory:")]) {
    t.after(() => x.close());
    x.restore(backup);
    assert.equal(searchLoom(x.db, "财务批复", scope)[0].id, "c");
    assert.equal(searchLoom(x.db, "预算上限", { ...scope, at: 100 })[0].text, "采购预算上限 150");
    assert.equal(searchLoom(x.db, "财务批复", { ...scope, external: true }).length, 0);
    assert.equal(
      x.db.prepare("SELECT collection_state FROM sources_cursor WHERE source_id='mail'").get()
        ?.collection_state,
      "restored"
    );
    assert.equal(x.db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
    assert.equal(x.db.prepare("SELECT next_check_at FROM work_items").get()?.next_check_at, null);
    assert.equal(
      x.db.prepare("SELECT COUNT(*) AS n FROM originals WHERE ingest_status='pending'").get()?.n,
      0
    );
    const corrupt = structuredClone(backup);
    corrupt.data.originals[0].source_id = "bad";
    corrupt.digest = hash(corrupt.data);
    assert.throws(() => x.restore(corrupt));
    assert.equal(searchLoom(x.db, "财务批复", scope)[0].id, "c");
  }
});

test("Lite 过期假设清退，关联工作和有效制度受保护，低价值可回查正文按实际字节缩减", (t) => {
  const s = seed(t),
    db = s.db;
  s.ingest(input("long", "mail", "独立可回查原件".repeat(200)));
  s.ingest(input("long2", "mail", "不可缩减原件".repeat(200)));
  s.fact({ ...fact("f1", 1, 120, "long2") }, 1);
  s.fact({ ...fact("f2", 1, 80), supersession_key: null, fact_kind: "hypothesis" }, 1);
  s.fact({ ...fact("f3", 1, 70), supersession_key: null, fact_kind: "hypothesis" }, 1);
  work(s, "w", JSON.stringify([{ originalId: "a", factId: "f3" }]));
  const usage = storageUsage(db);
  s.prune(200 * day);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM narrative_facts").get()?.n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM narrative_facts WHERE fact_id='f2'").get()?.n, 0);
  assert.equal(
    db.prepare("SELECT length(raw_text) AS n FROM originals WHERE original_id='long'").get()?.n,
    420
  );
  assert.equal(
    db.prepare("SELECT length(raw_text) AS n FROM originals WHERE original_id='long2'").get()?.n,
    1200
  );
  assert.ok(storageUsage(db).rawBytes < usage.rawBytes);
});

test("Lite 同文不同责任独立，私人依据不能随主卡或同名事实外泄", (t) => {
  const s = seed(t),
    { db } = s;
  s.fact(fact("f1", 1, 120), 1);
  s.fact({ ...fact("f2", 1, 90), supersession_key: "cap_other" }, 1);
  work(s, "w", JSON.stringify([{ originalId: "a", factId: "f1" }]));
  work(s, "other", JSON.stringify([{ originalId: "a", factId: "f2" }]));
  s.card(
    {
      ...activeCard(),
      work_id: "other",
      citations_json: JSON.stringify([{ originalId: "a", factId: "f2" }]),
    },
    1
  );
  s.correct("f1", "提前交接", 1, 2);
  assert.equal(
    db.prepare("SELECT next_check_at FROM work_items WHERE work_id='other'").get()?.next_check_at,
    7
  );
  assert.equal(
    db.prepare("SELECT card_state FROM work_cards WHERE work_id='other'").get()?.card_state,
    "prepared"
  );
  work(s, "private", refs("b"));
  const cid = s.card({ ...activeCard(), dedupe_key: "private_card", work_id: "private" }, 3);
  const links = String(
    db.prepare("SELECT citations_json FROM work_cards WHERE card_id=?").get(cid)?.citations_json
  );
  assert.equal(isVisible(db, links, { ...scope, external: true }), false);
  s.fact({ ...fact("hidden", 1, 88, "b"), supersession_key: "guard" }, 4);
  s.fact({ ...fact("visible", 2, 99, "a"), supersession_key: "guard" }, 5);
  assert.equal(
    db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id='hidden'").get()?.recorded_until,
    null
  );
});

test("Lite 旧原件重放不再激活，撤回附件避免重新引用，备份仅保留清除界线", (t) => {
  const s = seed(t),
    { db } = s;
  work(s);
  s.card(activeCard(), 3);
  s.ingest({ ...input("new"), external_object: "a", version_stamp: "v2", occurred_at: 4, observed_at: 4 });
  s.ingest(input("a"));
  assert.equal(db.prepare("SELECT active FROM originals WHERE original_id='a'").get()?.active, 0);
  assert.equal(db.prepare("SELECT active FROM originals WHERE original_id='new'").get()?.active, 1);
  assert.equal(db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
  const marker = {
    cleared: 1000,
    physical: hash("test"),
    fingerprint: hash("physical"),
    calendar: [hash("id")],
  };
  s.source({
    source_id: "mail",
    category: "mail",
    last_synced_at: 99,
    cursor_token: JSON.stringify({ ...marker, next: "private cursor" }),
  });
  const snapshot = s.backup().data.sources_cursor.find((s) => s.source_id === "mail")!;
  assert.deepEqual(JSON.parse(String(snapshot.cursor_token)), marker);
  assert.equal(snapshot.last_synced_at, 0);
  s.clearOriginals(["new"], false);
  assert.equal(db.prepare("SELECT * FROM originals WHERE original_id='new'").get(), undefined);
  s.ingest({ ...input("new"), external_object: "a", version_stamp: "v2", occurred_at: 4, observed_at: 4 });
  assert.equal(db.prepare("SELECT active FROM originals WHERE original_id='new'").get()?.active, 1);
});

test("Lite 旧制度在高频短词和全文结果中仍可召回，推断偏好不能覆盖本人明确偏好", (t) => {
  const s = seed(t),
    { db } = s;
  s.fact(fact("cap", 1, 120), 1);
  s.fact(
    {
      ...fact("pref", 1, 120),
      fact_kind: "preference",
      basis_kind: "owner",
      supersession_key: "style",
      narrative: "请按原有格式",
    },
    1
  );
  s.fact(
    {
      ...fact("guess", 2, 120),
      fact_kind: "preference",
      basis_kind: "inferred",
      supersession_key: "style",
      narrative: "单次改稿",
    },
    2
  );
  assert.equal(
    db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id='pref'").get()?.recorded_until,
    null
  );
  for (let i = 0; i < 150; i++)
    s.fact({ ...fact("event" + i, 10 + i, 120), fact_kind: "event", supersession_key: undefined }, 10 + i);
  for (const q of ["预算上限", "预算"])
    assert.equal(searchLoom(db, q, { ...scope, at: day * 500, limit: 1 })[0].id, "cap");
});

test("Lite WAL NORMAL 同步级别与双字倒排索引增删改一致性", (t) => {
  const s = seed(t);
  const { db } = s;
  assert.equal(db.prepare("PRAGMA synchronous").get()?.synchronous, 1);
  for (let i = 0; i < 600; i++) {
    s.ingest(input("doc_" + i, "mail", "常规项目周报记录与进度跟踪文档编号 " + i));
  }
  s.ingest(input("hit_2char", "mail", "本季度由张总牵头完成采购复盘"));
  const t0 = performance.now();
  const hits = searchLoom(db, "张总", scope);
  const elapsed = performance.now() - t0;
  assert.deepEqual(
    hits.map((h) => h.id),
    ["hit_2char"]
  );
  assert.ok(elapsed < 50, `Expected fast bigram FTS5 lookup, took ${elapsed.toFixed(2)}ms`);

  s.clearOriginals(["hit_2char"], true);
  assert.deepEqual(searchLoom(db, "张总", scope), []);
});

test("双字临时索引跟随提交、回滚和其他连接，重开后保留旧行与新行", async (t) => {
  const { isolatedRoot } = await import("./fixtures/CoreSamples.js");
  const file = join(isolatedRoot(t), "Lookup.sqlite");
  const first = seed(t, file);
  const second = new LoomLiteDb(file);
  t.after(() => second.close());
  const ids = (store: LoomLiteDb, text: string) =>
    searchLoom(store.db, text, scope)
      .map((h) => h.id)
      .sort();
  assert.deepEqual(ids(first, "林岚"), ["a"]);
  assert.throws(
    () =>
      first.tx(() => {
        first.ingest(input("rollback", "mail", "债务"));
        assert.deepEqual(ids(first, "债务"), ["rollback"]);
        throw new Error("rollback");
      }),
    /rollback/
  );
  assert.deepEqual(ids(first, "债务"), []);
  second.ingest(input("external", "mail", "林岚"));
  assert.deepEqual(ids(first, "林岚"), ["a", "external"]);
  second.clearOriginals(["external"], true);
  assert.deepEqual(ids(first, "林岚"), ["a"]);
  first.close();
  second.close();
  const reopened = new LoomLiteDb(file);
  t.after(() => reopened.close());
  reopened.ingest(input("new", "mail", "林岚"));
  assert.deepEqual(ids(reopened, "林岚"), ["a", "new"]);
  assert.equal(
    reopened.db.prepare("SELECT 1 FROM main.sqlite_master WHERE name='originals_bi_fts'").get(),
    undefined
  );
  assert.equal(
    reopened.db
      .prepare("SELECT count(*) AS n FROM temp.originals_bi_fts WHERE originals_bi_fts MATCH '林岚'")
      .get()?.n,
    2
  );
});

for (const path of ["legacy", "upgraded", "restore"]) {
  for (const status of ["pending", "processed"] as const) {
    test("旧原件缺少下线原因需当前读取才能恢复，清除和明确撤回不可重放 " + path + " " + status, async (t) => {
      const { isolatedRoot } = await import("./fixtures/CoreSamples.js");
      const file = join(isolatedRoot(t), "upgrade.sqlite");
      const old = seed(t, file);
      old.ingest({ ...input("old"), ingest_status: status });
      old.fact(fact("previous", 1, 120, "old"), 1);
      work(old, "w", refs("old"));
      old.card(activeCard(refs("old")), 2);
      old.db.exec("UPDATE originals SET active=0,metadata_json='{}' WHERE original_id='old'");
      old.retire("a", 3, "withdrawn");
      old.clearOriginals(["b"]);
      const next = {
        ...input("next"),
        external_object: "old",
        version_stamp: "v2",
        occurred_at: 4,
        observed_at: 4,
      };
      const snapshot = old.backup();
      if (path === "legacy")
        old.db.exec(
          "DROP INDEX idx_facts_review;ALTER TABLE narrative_facts DROP COLUMN review_at;ALTER TABLE narrative_facts DROP COLUMN review_json;ALTER TABLE agent_turns DROP COLUMN execution_json;"
        );
      old.close();
      const s = new LoomLiteDb(path === "restore" ? ":memory:" : file);
      t.after(() => s.close());
      if (path === "restore") {
        s.restore(snapshot);
        assert.throws(() => s.ingestVersion(next, "current"), /未获授权/);
        for (const [source_id, category] of [
          ["mail", "mail"],
          ["private", "chat"],
        ])
          s.source({ source_id, category, collection_state: "active" });
      }
      assert.equal(s.db.prepare("SELECT active FROM originals WHERE original_id='old'").get()?.active, 0);
      assert.equal(
        s.db.prepare("SELECT count(*) n FROM narrative_facts WHERE recorded_until IS NULL").get()?.n,
        0
      );
      assert.equal(s.db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
      if (path === "restore")
        assert.equal(s.db.prepare("SELECT next_check_at FROM work_items").get()?.next_check_at, null);
      assert.ok(s.ingestVersion(next, "signal").gap);
      assert.ok(s.ingestVersion({ ...next, observed_at: 0 }, "current").gap);
      assert.equal(s.ingestVersion(next, "current").added, true);
      assert.equal(
        s.ingestVersion(
          { ...next, original_id: "third", version_stamp: "v3", observed_at: 5, occurred_at: 5 },
          "current"
        ).added,
        true
      );
      assert.equal(
        s.ingestVersion(
          { ...input("a", "mail", "星海扩容方案，请林岚核对。"), occurred_at: 6, observed_at: 6 },
          "current"
        ).added,
        false
      );
      assert.equal(s.ingestVersion(input("b", "private"), "current").cleared, true);
      assert.ok(
        s.db.prepare("SELECT 1 FROM pragma_table_info('agent_turns') WHERE name='execution_json'").get()
      );
      assert.equal(s.db.prepare("SELECT COUNT(*) n FROM originals WHERE active=1").get()?.n, 1);
    });
  }
}

test("交错写入的旧时钟可替换、回溯更正和撤销，事实记录区间不得倒置", async (t) => {
  const { isolatedRoot } = await import("./fixtures/CoreSamples.js");
  const file = join(isolatedRoot(t), "race.sqlite");
  const first = seed(t, file);
  const second = new LoomLiteDb(file);
  t.after(() => second.close());
  first.fact(fact("v1", 10, 120), 100);
  second.fact(fact("v2", 20, 150), 90);
  const version = first.correct("v2", "修正金额", 15, 80);
  second.undoCorrection(version, 70);
  assert.equal(
    first.db.prepare("SELECT count(*) n FROM narrative_facts WHERE recorded_until<created_at").get()?.n,
    0
  );
  assert.equal(
    first.db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id='v1'").get()?.recorded_until,
    100
  );
  assert.equal(
    first.db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(version)
      ?.recorded_until,
    80
  );
  assert.deepEqual(first.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("仅本机和多项目更正保留关联复核位置，不向外部模型重放本人决定", async (t) => {
  const { nextWake } = await import("@veloom/context-loom/lite/LoomSchedule");
  for (const mixed of [false, true]) {
    const s = seed(t);
    if (mixed)
      s.source({ source_id: "private", category: "chat", project_scope_id: "p2", access_tier: "full" });
    const citations_json = mixed ? refs("a", "b") : refs("b");
    s.fact({ ...fact("f1", 10, 120), citations_json }, 10);
    work(s, "w", citations_json);
    const id = s.correct("f1", "采购预算上限 130", 5, 25);
    const next = () => s.db.prepare("SELECT next_check_at FROM work_items").get()?.next_check_at;
    assert.equal(next(), 25);
    assert.equal(nextWake(s.db), Infinity);
    s.undoCorrection(id, 35);
    assert.equal(next(), 35);
    assert.equal(nextWake(s.db), Infinity);
  }
});

test("批量卡片历史按领域和引文归属限量，长期清退保留历史及本人编辑依据", async (t) => {
  const { viewLoom } = await import("@veloom/context-loom/lite/LoomView");
  const s = seed(t);
  for (let i = 0; i < 120; i++) s.fact(fact("version" + i, i + 1, 100 + i), i + 1);
  s.fact({ ...fact("other", 123, 42, "b"), supersession_key: "other" }, 123);
  for (let i = 0; i < 60; i++) {
    work(s, String(i), refs(i % 2 ? "b" : "a"));
    s.card(
      {
        ...activeCard(refs(i % 2 ? "b" : "a")),
        work_id: String(i),
        dedupe_key: "work" + i,
        initial_snap_json: JSON.stringify({ draft: "初稿" }),
        facets_json: JSON.stringify(
          i === 0 ? { replyDrafts: [{ id: "d", edited: true, bodyText: "手稿" }] } : {}
        ),
      },
      124
    );
  }
  const cards = viewLoom(s.db, true).cards;
  assert.equal(cards.length, 60);
  for (const c of cards) {
    assert.equal(c.facts.length, Number(c.workId) % 2 ? 1 : 32);
    assert.equal(c.facts[0].id, Number(c.workId) % 2 ? "other" : "version119");
  }
  s.db.exec("UPDATE work_cards SET card_state='handled'");
  const before = s.usage();
  s.prune(300 * day);
  const after = s.usage();
  assert.ok(after.archivedFactBytes > 0 && after.terminalCardBytes > 0);
  assert.equal(after.archivedFactBytes, before.archivedFactBytes);
  assert.equal(after.terminalCardBytes, before.terminalCardBytes);
  assert.ok(after.snapshotBytes > 0 && after.snapshotBytes < before.snapshotBytes);
  assert.match(
    String(
      s.db.prepare("SELECT initial_snap_json FROM work_cards WHERE work_id='0'").get()?.initial_snap_json
    ),
    /初稿/
  );
});

test("已升级旧库中丢失复核时钟的未结工作只恢复复核，备份不重放", async (t) => {
  const { isolatedRoot } = await import("./fixtures/CoreSamples.js");
  const file = join(isolatedRoot(t), "review.sqlite");
  const old = seed(t, file);
  work(old);
  const due = Date.now() + day;
  old.db
    .prepare(`UPDATE work_items SET due_at=?,next_check_at=NULL,next_steps_json='{"invalidated":1}'`)
    .run(due);
  const archived = old.backup();
  old.close();
  const reopened = new LoomLiteDb(file);
  t.after(() => reopened.close());
  const live = reopened.db.prepare("SELECT next_check_at,next_steps_json FROM work_items").get()!;
  assert.equal(live.next_check_at, due);
  assert.deepEqual(JSON.parse(String(live.next_steps_json)), { invalidated: 1, checkAt: due });
  reopened.restore(archived);
  reopened.close();
  const restored = new LoomLiteDb(file);
  t.after(() => restored.close());
  assert.equal(restored.db.prepare("SELECT next_check_at FROM work_items").get()?.next_check_at, null);
});
