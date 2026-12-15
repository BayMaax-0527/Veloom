import test from "node:test";
import assert from "node:assert/strict";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { makeSnapshot, parseSnapshot, restoreSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { letter, setUp, task } from "./fixtures/CoreHarness.js";
import { original, workspace, mailbox, sent, samples, noon, owner } from "./fixtures/CoreSamples.js";

const rule = "运营组 2026年四季度 报销政策。差旅发票应在返回后十天内登记。";
const another = "运营组 2027年一季度 报销政策。住宿费需提供电子发票。";
const title = "报销说明.md";

test("An independent policy is committed and accessible before the first judgment, with no tracking or actions", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(rule, title));
  let during = "";
  const run = await h.run({
    ...h.service,
    async infer(request, signal) {
      if (request.stage === "S2")
        during = h.docs
          .library()
          .map((d) => d.body)
          .join("\n");
      return h.service.infer(request, signal);
    },
  });
  assert.equal(run.status, "completed", run.issues.join());
  assert.match(during, /发票/);
  assert.deepEqual(h.docs.tracked(), []);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  const lib = h.docs.library();
  assert.equal(lib.length, 1);
  const [d] = lib;
  assert.ok(d.id.startsWith("doc:"));
  assert.ok(!h.docs.list().some((j) => j.id === d.id));
  assert.deepEqual(d.matterIds, []);
  assert.equal(d.proposals.length, 0);
  assert.equal(d.body, d.paragraphs.map((p) => p.text).join("\n\n"));
  const anchor = d.paragraphs.find((p) => p.text.includes("发票"))!;
  assert.ok(anchor.refs.length);
  assert.equal(h.docs.inspect(d.id, anchor.refs[0]).content, rule);
  const edit = {
    ...task(d.id, d.revision),
    title: "费用核销规则",
    body: d.body + "\n\n本人要求保留纸质原件。",
  };
  const saved = h.docs.change("edit", edit);
  assert.deepEqual(h.docs.change("edit", edit), saved);
  assert.throws(() => h.docs.change("edit", { ...edit, body: "不可偷偷换入" }), /编号|请求/);
  assert.equal(h.docs.history(d.id).length, 2);
  h.db.close();
  const db = new CoreDatabase(h.root);
  try {
    const docs = new Documents(new Journal(db, h.journal.now));
    const [doc] = docs.library();
    assert.equal(doc.id, d.id);
    assert.equal(doc.body, saved.body);
    assert.equal(doc.title, edit.title);
    assert.deepEqual(docs.tracked(), []);
    assert.equal(doc.paragraphs.find((p) => p.id === anchor.id)?.revision, anchor.revision);
  } finally {
    db.close();
  }
});

test("Failure to commit a paragraph prevents downstream judgments and duties and resumes without rereading the model", async (t) => {
  const h = setUp(t);
  h.seed();
  h.db.sql.exec(
    "CREATE TEMP TRIGGER refuse_node BEFORE INSERT ON library_nodes BEGIN SELECT RAISE(ABORT,'节点写入失败'); END"
  );
  const r = await h.run();
  assert.notEqual(r.status, "completed");
  assert.ok(r.issues.some((s) => s.includes("节点写入失败")));
  const writing = h.service.calls.filter((c) => c.stage === "S2" && JSON.parse(c.input).composition);
  assert.equal(writing.length, 1);
  assert.equal(r.calls.length, h.service.calls.length);
  assert.ok(h.service.calls.filter((c) => !writing.includes(c)).every((c) => c.stage === "S1"));
  assert.deepEqual(
    [h.docs.library(), h.docs.tracked(), h.docs.list(), listTasks(h.journal, h.docs.list())],
    [[], [], [], []]
  );
  h.db.sql.exec("DROP TRIGGER refuse_node");
  const retry = await h.run();
  assert.equal(retry.status, "completed", retry.issues.join());
  assert.ok(!retry.calls.some((c) => c.stage === "S1"));
  assert.equal(listTasks(h.journal, h.docs.list()).length, 1);
  assert.equal(h.docs.tracked().length, 1);
  assert.ok(h.docs.library().length);
  const first = h.docs.library();
  assert.equal((await h.run()).calls.length, 0);
  assert.deepEqual(h.docs.library(), first);
});

