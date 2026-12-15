import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  authorityMap,
  type Binding,
  clearIdentity,
  hash,
  iso,
  key,
} from "../packages/context-loom/src/core/Contracts.js";
import { checkLibraryPayload, packLibrary } from "../packages/context-loom/src/core/LibraryBackup.js";
import { currentReferences } from "../packages/context-loom/src/core/LibraryLinks.js";
import { maintainLibrary, reserveLibrary } from "../packages/context-loom/src/core/LibraryRetention.js";
import {
  asReference,
  available,
  bindClaim,
  type CatalogHeader,
  type Content,
  documentId,
  type Entry,
  headers,
  libraryHistory,
  limits,
  loadParts,
  manifest,
  type Manifest,
  projectDocument,
  type StoredClaim,
  writeVersion,
} from "../packages/context-loom/src/core/LibraryStorage.js";
import { day, entries } from "../packages/context-loom/src/core/MemoryStore.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { noon, original, owner, samples, workspace } from "./fixtures/CoreSamples.js";
import { memoryFlow } from "./fixtures/MemoryFlow.js";

const now = Date.parse(noon);
const ago = (days: number) => now - days * day;
const second: Binding = { ...workspace, account: "two", fingerprint: "other", source: "workspace:two" };
interface Options {
  age?: number;
  size?: number;
  priority?: number;
  source?: Binding;
  state?: Entry["state"];
  role?: CatalogHeader["role"];
  author?: Manifest["author"];
  type?: string;
  quote?: string;
  held?: number;
  human?: boolean;
}

// Use the actual manifests, evidence bindings, immutable paragraphs, indexed
// claims and rollback semantics. Large filler is confined to a private database.
function setup(t: TestContext) {
  const h = setUp(t, [workspace, second]);
  const { db } = h;
  const scopeFor = (b: Binding) => authorityMap([b]).get(b.source)!;
  function evidence(name: string, opt: Options = {}) {
    const b = opt.source ?? workspace;
    const scope = scopeFor(b);
    const quote = opt.quote ?? name + "进展已记录。";
    const when = iso(ago(opt.age ?? 0));
    const ref = key("proof", name, scope, quote, when);
    const c: StoredClaim = {
      authority: scope,
      physical: clearIdentity(b),
      label: {
        id: key("record", ref),
        domain: b.domain,
        group: "运营",
        topic: name,
        period: "本期",
      },
      evidence: {
        id: ref,
        origin: key("origin", ref),
        actor: "",
        source: b.source,
        version: hash(name, quote, when),
        locator: name + ".md",
        positions: [name + ".md"],
        title: name,
        when,
        quote,
        start: 0,
        end: quote.length,
        value: quote,
        subject: "",
        attribute: "进展",
        effective: "",
        type: opt.type ?? "fact",
      },
    };
    return c;
  }
  function draft(name: string, opt: Options = {}) {
    const source = opt.source ?? workspace;
    const scope = scopeFor(source);
    const slot = key("slot", name);
    const id = documentId(scope, slot, 1);
    const at = ago(opt.age ?? 0);
    const head: Entry = {
      id,
      source: source.source,
      scope,
      physical: clearIdentity(source),
      slot,
      volume: 1,
      revision: 0,
      updated: at,
      chars: 0,
      priority: opt.priority ?? 62,
      state: opt.state ?? "current",
      held: opt.held ?? 0,
    };
    const label: CatalogHeader = {
      id,
      title: name,
      role: opt.role ?? "domain",
      domain: source.domain,
      topic: name,
      group: "运营",
    };
    const c = evidence(name, opt);
    const body: Content = {
      id: key(id, "paragraph"),
      text: opt.size ? "字".repeat(opt.size) : c.evidence.quote,
      human: opt.human ?? false,
      refs: [c.evidence.id],
      topic: name,
    };
    return { head, label, c, body, at, author: opt.author ?? "model" };
  }
  function save(d: ReturnType<typeof draft>, extra: Content[] = []) {
    const { head, label, c, body, at, author } = d;
    bindClaim(db, head.scope, c);
    writeVersion(db, head, label, [body, ...extra], author, at, "归纳");
    return d;
  }
  const page = (name: string, opt?: Options) => save(draft(name, opt));
  function context(d: ReturnType<typeof page>, state: string, basis = "", suffix = "") {
    const id = key("context", d.head.id, suffix);
    const ref = asReference(d.head.id, loadParts(db, manifest(db, d.head))[0]);
    db.run(
      "INSERT INTO matters VALUES(?,1,?,?,?)",
      id,
      state,
      basis,
      JSON.stringify({ id, evidence: [d.c.evidence], documentRefs: [ref] })
    );
    db.run("INSERT INTO library_uses VALUES(?,?,?,?,?)", id, ref.id, ref.anchor, ref.revision, ref.digest);
    return id;
  }
  const get = (id: string) => headers(db, id)[0];
  const maintain = (at = now) => db.tx(() => maintainLibrary(db, at));
  const live = () => headers(db).filter((v) => !v.held && v.state === "current");
  const empty = (table: string) => Number(db.sql.prepare("SELECT count(*) n FROM " + table).get()!.n) === 0;
  const integrity = () => assert.deepEqual(db.sql.prepare("PRAGMA foreign_key_check").all(), []);
  return { ...h, scopeFor, evidence, draft, save, page, context, get, maintain, live, empty, integrity };
}

