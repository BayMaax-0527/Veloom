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
  parseSurfaceReply,
  surfaceOutline,
  createWidgetResolver,
  resolveWidget,
  applySurfaceState,
  buildSurfaceStateDiff,
  formatSurfaceUnit,
  surfaceSnapshot,
} from "../packages/shared/src/surface/SurfaceProtocol.js";
import {
  surfacePrefix,
  surfaceProgress,
  hasInlineSurface,
} from "../packages/shared/src/surface/SurfaceStream.js";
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
  t.after(() => moveToSystemTrash(root).catch(() => {}));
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
  assert.equal(result.props.items[1]?.value, "135.07");
  const round = (...args: unknown[]) => resolveSurfaceProps({ value: { $math: ["round", ...args] } }, {});
  assert.deepEqual(round(1.005, 2), { value: 1.01 });
  assert.deepEqual(round(-2.5), { value: -2 });
  assert.deepEqual(round({ $math: ["compoundGain", 250, 3.5, 15] }, 2), { value: 168.84 });
  for (const digits of [-1, 1.25, 9, "2"]) assert.throws(() => round(1, digits));
  assert.throws(() => round(1, 2, 3));
  assert.throws(() => resolveSurfaceProps({ value: { $math: ["compoundGain", 1, 5, 2.5] } }, {}));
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
    assert.equal(store.backup({ includePanels: true }).data.surface_states?.length, 1);
    db.exec("UPDATE sources_cursor SET access_tier='local_only'");
    assert.equal(surfaceRecord(db, request, "loomi").canShare, false);
    assert.deepEqual(surfaceRecord(db, request, "loomi").changes, save.changes);
    assert.ok(!Object.hasOwn(store.backup().data, "surface_states"));
    assert.ok(!Object.hasOwn(store.backup({ includePanels: true }).data, "surface_states"));
    db.exec("UPDATE sources_cursor SET collection_state='removed'");
    assert.throws(() => surfaceRecord(db, request, "loomi"));
  } finally {
    store.close();
  }
});
test("Loomi keeps long inline panels in the answer and never mistakes a quoted or incomplete example for one", () => {
  const answer = "简要说明\n\n" + "\x60\x60\x60veloom-ui\n" + examples[0] + "\n\x60\x60\x60";
  assert.ok(answer.length > 900);
  assert.ok(hasInlineSurface(answer));
  assert.ok(hasInlineSurface(answer.replaceAll("\x60", "~")));
  assert.ok(!hasInlineSurface("普通长答复".repeat(500)));
  assert.ok(!hasInlineSurface(answer.slice(0, -1)));
  assert.ok(!hasInlineSurface("\x60\x60\x60\x60md\n" + answer + "\n\x60\x60\x60\x60"));
  assert.ok(
    !hasInlineSurface(
      answer
        .split("\n")
        .map((s) => "> " + s)
        .join("\n")
    )
  );
  const progress = surfaceProgress();
  assert.equal(progress("前言\n\x60\x60\x60vel"), undefined);
  assert.equal(progress('oom-ui\n{"title":"PRIVATE'), "正在生成交互面板");
  assert.match(progress("x".repeat(300)) ?? "", /已接收 256/);
  assert.equal(progress("\n\x60\x60\x60"), "正在核对交互面板");
});
test("preview uses complete members only and ignores braces in strings; recovery never bypasses validation", () => {
  const code = examples[0]!.replace("复利收益测算", '测试 }}} \\"');
  const chunk = code.slice(0, code.indexOf('"totals":{"type"') + 11);
  const preview = surfaceOutline(surfacePrefix(chunk)!);
  assert.equal(preview?.count, 5);
  assert.equal(preview?.labels.length, 3);
  assert.throws(() => parseSurfaceReply(chunk));
  const missing = code.slice(0, -1).trimEnd();
  assert.throws(() => parseSurfaceSpec(missing));
  assert.ok(parseSurfaceReply(missing).completed);
  assert.equal(parseSurfaceReply(code).completed, false);
  assert.ok(parseSurfaceReply(code + "\n}").completed);
  assert.throws(() => parseSurfaceReply(code + "}}"));
  assert.throws(() => parseSurfaceReply(code.replace('"$format":[', '"$format":[' + "}")));
  assert.throws(() => parseSurfaceReply(missing.slice(0, -1)));
  assert.throws(() => parseSurfaceReply(missing.replace("Slider", "Unsupported")));
  assert.throws(() => parseSurfaceReply(missing.replace('"version":1', '"verified":true')));
  assert.throws(() => parseSurfaceReply("root: panel\nelements: {}"));
  assert.throws(() => parseSurfaceReply(code + "\n" + code));
});
test("unrelated edits reuse validated series and conditional fields are reevaluated on changes", () => {
  const plan = parseSurfaceSpec(examples[0]!);
  const resolve = createWidgetResolver(plan.source.elements.trend!);
  const before = plan.source.state;
  const result = resolve(before, before);
  const unrelated = { ...before, other: "changed" };
  assert.equal(resolve(unrelated, unrelated), result);
  const adjusted = { ...before, years: 15 };
  assert.notEqual(resolve(adjusted, adjusted), result);
  const conditional = createWidgetResolver({
    type: "Text",
    props: { content: { $if: [{ $state: "/flag" }, { $state: "/a" }, { $state: "/b" }] } },
  });
  const state = { flag: false, a: "old", b: "other" };
  assert.deepEqual(conditional(state, state)?.props, { content: "other" });
  assert.deepEqual(conditional({ ...state, flag: true, a: "new" }, state)?.props, { content: "new" });
});
test("Button setState standalone action bindings allow only declared values, persist in snapshots, and formatSurfaceUnit spaces non-symbols", () => {
  const plan = parseSurfaceSpec(
    JSON.stringify({
      root: "stack",
      state: { preset: "base" },
      elements: {
        stack: { type: "Stack", children: ["btnPro", "btnMissing"] },
        btnPro: {
          type: "Button",
          props: { label: "激进方案", onClick: { type: "setState", bind: "/preset", value: "pro" } },
        },
        btnMissing: {
          type: "Button",
          props: { label: "无效字段", onClick: { type: "setState", bind: "/unknownField", value: 1 } },
        },
      },
    })
  );
  assert.equal(resolveWidget(plan.source.elements.btnMissing!, plan.source.state), null);
  const next = applySurfaceState(plan, plan.source.state, { preset: "pro" });
  assert.deepEqual(next, { preset: "pro" });
  assert.deepEqual(surfaceSnapshot(plan, next), { preset: "pro" });
  // Undeclared arbitrary value must be rejected
  assert.deepEqual(applySurfaceState(plan, plan.source.state, { preset: "injected" }), { preset: "base" });
  assert.equal(formatSurfaceUnit(200, " 万"), "200 万");
  assert.equal(formatSurfaceUnit(3.5, "%"), "3.5%");
  assert.equal(formatSurfaceUnit(15, "年"), "15 年");
});