test("A failed S2 never hides committed memory, unrelated records progress and replay preserves the paragraph", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(rule, title));
  const result = await h.run({
    ...h.service,
    async infer(r, s) {
      if (r.stage === "S2") throw Error("暂时不能关联");
      return h.service.infer(r, s);
    },
  });
  assert.equal(result.status, "partial");
  const [saved] = h.docs.library();
  assert.ok(saved.body.includes("发票"));
  assert.equal(h.docs.list().length, 0);
  h.set(workspace, original(rule, title), original(another, "另一期.md"));
  const ok = await h.run();
  assert.equal(ok.status, "completed", ok.issues.join());
  const lib = h.docs.library();
  assert.equal(lib.length, 1);
  const [next] = lib;
  assert.equal(next.id, saved.id);
  assert.ok(next.body.includes("住宿费") && next.body.includes("十天内"));
  assert.ok(next.paragraphs.length >= 2);
  assert.ok(
    next.paragraphs.some((p) => p.id === saved.paragraphs[0].id && p.digest === saved.paragraphs[0].digest)
  );
});

test("A one-off email can create one real duty and draft with zero tracked matters", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter(samples.ask));
  h.set(workspace, original(samples.approved, "批复.md"));
  let ordered = false;
  const run = await h.run({
    ...h.service,
    async infer(r, s) {
      if (r.stage === "S4") {
        const duties = h.db.sql.prepare("SELECT count(*) AS n FROM duties").get();
        ordered = !!h.docs.library().length && duties?.n === 1;
      }
      return h.service.infer(r, s);
    },
  });
  assert.equal(run.status, "completed", run.issues.join());
  assert.ok(ordered);
  const work = h.docs.list().find((x) => x.proposals.length)!;
  const p = work.proposals[0];
  assert.equal(p.kind, "draft");
  assert.ok(p.taskId && p.documentRefs?.length);
  assert.notEqual(p.taskId, p.id);
  for (const link of p.documentRefs!) {
    const doc = h.docs.library().find((x) => x.id === link.id)!;
    assert.ok(doc.contextIds.includes(work.id));
    const part = doc.paragraphs.find((s) => s.id === link.anchor)!;
    assert.equal(part.digest, link.digest);
  }
  assert.equal(listTasks(h.journal, h.docs.list()).length, 1);
  assert.deepEqual(h.docs.tracked(), []);
  h.set(sent);
});

test("Independent document edits survive only an authorized, original-matched backup restoration", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(rule, title));
  await h.run();
  const [d] = h.docs.library();
  const input = { ...task(d.id, d.revision), title: "我的制度记录", body: d.body + "\n\n核销须本人复核。" };
  h.docs.change("edit", input);
  const backup = parseSnapshot(JSON.parse(JSON.stringify(makeSnapshot(h.db))));
  const restored = setUp(t, []);
  // restoreSnapshot only accepts a genuinely empty, never-authorized installation.
  const db = new CoreDatabase(restored.root + "/restored");
  t.after(() => db.close());
  restoreSnapshot(db, backup);
  const j = new Journal(db, h.journal.now);
  const docs = new Documents(j);
  const { Pipeline } = await import("../packages/context-loom/src/core/Pipeline.js");
  assert.deepEqual(docs.library(), []);
  j.configure({ ...h.db.auth, revision: db.auth.revision }, db.auth.revision);
  assert.deepEqual(docs.library(), []);
  const grant = j.start("offline-replay", db.auth.revision);
  const run = await new Pipeline(j, grant, h.service, new AbortController().signal).execute();
  assert.equal(run.status, "completed", run.issues.join());
  assert.equal(docs.library()[0].body, input.body);
  assert.equal(docs.history(d.id).at(-1)?.title, input.title);
  j.configure({ ...db.auth, bindings: [] }, db.auth.revision);
  assert.equal(docs.library().length, 0);
  assert.throws(() => docs.history(d.id));
  assert.ok(!JSON.stringify(makeSnapshot(db)).includes("核销须本人复核"));
});