test("The 301st page retires only the least valuable eligible head and leaves a reversible, attributable history", (t) => {
  const h = setup(t);
  const { db } = h;
  const [low, older, fresh] = db.tx(() => {
    const candidates = [
      h.page("低值", { age: 61, priority: 41 }),
      h.page("更老", { age: 150, priority: 70 }),
      h.page("刚好30天", { age: 30, priority: 1 }),
    ];
    for (let i = 3; i < limits.active; i++) h.page("近期" + i);
    h.page("冷历史", { state: "history" });
    h.page("封存", { held: -1 });
    return candidates;
  });
  assert.equal(available(db), 0);
  const prior = libraryHistory(db, low.head.id);
  const d = h.draft("本次新增");
  db.tx(() => {
    reserveLibrary(db, d.head, d.body.text.length, now);
    assert.equal(available(db), limits.volume);
    h.save(d);
  });
  assert.equal(h.get(low.head.id).state, "history");
  assert.equal(h.get(low.head.id).updated, now);
  assert.equal(h.get(older.head.id).state, "current");
  assert.equal(h.get(fresh.head.id).state, "current");
  assert.deepEqual(libraryHistory(db, low.head.id), prior);
  assert.deepEqual(projectDocument(db, h.get(low.head.id)).evidence, [low.c.evidence]);
  assert.equal(h.live().length, limits.active);
  const packed = packLibrary(db, new Set([low.head.id]));
  checkLibraryPayload(packed);
  assert.equal(packed[0].state, "history");
  assert.equal(packed[0].references[0].ref, low.c.evidence.id);
  h.maintain();
  assert.equal(h.get(low.head.id).state, "history");
  h.integrity();
});

test("The ordinary writer handles a full shelf once, keeps the cold article readable and does not oscillate on replay", async (t) => {
  const h = setup(t);
  const old = h.db.tx(() => {
    for (let i = 1; i < limits.active; i++) h.page("保留记录" + i);
    return h.page("去年活动会场", { age: 60, priority: 35 });
  });
  h.set(workspace, original(samples.roster, "名册.md"));
  const first = await h.run();
  assert.equal(first.status, "completed", JSON.stringify(first.issues));
  assert.equal(h.live().length, limits.active);
  assert.equal(h.get(old.head.id).state, "history");
  assert.equal(h.docs.history(old.head.id)[0].body, old.body.text);
  assert.ok(h.docs.library().some((v) => v.status === "current" && v.topic === "人才盘点"));
  const previous = headers(h.db);
  h.advance(day);
  const next = await h.run();
  assert.equal(next.status, "completed", JSON.stringify(next.issues));
  assert.deepEqual(headers(h.db), previous);
  h.integrity();
});