test("Surface expressions support comparisons, boolean logic, n-ary math, and LLM tone/field aliases safely", () => {
  const plan = parseSurfaceSpec(
    JSON.stringify({
      version: 1,
      root: "panel",
      state: { pct: 20 },
      elements: {
        panel: { type: "Card", props: { title: "预算试算" }, children: ["metrics", "note"] },
        metrics: {
          type: "MetricRow",
          props: {
            items: [
              {
                label: "机动项",
                value: { $format: ["number", { $math: ["multiply", 260, { $state: "/pct" }, 0.01] }] },
                unit: "万元",
                sublabel: "按总预算计提",
                tone: "info",
              },
              {
                label: "剩余可用",
                value: {
                  $format: [
                    "number",
                    { $math: ["subtract", 46, { $math: ["multiply", 260, { $state: "/pct" }, 0.01] }] },
                  ],
                },
                unit: "万元",
                tone: {
                  $if: [
                    {
                      $lt: [
                        { $math: ["subtract", 46, { $math: ["multiply", 260, { $state: "/pct" }, 0.01] }] },
                        0,
                      ],
                    },
                    "error",
                    "ok",
                  ],
                },
              },
            ],
          },
        },
        note: {
          type: "Callout",
          props: {
            title: "边界提醒",
            content: {
              $if: [
                { $and: [{ $gte: [{ $state: "/pct" }, 18] }, { $not: [{ $eq: [{ $state: "/pct" }, 10] }] }] },
                "超支预警",
                "预算安全",
              ],
            },
            tone: "warning",
          },
        },
      },
    })
  );
  const metrics20 = resolveWidget(plan.source.elements.metrics!, { pct: 20 });
  assert.ok(metrics20?.type === "MetricRow");
  assert.equal(metrics20.props.items[0]?.value, "52 万元");
  assert.equal(metrics20.props.items[0]?.delta, "按总预算计提");
  assert.equal(metrics20.props.items[0]?.tone, "accent");
  assert.equal(metrics20.props.items[1]?.value, "-6 万元");
  assert.equal(metrics20.props.items[1]?.tone, "danger");

  const metrics15 = resolveWidget(plan.source.elements.metrics!, { pct: 15 });
  assert.ok(metrics15?.type === "MetricRow");
  assert.equal(metrics15.props.items[1]?.value, "7 万元");
  assert.equal(metrics15.props.items[1]?.tone, "success");

  const note20 = resolveWidget(plan.source.elements.note!, { pct: 20 });
  assert.ok(note20?.type === "Callout");
  assert.equal(note20.props.body, "超支预警");
  assert.equal(note20.props.tone, "warn");

  const note15 = resolveWidget(plan.source.elements.note!, { pct: 15 });
  assert.ok(note15?.type === "Callout");
  assert.equal(note15.props.body, "预算安全");
});