test("A verified edited head restores independently when the previous edition referenced a replaced file", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, original(samples.roster, "同一份.md"));
  assert.equal((await h.run()).status, "completed");
  const [first] = h.docs.library();
  h.docs.change("edit", {
    ...task(first.id, first.revision),
    title: "旧版独有标题",
    body: first.body + "\n\n仅供本人核对。",
  });
  h.set(workspace, original(samples.roster + "\n", "同一份.md", { when: noon }));
  assert.equal((await h.run()).status, "completed");
  const [newer] = h.docs.library();
  h.docs.change("edit", {
    ...task(newer.id, newer.revision),
    title: "最新人才盘点",
    body: newer.body + "\n\n按本批核实结果为准。",
  });
  const [latest] = h.docs.library();
  const backup = parseSnapshot(JSON.parse(JSON.stringify(makeSnapshot(h.db))));
  assert.equal(backup.data.library![0].versions.length, 4);
  const db = new CoreDatabase(h.root + "/restoreCurrent");
  t.after(() => db.close());
  restoreSnapshot(db, backup);
  const j = new Journal(db, h.journal.now);
  const docs = new Documents(j);
  const { Pipeline } = await import("../packages/context-loom/src/core/Pipeline.js");
  j.configure({ ...h.db.auth, revision: db.auth.revision }, db.auth.revision);
  assert.deepEqual(docs.library(), []);
  const run = () =>
    new Pipeline(
      j,
      j.start("offline-replay", db.auth.revision),
      h.service,
      new AbortController().signal
    ).execute();
  const unlock = await run();
  assert.equal(unlock.status, "completed", unlock.issues.join());
  assert.equal(docs.library().length, 1);
  assert.equal(docs.library()[0].id, latest.id);
  assert.equal(docs.library()[0].body, latest.body);
  assert.equal(docs.library()[0].title, latest.title);
  assert.deepEqual(
    docs.history(latest.id).map((v) => v.revision),
    [3, 4]
  );
  assert.ok(db.sql.prepare("SELECT 1 FROM library_recovery WHERE id=?").get(latest.id));
  const visible = parseSnapshot(JSON.parse(JSON.stringify(makeSnapshot(db))));
  assert.deepEqual(
    visible.data.library![0].versions.map((v) => v.revision),
    [3, 4]
  );
  assert.deepEqual(visible.data.withheld?.library, { documents: 1, versions: 2 });
  assert.equal((await run()).calls.length, 0);
  assert.deepEqual(
    docs.history(latest.id).map((v) => v.revision),
    [3, 4]
  );
});

test("A paused source in revision history still restricts an edited mixed document with no remaining quotes from that source", async (t) => {
  const h = setUp(t);
  h.seed();
  assert.equal((await h.run()).status, "completed");
  const [mixed] = h.docs.library();
  const own = mixed.paragraphs.filter((p) =>
    p.refs.every((ref) => mixed.evidence.find((e) => e.id === ref)?.source === workspace.source)
  );
  assert.ok(own.length && own.length < mixed.paragraphs.length);
  const body = own.map((p) => p.text).join("\n\n") + "\n\n本人补充，不再附邮件原话。";
  const withoutMail = h.docs.change("edit", {
    ...task(mixed.id, mixed.revision),
    title: mixed.title,
    body: own.map((p) => p.text).join("\n\n"),
  });
  h.docs.change("edit", { ...task(mixed.id, withoutMail.revision), title: mixed.title, body });
  h.configure([workspace, mailbox, sent], { ...owner, paused: [mailbox.source] });
  const [page] = h.docs.library();
  assert.equal(page.body, body);
  assert.ok(page.evidence.every((e) => e.source === workspace.source));
  assert.equal(page.localReadingOnly, true);
  const { libraryScopeProof } = await import("../packages/context-loom/src/core/LibraryStorage.js");
  const { authorityMap } = await import("../packages/context-loom/src/core/Contracts.js");
  assert.deepEqual(libraryScopeProof(h.db, authorityMap([workspace]).get(workspace.source)!), []);
  assert.equal(h.docs.tracked().length, 0);
});

test("A single rejected paragraph rolls back its connected inputs, never the neighboring obligation in that workspace", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(workspace, ...h.sources.get(workspace.source)!, original(rule, title));
  h.db.sql.exec(`CREATE TEMP TRIGGER refuse_policy BEFORE INSERT ON library_nodes
    WHEN json_extract(NEW.data,'$.topic')='报销政策' BEGIN SELECT RAISE(ABORT,'报销段落写入失败'); END`);
  const partial = await h.run();
  assert.equal(partial.status, "partial", partial.issues.join());
  assert.match(partial.issues.join(), /报销段落写入失败/);
  const ready = h.docs.library();
  assert.deepEqual(
    ready.map((d) => d.topic),
    ["人才盘点"]
  );
  assert.equal(
    h.db.sql
      .prepare("SELECT count(*) AS n FROM library_claims WHERE json_extract(data,'$.label.topic')='报销政策'")
      .get()!.n,
    0
  );
  const tasks = listTasks(h.journal, h.docs.list());
  assert.equal(tasks.length, 1);
  assert.ok(!h.service.calls.filter((c) => c.stage !== "S1").some((c) => c.input.includes("差旅发票")));
  h.db.sql.exec("DROP TRIGGER refuse_policy");
  const retried = await h.run();
  assert.equal(retried.status, "completed", retried.issues.join());
  assert.ok(retried.calls.every((c) => c.stage !== "S1"));
  assert.equal(h.docs.library().length, 2);
  assert.deepEqual(
    h.docs.library().find((d) => d.id === ready[0].id),
    ready[0]
  );
  assert.deepEqual(
    listTasks(h.journal, h.docs.list()).map((a) => a.actionId),
    tasks.map((a) => a.actionId)
  );
  assert.equal((await h.run()).calls.length, 0);
});