test("A protected full shelf reports the pressure and preserves the source for a later retry", async (t) => {
  const h = setup(t);
  const old = h.db.tx(() => {
    for (let i = 1; i < limits.active; i++) h.page("近期不可腾挪" + i);
    return h.page("年会预订", { age: 30, priority: 30 });
  });
  const before = headers(h.db);
  h.set(workspace, original(samples.roster, "名册.md"));
  const failed = await h.run();
  assert.equal(failed.status, "partial");
  assert.match(failed.issues.join(" "), /活跃文档容量不足/);
  assert.deepEqual(headers(h.db), before);
  assert.equal(h.empty("originals"), false);
  h.advance(day);
  const retried = await h.run();
  assert.equal(retried.status, "completed", JSON.stringify(retried.issues));
  assert.equal(h.get(old.head.id).state, "history");
  assert.ok(h.docs.library().some((v) => v.status === "current" && v.topic === "人才盘点"));
  h.integrity();
});

test("Editing an existing document at one million characters reserves just the difference and keeps the author's receipt", (t) => {
  const h = setup(t);
  const [old, editable] = h.db.tx(() => {
    for (let i = 0; i < 19; i++) h.page("占用" + i, { size: 50_000 });
    return [h.page("较早的机器记录", { age: 90, size: 200 }), h.page("近期记录", { size: 49_800 })];
  });
  const draft = {
    ...task(editable.head.id, editable.head.revision),
    title: editable.label.title,
    body: "改".repeat(50_000),
  };
  const edited = h.docs.change("edit", draft);
  assert.equal(edited.body, draft.body);
  assert.equal(h.get(old.head.id).state, "history");
  assert.equal(
    h.live().reduce((total, p) => total + p.chars, 0),
    limits.total
  );
  assert.deepEqual(h.docs.change("edit", draft), edited);
  assert.equal(h.docs.history(editable.head.id).length, 2);
  h.maintain(now + 500 * day);
  assert.equal(h.get(editable.head.id).state, "current");
  assert.equal(h.docs.history(editable.head.id)[1].body, draft.body);
  h.integrity();
});

test("Character pressure accounts for replacement size once, reserves multiple pages and rolls back a failed write", (t) => {
  const h = setup(t);
  const { db } = h;
  const [small, other, existing] = db.tx(() => {
    const pages = [
      h.page("低值小页", { size: 20_000, age: 60 }),
      h.page("低值续页", { size: 30_000, age: 90 }),
    ];
    for (let i = 0; i < 19; i++) pages.push(h.page("近期大页" + i, { size: 50_000 }));
    return pages;
  });
  assert.equal(
    h.live().reduce((n, v) => n + v.chars, 0),
    1_000_000
  );
  db.tx(() => reserveLibrary(db, existing.head, 50_000, now));
  assert.equal(h.get(other.head.id).state, "current");
  const d = h.draft("新稿", { size: 50_000 });
  assert.throws(
    () =>
      db.tx(() => {
        reserveLibrary(db, d.head, 50_000, now);
        assert.equal(available(db), 50_000);
        h.save(d);
        throw Error("后续写入失败");
      }),
    /后续写入失败/
  );
  assert.equal(h.get(other.head.id).state, "current");
  assert.equal(h.get(small.head.id).state, "current");
  assert.equal(h.get(d.head.id), undefined);
  const next = h.draft("正常新稿", { size: 50_000 });
  db.tx(() => {
    reserveLibrary(db, next.head, 50_000, now);
    h.save(next);
  });
  assert.equal(h.get(other.head.id).state, "history");
  assert.equal(h.get(small.head.id).state, "history");
  assert.equal(available(db), 0);
  assert.equal(
    h.live().reduce((n, v) => n + v.chars, 0),
    limits.total
  );
  h.integrity();
});

