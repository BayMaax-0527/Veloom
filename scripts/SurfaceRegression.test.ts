import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";
import { loadSkillContext, readSkillInstructions } from "../apps/desktop/src/SkillContext.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { surfaceRequest, type SurfaceRequest } from "../packages/shared/src/surface/SurfaceStorage.js";
import {
  parseSurfaceSpec,
  resolveWidget,
  applySurfaceState,
  buildSurfaceStateDiff,
} from "../packages/shared/src/surface/SurfaceProtocol.js";
import { resolveSurfaceProps } from "../packages/shared/src/surface/SurfaceExpressions.js";

const examples = Array.from(
  (await readFile(resolve("plugins/intelligent-ui/skills/veloom-intelligent-ui/SKILL.md"), "utf8")).matchAll(
    /```veloom-ui\r?\n([\s\S]+?)\r?\n```/g
  ),
  (match) => match[1]!
);
const reference = { slot: 1, digest: "a".repeat(64) };
const save = { revision: 0, changes: { years: 15 } };
test("Surface bundled instructions are loadable by shared API and native paths and disabled with the plugin", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "VeloomSurface"));
  t.after(() => moveToSystemTrash(root));
  const store = new ConfigStore(root, resolve("plugins"));
  const plugins = (await store.listPlugins()).filter((p) => p.id === "veloom.tool.surface");
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0]?.enabled, true);
  const skills = plugins[0]?.skills ?? [];
  const scope = { listPlugins: async () => plugins, listSkills: async () => skills };
  for (const native of [false, true]) {
    const context = await loadSkillContext(scope, root, "报价对比", { allowCommands: false, native });
    assert.match(context.prompt ?? "", /veloom-intelligent-ui/);
    assert.ok((await readSkillInstructions(context.skills, "veloom-intelligent-ui")).includes(examples[0]!));
    assert.equal(context.prompt?.includes(examples[0]!), false);
  }
  plugins[0]!.enabled = false;
  assert.equal((await loadSkillContext(scope, root, "普通回答", { allowCommands: true })).skills.length, 0);
});
test("Surface examples compile and recompute interest using percent units without changing the original", () => {
  assert.equal(examples.length, 3);
  for (const code of examples) {
    const plan = parseSurfaceSpec(code);
    for (const node of Object.values(plan.source.elements))
      assert.ok(resolveWidget(node, plan.source.state), node.type);
  }
  const p = parseSurfaceSpec(examples[0]!);
  const adjusted = applySurfaceState(p, p.source.state, {
    principal: 200,
    years: 15,
    rate: 99,
    unknown: true,
  });
  assert.deepEqual(adjusted, { principal: 200, years: 15, rate: 3.5 });
  assert.equal(p.source.state.principal, 100);
  const result = resolveWidget(p.source.elements.totals!, adjusted);
  assert.ok(result?.type === "MetricRow");
  assert.equal(result.props.items[0]?.value, "335.07");
  const series = resolveWidget(p.source.elements.trend!, adjusted);
  assert.ok(series?.type === "VeloomChart" && "seriesExpr" in series.props);
  assert.equal(series.props.seriesExpr.length, 16);
  assert.equal(Number(series.props.seriesExpr.at(-1)?.amount).toFixed(2), "335.07");
  assert.deepEqual(buildSurfaceStateDiff(p, adjusted), { fields: { principal: 200, years: 15 }, omitted: 0 });
});
test("Surface admission rejects cyclic graphs, bound identities, dangerous paths and oversized snapshots", () => {
  for (const node of [
    { type: "Stack", children: ["a"] },
    { type: "Grid", children: ["b"] },
    { type: "LoomiTodo", props: { mode: "bound" } },
    { type: "Text", props: { verified: true } },
    { type: "Button", on: { click: "runLoomiOp" } },
  ]) {
    assert.throws(() => parseSurfaceSpec(JSON.stringify({ root: "a", elements: { a: node } })));
  }
  for (const expr of [
    { $range: [0, 1e9] },
    { $map: [{ $range: [0, 256] }, { $range: [0, 256] }] },
    { $map: [{ $range: [0, 256] }, { $math: ["compoundSeries", 1, 1, 100] }] },
    { $math: ["divide", 2, 0] },
    { $state: "/constructor" },
    { $computed: "unknown" },
  ])
    assert.throws(() => resolveSurfaceProps({ content: expr }, {}));
  assert.throws(() =>
    parseSurfaceSpec('{"root":"a","elements":{"a":{"type":"Card","props":{"__proto__":{}}}}}')
  );
  assert.equal(
    surfaceRequest.safeParse({
      ...reference,
      owner: { kind: "loomi", domain: "work", turnId: "a" },
      save: {
        revision: 1,
        changes: Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["k" + i, "x".repeat(999)])),
      },
    }).success,
    false
  );
});
test("SQLite reopens state per reply and block, does not copy edits or allow stale revisions, and cascades on removal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "VeloomSurface"));
  const file = join(root, "state.sqlite");
  let db = new VeloomDatabase(file);
  t.after(async () => {
    db.close();
    await moveToSystemTrash(root);
  });
  const project = db.upsertProject("Surface", root);
  const session = db.createSession(project.id, "api:test");
  const message = db.addMessage({ role: "assistant", sessionId: session.id, content: examples[0]! });
  const owner = {
    kind: "chat" as const,
    sessionId: session.id,
    messageId: message.id,
    blockId: message.id + "-text",
  };
  const request = { ...reference, owner };
  assert.equal(db.surface({ ...request, save }).revision, 1);
  assert.throws(() => db.surface({ ...request, save }));
  db.close();
  db = new VeloomDatabase(file);
  assert.deepEqual(db.surface(request).changes, save.changes);
  assert.deepEqual(db.surface({ ...request, slot: 2 }).changes, {});
  assert.deepEqual(db.surface({ ...request, digest: "b".repeat(64) }).changes, {});
  const fork = db.forkSessionFromMessage(session.id, message.id);
  assert.throws(() => db.surface({ ...request, owner: { ...owner, sessionId: fork.id } }));
  assert.deepEqual(
    db.surface({
      ...request,
      owner: { ...owner, sessionId: fork.id, messageId: db.listMessages(fork.id)[0]!.id },
    }).changes,
    {}
  );
  db.deleteSession(session.id);
  assert.throws(() => db.surface(request));
  assert.equal(db["db"].prepare("SELECT count(*) n FROM surface_states").get()?.n, 0);
});
test("Loomi snapshots respect turn role, domain and live source grants; never grant approval or enter a backup", () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const db = store.db;
    db.exec(
      "INSERT INTO sources_cursor(source_id,category,domain,access_tier,collection_state) VALUES('s','chat','personal','full','active')"
    );
    db.prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,created_at) VALUES('reply','personal','assistant_reply',?,?,1)"
    ).run(examples[0]!, JSON.stringify([{ sourceId: "s" }]));
    const request: SurfaceRequest = {
      ...reference,
      owner: { kind: "loomi", domain: "personal", turnId: "reply" },
    };
    assert.equal(surfaceRecord(db, { ...request, save }, "loomi").canShare, true);
    assert.throws(() =>
      surfaceRecord(
        db,
        { ...request, owner: { ...request.owner, kind: "loomi", domain: "work", turnId: "reply" } },
        "loomi"
      )
    );
    db.exec("UPDATE sources_cursor SET access_tier='local_only'");
    assert.equal(surfaceRecord(db, request, "loomi").canShare, false);
    assert.deepEqual(surfaceRecord(db, request, "loomi").changes, save.changes);
    assert.ok(!Object.hasOwn(store.backup().data, "surface_states"));
    db.exec("UPDATE sources_cursor SET collection_state='removed'");
    assert.throws(() => surfaceRecord(db, request, "loomi"));
  } finally {
    store.close();
  }
});