test("A failed correction leaves the prior entry pending, hides the old duty and retries exactly once", async (t) => {
  const h = setUp(t);
  h.seed();
  assert.equal((await h.run()).status, "completed");
  const [context] = h.docs.list();
  const [d] = h.docs.library();
  const changed = original(samples.approved, "批复.md");
  h.set(workspace, ...h.sources.get(workspace.source)!, changed, original(rule, title));
  h.db.sql.exec(`CREATE TEMP TRIGGER refuse_update BEFORE INSERT ON library_nodes
    WHEN json_extract(NEW.data,'$.topic')='人才盘点' BEGIN SELECT RAISE(ABORT,'局部变更失败'); END`);
  const run = await h.run();
  assert.equal(run.status, "partial", run.issues.join());
  assert.match(run.issues.join(), /局部变更失败/);
  assert.equal(h.db.sql.prepare("SELECT state FROM matters WHERE id=?").get(context.id)!.state, "pending");
  assert.equal(h.docs.library().find((page) => page.id === d.id)?.body, d.body);
  assert.ok(h.docs.library().some((page) => page.topic === "报销政策"));
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
  h.db.sql.exec("DROP TRIGGER refuse_update");
  const retry = await h.run();
  assert.equal(retry.status, "completed", retry.issues.join());
  assert.equal(h.docs.library().find((page) => page.id === d.id)?.revision, d.revision + 1);
  assert.equal(listTasks(h.journal, h.docs.list()).length, 1);
  assert.equal((await h.run()).calls.length, 0);
});

test("A later complementary channel can continue a unique period after the first source has left the rolling reader", async (t) => {
  const h = setUp(t);
  h.set(workspace, original(samples.roster, "名册.md"));
  assert.equal((await h.run()).status, "completed");
  const [initial] = h.docs.library();
  h.advance(33 * 86400_000);
  h.set(workspace);
  h.set(mailbox, { ...letter(), when: new Date(Date.parse(noon) + 33 * 86400_000).toISOString() });
  const later = await h.run();
  assert.equal(later.status, "completed", later.issues.join());
  const pages = h.docs.library();
  assert.equal(pages.length, 1);
  assert.equal(pages[0].id, initial.id);
  assert.deepEqual(pages[0].paragraphs[0], initial.paragraphs[0]);
  assert.ok(pages[0].body.includes("周三"));
  assert.deepEqual(
    new Set(pages[0].evidence.map((e) => e.source)),
    new Set([workspace.source, mailbox.source])
  );
  assert.equal((await h.run()).calls.length, 0);
});