test("An impossible reservation leaves no collateral archive and preserves the ordinary capacity error", (t) => {
  const h = setup(t);
  const { db } = h;
  const old = db.tx(() => {
    for (let i = 0; i < 19; i++) h.page("占用" + i, { size: 50_000 });
    h.page("小页", { size: 40_000 });
    return h.page("唯一冷页", { age: 45, size: 10_000 });
  });
  const extra = h.draft("需要五万字", { size: 50_000 });
  assert.throws(() => reserveLibrary(db, extra.head, 50_000, now), /一起提交/);
  assert.throws(() => maintainLibrary(db, now), /一起提交/);
  for (const count of [50_000, 50_001]) db.tx(() => reserveLibrary(db, extra.head, count, now));
  assert.equal(h.get(old.head.id).state, "current");
  assert.throws(() => db.tx(() => h.save(extra)), /活跃文档容量不足/);
  assert.equal(h.get(extra.head.id), undefined);
  const oversize = h.draft("单篇超额", { size: 50_001 });
  assert.throws(() => db.tx(() => h.save(oversize)), /活跃文档容量不足/);
  db.tx(() => reserveLibrary(db, old.head, 10_001, now));
  assert.equal(h.get(old.head.id).state, "current", "never retire the head being edited");
  h.integrity();
});

test("Manual edits, decisions, active norms, open work, live or staged references, and authority holds cannot be displaced", (t) => {
  const h = setup(t);
  const { db } = h;
  const aged = { age: 730, priority: 35 };
  const protectedPages = db.tx(() => {
    const manual = h.page("曾经手改", { ...aged, author: "human" });
    writeVersion(
      db,
      manual.head,
      { ...manual.label, title: "后来自动更新" },
      [manual.body],
      "model",
      ago(600),
      "更新标题"
    );
    const pages = [
      manual,
      h.page("当前人工段", { ...aged, human: true }),
      h.page("已决策", { ...aged, author: "decision" }),
      h.page("原文决定", { ...aged, type: "decision" }),
      h.page("明确分工", { ...aged, type: "request" }),
      h.page("问题未定", { ...aged, type: "open" }),
      h.page("术语", { ...aged, priority: 74 }),
      h.page("制度依据", { ...aged, priority: 85, quote: "运营规则按所属月份执行。" }),
      h.page("手册", { ...aged, role: "playbook" }),
      h.page("负责人", { ...aged, role: "entity" }),
      h.page("跟踪事项", { ...aged, role: "matter" }),
      h.page("撤回内容", { ...aged, held: -1 }),
      h.page("待恢复页", { ...aged, held: 7 }),
      h.page("暂停来源", { ...aged, source: second }),
    ];
    for (const state of ["current", "pending", "restricted", "history"]) {
      const item = h.page("已引用" + state, aged);
      h.context(item, state, state === "history" ? "deadline:v1:future" : "");
      pages.push(item);
    }
    const staged = h.page("已登记待办", aged);
    const pin = asReference(staged.head.id, loadParts(db, manifest(db, staged.head))[0]);
    db.run(
      "INSERT INTO duties VALUES(?,?,?,'staged',?)",
      "d",
      "yet-to-publish",
      "basis",
      JSON.stringify({ documentRefs: [pin] })
    );
    const hidden = h.page("手动移除留痕", aged);
    db.run("INSERT INTO library_hidden VALUES(?,?,?)", hidden.head.id, key("hidden"), hash("hidden"));
    const sealed = h.page("封存恢复材料", aged);
    const [payload] = packLibrary(db, new Set([sealed.head.id]));
    db.run(
      "INSERT INTO library_recovery VALUES(?,?,?)",
      sealed.head.id,
      sealed.head.physical,
      JSON.stringify(payload)
    );
    pages.push(staged, hidden, sealed);
    return pages;
  });
  const auth = db.auth;
  db.tx(() => db.set("auth", { ...auth, selection: { ...auth.selection, paused: [second.source] } }));
  const before = headers(db);
  h.maintain();
  assert.deepEqual(headers(db), before);
  const candidate = h.draft("新增");
  db.tx(() => {
    for (let n = h.live().length; n < limits.active; n++) h.page("补足" + n);
    reserveLibrary(db, candidate.head, candidate.body.text.length, now);
  });
  assert.equal(available(db), 0);
  for (const d of protectedPages) assert.equal(h.get(d.head.id).state, "current", d.label.title);
  assert.equal(h.get(protectedPages[11].head.id).held, -1);
  assert.equal(h.get(protectedPages[12].head.id).held, 7);
  h.integrity();
});

test("An old business reference may go cold, but cannot lose its status, version pin or proof to a time cutoff", (t) => {
  const h = setup(t);
  const historical = h.db.tx(() => {
    const item = h.page("旧事实", { age: 190 });
    h.context(item, "history");
    return item;
  });
  h.maintain();
  assert.equal(h.get(historical.head.id).state, "history");
  h.maintain(now + 400 * day);
  assert.deepEqual(projectDocument(h.db, h.get(historical.head.id)).evidence, [historical.c.evidence]);
  assert.equal(h.empty("library_uses"), false);
  h.integrity();
});

test("Only unsupported idea paragraphs leave a mixed page; older manifests, pins and recovery material survive", (t) => {
  const h = setup(t);
  const { db } = h;
  const [mixed, early, expired, linked] = db.tx(() => {
    const d = h.draft("业务事实", { age: 60 });
    const old = h.evidence("早期设想", { age: 100, type: "idea" });
    bindClaim(db, d.head.scope, old);
    h.save(d, [{ id: key("idea"), human: false, text: "早期想法", refs: [old.evidence.id] }]);
    const live = h.page("仍被引用的想法", { age: 300, type: "idea" });
    h.context(live, "current");
    return [
      d,
      h.page("未满90天", { age: 89, type: "idea" }),
      h.page("已满90天", { age: 90, type: "idea" }),
      live,
    ];
  });
  h.maintain();
  assert.equal(h.get(early.head.id).state, "current");
  assert.equal(h.get(expired.head.id), undefined);
  assert.equal(h.get(linked.head.id).state, "current");
  assert.equal(h.get(mixed.head.id).revision, 2);
  const history = libraryHistory(db, mixed.head.id);
  assert.deepEqual(
    history.map((v) => v.body),
    [mixed.body.text + "\n\n早期想法", mixed.body.text]
  );
  const [packed] = packLibrary(db, new Set([mixed.head.id]));
  assert.equal(packed.references.length, 2);
  checkLibraryPayload([packed]);
  h.maintain();
  assert.deepEqual(libraryHistory(db, mixed.head.id), history);
  assert.equal(
    db.sql.prepare("SELECT 1 FROM library_claims WHERE ref=?").get(expired.c.evidence.id),
    undefined
  );
  h.integrity();
});

test("Cold machine history has its own age, page and text bounds without charging the live budget", (t) => {
  const h = setup(t);
  const { db } = h;
  const [low, expired, recent] = db.tx(() => {
    for (let i = 0; i < 299; i++) h.page("留档" + i, { age: 120, state: "history" });
    const list = [
      h.page("低价值", { priority: 25, age: 150, state: "history" }),
      h.page("过期", { priority: 97, age: 365, state: "history" }),
      h.page("仍需追溯", { priority: 64, age: 155, state: "history" }),
    ];
    h.page("热页");
    return list;
  });
  h.maintain();
  assert.equal(headers(db).filter((v) => v.state === "history").length, limits.active);
  assert.equal(h.get(low.head.id), undefined);
  assert.equal(h.get(expired.head.id), undefined);
  assert.equal(h.get(recent.head.id).state, "history");
  assert.equal(h.live().length, 1);
  assert.equal(available(db), limits.volume);
  db.tx(() => {
    for (let i = 0; i < 21; i++)
      h.page("高价值长稿" + i, { size: 50_000, priority: 80, age: 45, state: "history" });
  });
  h.maintain();
  const history = headers(db).filter((v) => v.state === "history");
  assert.equal(
    history.reduce((n, h) => n + h.chars, 0),
    limits.total
  );
  assert.equal(history.length, 20);
  assert.equal(available(db), limits.volume);
  h.maintain(now + 400 * day);
  assert.equal(headers(db).length, 1);
  assert.equal(headers(db)[0].state, "history");
  assert.equal(headers(db)[0].updated, now + 400 * day);
  h.integrity();
});