test("Clearing every paragraph releases every proof. Replay, restart, restore and rollback keep the user's intent", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [first] = h.docs.library();
  const edit = (d: typeof first, body: string, base?: number) =>
    h.docs.change("edit", {
      ...task(d.id, d.revision),
      title: d.title,
      body,
      ...(base && { resolutionBase: base }),
    });
  const replacement = first.body.replace("正式12人", "正式人数需再核实");
  edit(first, replacement);
  const [modified] = h.docs.library();
  edit(modified, "");
  const [empty] = h.docs.library();
  assert.equal(empty.body, "");
  assert.deepEqual(empty.paragraphs, []);
  assert.deepEqual(empty.evidence, []);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  const repeat = await h.run();
  assert.equal(repeat.status, "completed", repeat.issues.join());
  assert.deepEqual(
    h.docs.library().map((d) => [d.body, d.status, d.revision]),
    [["", "current", empty.revision]]
  );
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  edit(h.docs.library()[0], "本批本人仅作记录。");
  const [own] = h.docs.library();
  assert.deepEqual(own.evidence, []);
  const backup = parseSnapshot(JSON.parse(JSON.stringify(makeSnapshot(h.db))));
  const db = new CoreDatabase(h.root + "/emptyRestore");
  t.after(() => db.close());
  restoreSnapshot(db, backup);
  const j = new Journal(db, h.journal.now);
  const docs = new Documents(j);
  const { Pipeline } = await import("../packages/context-loom/src/core/Pipeline.js");
  const { accessibleLibrary } = await import("../packages/shared/src/LibraryAccess.js");
  const { searchCore } = await import("../apps/desktop/src/CoreSearch.js");
  const configure = () => j.configure({ ...h.db.auth, revision: db.auth.revision }, db.auth.revision);
  const run = () =>
    new Pipeline(
      j,
      j.start("offline-replay", db.auth.revision),
      h.service,
      new AbortController().signal
    ).execute();
  configure();
  assert.deepEqual(docs.library(), []);
  await run();
  assert.deepEqual(
    docs.library().map((d) => d.body),
    [own.body]
  );
  const restored = docs.library()[0];
  assert.equal(restored.revision, own.revision);
  const state = {
    ...docs.catalog([]),
    documents: [],
    actions: [],
    coverage: j.coverage(),
    options: {
      enabled: true,
      revision: db.auth.revision,
      sources: db.auth.bindings,
      selection: owner,
      provider: "test",
      model: "replay",
      mail: [],
      projects: [],
    },
  };
  assert.deepEqual(accessibleLibrary(state, "export"), [restored]);
  assert.equal(searchCore(state, "本人仅作记录")[0]?.targetId, restored.id);
  assert.equal(
    searchCore({ ...state, options: { ...state.options, sources: [] } }, "本人仅作记录").length,
    0
  );
  assert.deepEqual(docs.library()[0].evidence, []);
  j.configure({ ...db.auth, bindings: [] }, db.auth.revision);
  assert.deepEqual(docs.library(), []);
  configure();
  assert.deepEqual(docs.library(), []);
  await run();
  assert.deepEqual(
    docs.library().map((d) => d.body),
    [own.body]
  );
  docs.change("edit", {
    ...task(own.id, own.revision),
    title: first.title,
    body: first.body,
    resolutionBase: first.revision,
  });
  const [restoredEdition] = docs.library();
  assert.equal(restoredEdition.body, first.body);
  assert.equal(restoredEdition.revision, own.revision + 1);
  assert.deepEqual(
    restoredEdition.paragraphs.map((p) => [p.id, p.refs]),
    first.paragraphs.map((p) => [p.id, p.refs])
  );
  assert.ok(restoredEdition.paragraphs.every((p) => p.revision > 1));
  assert.equal(restoredEdition.evidence.length, first.evidence.length);
  assert.deepEqual(listTasks(j, docs.list()), []);
  assert.equal((await run()).status, "completed");
  assert.equal(docs.library()[0].body, first.body);
  assert.equal(docs.library()[0].revision, restoredEdition.revision);
  assert.equal(listTasks(j, docs.list()).length, 1);
});

test("A missing saved citation fails its own write unit and retries without losing independent work", async (t) => {
  const h = setUp(t);
  h.seed();
  h.set(workspace, ...h.sources.get(workspace.source)!, original(rule, title));
  h.db.sql.exec(`CREATE TEMP TRIGGER lose_citation AFTER INSERT ON library_index
    WHEN EXISTS (SELECT 1 FROM library_claims c WHERE c.ref=NEW.ref AND c.scope=NEW.scope
      AND json_extract(c.data,'$.label.topic')='报销政策')
    BEGIN DELETE FROM library_index WHERE document=NEW.document AND anchor=NEW.anchor AND ref=NEW.ref; END`);
  const partial = await h.run();
  assert.equal(partial.status, "partial", partial.issues.join());
  assert.match(partial.issues.join(), /段落.*索引/);
  assert.deepEqual(
    h.docs.library().map((d) => d.topic),
    ["人才盘点"]
  );
  assert.equal(
    h.db.sql
      .prepare("SELECT count(*) AS n FROM library_claims WHERE json_extract(data,'$.label.topic')='报销政策'")
      .get()!.n,
    0
  );
  const [originalTask] = listTasks(h.journal, h.docs.list());
  assert.ok(originalTask);
  h.db.sql.exec("DROP TRIGGER lose_citation");
  const retry = await h.run();
  assert.equal(retry.status, "completed", retry.issues.join());
  assert.ok(!retry.calls.some((c) => c.stage === "S1"));
  const restored = h.docs.library().find((p) => p.topic === "报销政策")!;
  assert.equal(h.docs.inspect(restored.id, restored.paragraphs[0].refs[0]).content, rule);
  assert.deepEqual(
    listTasks(h.journal, h.docs.list()).map((t) => t.actionId),
    [originalTask.actionId]
  );
  assert.equal((await h.run()).calls.length, 0);
});