test("The same maintenance pass counts newly archived and just reserved pages against the cold budget", (t) => {
  const h = setup(t);
  const [old, newly, reserved] = h.db.tx(() => {
    for (let i = 0; i < limits.active - 1; i++) h.page("已归档" + i, { age: 110, state: "history" });
    return [
      h.page("旧活动", { age: 120, state: "history", priority: 42 }),
      h.page("本轮归档", { age: 190, priority: 20 }),
      h.page("刚为新文腾出", { age: 0, state: "history", priority: 15 }),
    ];
  });
  h.maintain();
  assert.equal(headers(h.db).length, limits.active);
  assert.equal(h.get(old.head.id), undefined);
  assert.equal(h.get(newly.head.id).state, "history");
  assert.equal(h.get(reserved.head.id).state, "history");
  const previous = headers(h.db);
  h.maintain();
  assert.deepEqual(headers(h.db), previous);
  h.integrity();
});

test("Only unreferenced derived claims and stale option caches are collected, scoped to active authorizations", (t) => {
  const h = setup(t);
  const { db } = h;
  const ordinary = h.evidence("无主的引文", { age: 180 });
  const paused = h.evidence("暂停中的无主引文", { age: 180, source: second });
  const recovery = h.evidence("封存的恢复凭证", { age: 180 });
  const [current, history, restricted, mismatch, held] = db.tx(() => {
    for (const c of [ordinary, paused, recovery]) bindClaim(db, c.authority, c);
    db.run(
      "INSERT INTO library_recovery VALUES(?,?,?)",
      key("restore"),
      recovery.physical,
      JSON.stringify({ scope: recovery.authority, references: [{ ref: recovery.evidence.id }] })
    );
    // The same opaque ref in another scope cannot keep an unrelated machine
    // claim alive, even if that other scope still has a live index.
    const peer = h.draft("其他范围", { source: second });
    peer.c.evidence.id = ordinary.evidence.id;
    peer.body.refs = [ordinary.evidence.id];
    h.save(peer);
    const page = h.page("可用判断");
    const ids = ["current", "history", "restricted", "pending"].map((state, i) =>
      h.context(page, state, "", String(i))
    );
    ids.push(h.context(peer, "history"));
    const proposals = [{ kind: "decision", refs: [page.c.evidence.id] }];
    for (const id of [...ids, "orphan"])
      db.set("libraryChoices:" + id, { owner: owner.name, choices: proposals });
    db.set("libraryChoices:" + ids[3], {
      owner: owner.name,
      choices: [{ kind: "decision", refs: [key("expired")] }],
    });
    db.set("application:libraryChoices:untouched", { owner: "test" });
    const auth = db.auth;
    db.set("auth", { ...auth, selection: { ...auth.selection, paused: [second.source] } });
    return ids;
  });
  h.maintain();
  const retained = (c: StoredClaim, scope = c.authority) =>
    !!db.sql.prepare("SELECT 1 FROM library_claims WHERE scope=? AND ref=?").get(scope, c.evidence.id);
  assert.equal(retained(ordinary), false);
  assert.equal(retained(ordinary, h.scopeFor(second)), true);
  assert.equal(retained(paused), true);
  assert.equal(retained(recovery), true);
  assert.deepEqual(
    db.sql
      .prepare("SELECT id FROM meta WHERE id GLOB 'libraryChoices:*'")
      .all()
      .map((r) => String(r.id))
      .sort(),
    [current, restricted, held].map((s) => "libraryChoices:" + s).sort()
  );
  assert.equal(db.sql.prepare("SELECT 1 FROM meta WHERE id=?").get("libraryChoices:" + history), undefined);
  assert.equal(db.sql.prepare("SELECT 1 FROM meta WHERE id=?").get("libraryChoices:" + mismatch), undefined);
  assert.deepEqual(db.meta("application:libraryChoices:untouched"), { owner: "test" });
  h.integrity();
});

const idea = "考虑从行政组开始试行月度轮值。";
function finish(h: ReturnType<typeof memoryFlow>) {
  h.db.tx(() => maintainLibrary(h.db, h.journal.now()));
}

test("An unsupported idea fades after 90 days even when the author rewrote the same source at day 45", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea));
  await h.read();
  const [initial] = h.docs.library();
  assert.equal(initial.evidence[0].type, "idea");
  h.days(45);
  h.set(workspace, h.material("建议讨论从行政组开始试行月度轮值。"));
  await h.read();
  h.days(44);
  h.set(workspace);
  await h.read();
  finish(h);
  assert.ok(h.docs.library().some((d) => d.id === initial.id));
  h.days(1);
  h.tick();
  finish(h);
  assert.equal(entries(h.db).length, 0);
  assert.equal(h.doc(), undefined);
  assert.deepEqual(h.docs.library(), []);
  assert.deepEqual(packLibrary(h.db), []);
  for (const table of [
    "library_uses",
    "library_claims",
    "library_versions",
    "library_nodes",
    "library_index",
  ]) {
    assert.equal(h.db.sql.prepare("SELECT count(*) n FROM " + table).get()?.n, 0, table);
  }
});

test("Independent evidence extends a linked idea and a long-term goal protects only its own subject", async (t) => {
  const h = memoryFlow(t);
  h.set(workspace, h.material(idea), h.material("考虑延后启动。", "其他", undefined, "其他试点"));
  await h.read();
  h.add("goal", "持续改善月度轮值");
  h.days(100);
  h.set(workspace);
  await h.read();
  finish(h);
  assert.deepEqual(
    h.docs.library().map((p) => p.topic),
    ["排班优化"]
  );
  assert.ok(entries(h.db).some((e) => e.kind === "goal"));
  assert.ok(h.docs.library()[0].evidence.some((e) => e.type === "idea"));
  h.days(500);
  h.tick();
  finish(h);
  assert.equal(h.docs.library()[0].status, "current");
  assert.equal(h.docs.library()[0].evidence[0].type, "idea");

  const supported = memoryFlow(t);
  supported.set(workspace, supported.material(idea));
  await supported.read();
  const ref = entries(supported.db)[0].proof;
  supported.days(45);
  supported.set(workspace, supported.material("正式批准月度轮值，已安排试点。", "批示"));
  await supported.read();
  supported.days(55);
  supported.set(workspace);
  await supported.read();
  finish(supported);
  const support = entries(supported.db).find((e) => e.kind === "idea")!;
  assert.ok(support.supporters?.length);
  assert.ok(supported.docs.library().some((p) => p.evidence.some((e) => e.id === ref)));
  assert.ok(supported.docs.library().some((p) => p.evidence.some((e) => e.type === "decision")));
});

test("A new, exact business event resumes the original cold page without reusing its retired evidence", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.roster, "名册.md"));
  assert.equal((await h.run()).status, "completed");
  const [first] = h.docs.library();
  const refs = h.docs.list()[0].documentRefs!;
  assert.ok(currentReferences(h.db, refs));
  h.set(workspace);
  h.advance(181 * day);
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.docs.library()[0].status, "history");
  assert.equal(currentReferences(h.db, refs), false);
  h.advance(day);
  const quiet = await h.run();
  assert.equal(quiet.calls.length, 0);
  assert.equal(h.docs.library()[0].status, "history");
  const at = iso(now + 183 * day);
  h.advance(day);
  h.set(
    workspace,
    original(samples.roster.replace("2026年四季度", "2027年二季度"), "第二批.md", { when: at })
  );
  const update = await h.run();
  assert.equal(update.status, "completed", update.issues.join());
  const current = h.docs.library();
  assert.equal(current.length, 1);
  const [next] = current;
  assert.equal(next.status, "current");
  assert.equal(next.id, first.id);
  assert.equal(next.revision, first.revision + 1);
  assert.deepEqual(next.paragraphs[0], first.paragraphs[0]);
  assert.match(next.body, /2026年四季度[\s\S]+2027年二季度/);
  const fresh = h.docs.list().filter((d) => d.status === "current");
  assert.equal(fresh.length, 1);
  assert.ok(fresh[0].evidence.every((e) => e.when === at));
  assert.ok(fresh[0].documentRefs?.every((r) => r.id === first.id && r.anchor !== first.paragraphs[0].id));
  assert.equal((await h.run()).calls.length, 0);
  assert.deepEqual(h.docs.library(), current);
});

test("At 35k the author keeps the page editable, at 50k one new event moves to the next volume without rewriting a manual paragraph", async (t) => {
  const h = setUp(t, [workspace]);
  const source = original(samples.roster, "名册.md");
  h.set(workspace, source);
  assert.equal((await h.run()).status, "completed");
  const [first] = h.docs.library();
  for (const length of [34_999, 35_000, 35_001, 49_999, 50_000]) {
    const page = h.docs.library()[0];
    const body = first.body + "\n\n" + "记".repeat(length - first.body.length - 2);
    h.docs.change("edit", { ...task(first.id, page.revision), title: first.title, body });
    const [edited] = h.docs.library();
    assert.equal(edited.body, body);
    assert.equal(!!edited.compactReview, length >= 35_000);
    assert.deepEqual(edited.paragraphs[0], first.paragraphs[0]);
  }
  const [full] = h.docs.library();
  assert.throws(
    () =>
      h.docs.change("edit", { ...task(full.id, full.revision), title: full.title, body: full.body + "满" }),
    /5 万字|50000/
  );
  h.set(workspace, source, original(samples.last, "上一季.md"));
  const changed = await h.run();
  assert.equal(changed.status, "completed", changed.issues.join());
  const pages = h.docs.library();
  assert.equal(pages.length, 2);
  const current = pages.find((d) => d.id === first.id)!;
  assert.equal(current.body, full.body);
  assert.equal(current.revision, full.revision);
  assert.deepEqual(current.paragraphs, full.paragraphs);
  const continued = pages.find((d) => d.id !== first.id)!;
  assert.match(continued.title, /续篇 2/);
  assert.match(continued.body, /10人/);
  assert.equal((await h.run()).calls.length, 0);
  assert.deepEqual(h.docs.library(), pages);
});

test("A retired request can cool only when all its own paragraph links have closed, with no live duties or pending work", (t) => {
  const h = setup(t);
  const { old, question, other, unknown } = h.db.tx(() => {
    const old = h.page("已完结的交接", { age: 400, type: "request" });
    const question = h.page("上轮分组讨论", { age: 400, type: "open" });
    const other = h.page("仍有人在等", { age: 400, type: "request" });
    const unknown = h.page("归属未明", { age: 400, type: "open" });
    for (const item of [old, question, other]) h.context(item, "history");
    h.context(other, "pending", "", "pending");
    return { old, question, other, unknown };
  });
  h.maintain();
  assert.deepEqual(
    [old, question, other, unknown].map((d) => h.get(d.head.id).state),
    ["history", "history", "current", "current"]
  );
  assert.equal(libraryHistory(h.db, old.head.id)[0].body, old.body.text);
  h.integrity();
});
