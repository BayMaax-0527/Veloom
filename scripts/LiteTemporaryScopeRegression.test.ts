import assert from "node:assert/strict";
import { linkSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { iso } from "@veloom/context-loom/core/Contracts";
import { chat } from "@veloom/context-loom/lite/LoomConversation";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { publishObservation, runSchedule } from "@veloom/context-loom/lite/LoomSchedule";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import {
  type TemporarySetting,
  temporarySetting,
  withSupplement,
} from "@veloom/context-loom/lite/LoomTemporary";
import { type LiteIO, original } from "@veloom/context-loom/lite/LoomWork";
import Excel from "exceljs";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import { projectBinding } from "../apps/desktop/src/CoreSources.js";
import { clearLiteScope, syncLiteSources } from "../apps/desktop/src/LiteSourcesScope.js";
import {
  handleTemporaryScope,
  nextTemporaryWake,
  runTemporaryScopes,
} from "../apps/desktop/src/LiteTemporaryScope.js";
import { listMatterChatRows } from "../apps/desktop/src/DatabaseMessages.js";
import { DatabaseSync } from "node:sqlite";
import { purgeLegacyTemporaryBuffers } from "../apps/desktop/src/LiteTemporaryBuffer.js";
import { activeGrants, revokeGrant } from "../apps/desktop/src/LiteGrants.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";

const start = Date.parse("2026-12-18T17:59:00+08:00");
const target = "报价.csv";
const grant: TemporarySetting = {
  op: "temporary",
  action: "grant",
  kind: "file",
  target,
  project: "交付",
  purpose: "价格变化",
  deadline: "六点",
  until: iso(start + 60000),
  retain: true,
};
const instruction = "仅关注交付里的报价.csv，今天六点之前有价格变化才说";
const quiet = { progress: "已检查", report: null };
const memory = { kind: "event", topic: "报价", narrative: "最新报价42元", quote: "42元" };
type Chats = Parameters<typeof handleTemporaryScope>[6];
function seed(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const path = isolatedRoot(t),
    project = { id: "p", name: "交付", path };
  const file = join(path, target);
  writeFileSync(file, "报价42元");
  utimesSync(file, new Date(start), new Date(start));
  writeFileSync(join(path, "其他.csv"), "不能读取的相邻内容");
  const db = join(path, "db.sqlite");
  let store = new LoomLiteDb(db);
  t.after(() => store.close());
  const access = {
    enabled: true,
    options: { projects: [project] },
    auth: { bindings: [], selection: owner },
    excludedRoot: "",
  } as unknown as Access;
  const requests: string[] = [];
  const chats = {} as Chats;
  const apply = (a: TemporarySetting = grant, text = instruction) =>
    handleTemporaryScope(store, access, "work", text, a, false, chats);
  const run = async (response: unknown) => {
    const io: LiteIO = {
      now: Date.now(),
      owner: "",
      role: "",
      infer: async (r) => {
        requests.push(r.input);
        if (typeof response === "function") return response();
        return JSON.stringify(response);
      },
    };
    const out = await runTemporaryScopes(store, access, io, chats);
    await runSchedule(store, io, out.issues);
    return out;
  };
  const wake = () => nextTemporaryWake(store.db);
  const turns = () =>
    store.db
      .prepare("SELECT content_md FROM agent_turns")
      .all()
      .map((r) => r.content_md);
  return {
    get store() {
      return store;
    },
    access,
    apply,
    run,
    requests,
    file,
    project,
    wake,
    turns,
    chats,
    reopen() {
      store.close();
      store = new LoomLiteDb(db);
    },
  };
}

test("到期前采集，模型失败后重启。到期只处理已采集版本，保留有引用的记忆且不恢复访问权", async (t) => {
  const s = seed(t);
  assert.match(await s.apply(), /已登记临时关注/);
  syncLiteSources(s.store, s.access);
  assert.deepEqual(s.access.auth.bindings, []);
  assert.match((await s.run({})).issues.join(), /保留/);
  assert.equal(s.wake(), start + 60000);
  const scratch = new LoomLiteDb(":memory:");
  try {
    const backup = s.store.backup();
    assert.doesNotMatch(JSON.stringify(backup), /42元/);
    scratch.restore(backup);
    assert.equal(nextTemporaryWake(scratch.db), Infinity);
  } finally {
    scratch.close();
  }
  s.reopen();
  writeFileSync(s.file, "到期后999元");
  t.mock.timers.tick(5 * 60000);
  const result = await s.run({ ...quiet, report: "已核实到期前42元", memories: [memory] });
  assert.deepEqual(result.issues, []);
  assert.equal(s.requests.length, 2);
  const ctx = JSON.parse(s.requests[1]).context;
  assert.equal(ctx.instruction, instruction);
  assert.equal(ctx.final, true);
  assert.equal(ctx.expired, true);
  assert.equal(ctx.coverage.checks, 1);
  assert.equal(ctx.sample.text, "报价42元");
  assert.doesNotMatch(s.requests.join(), /相邻|999元/);
  assert.deepEqual(s.turns(), ["已核实到期前42元"]);
  const find = (projectId: string) =>
    searchLoom(s.store.db, "报价", { domain: "work", external: true, projectId });
  assert.ok(find("p").some((x) => x.kind === "fact"));
  assert.deepEqual(find("other"), []);
  assert.equal(s.wake(), Infinity);
  await s.run({});
  assert.equal(s.requests.length, 2);
  await s.apply({ op: "temporary", action: "clear", target }, "清除报价.csv");
  assert.deepEqual(find("p"), []);
  assert.deepEqual(s.turns(), []);
});

test("只临时使用不留记忆。到期后模型按实际覆盖决定静默或反馈", async (t) => {
  const s = seed(t);
  await s.apply({ ...grant, retain: false }, instruction + "，不留记忆");
  await s.run({ ...quiet, memories: [memory] });
  t.mock.timers.tick(60000);
  await s.run(quiet);
  assert.equal(s.requests.length, 2);
  const ctx = JSON.parse(s.requests[1]).context;
  assert.equal(ctx.previousProgress, quiet.progress);
  assert.equal(ctx.final, true);
  assert.equal(ctx.retain, false);
  assert.deepEqual(s.turns(), []);
  assert.deepEqual(s.store.db.prepare("SELECT * FROM narrative_facts").all(), []);
  assert.doesNotMatch(JSON.stringify(s.store.backup()), /42元/);
  assert.equal(s.wake(), Infinity);
});

test("歧义、未逐字指定目标、路径逃逸、硬链接均不放行，文件替换后仅交给模型核实缺口", async (t) => {
  const s = seed(t);
  assert.doesNotMatch(await s.apply({ ...grant, target: "其他.csv" }), /已登记/);
  assert.doesNotMatch(
    await s.apply({ ...grant, target: "../报价.csv" }, instruction + "../报价.csv"),
    /已登记/
  );
  s.access.options.projects.push({ ...s.project, id: "p2" });
  assert.doesNotMatch(await s.apply(), /已登记/);
  s.access.options.projects.pop();
  const linked = join(s.project.path, "硬链.csv");
  linkSync(join(s.project.path, "其他.csv"), linked);
  assert.doesNotMatch(await s.apply({ ...grant, target: "硬链.csv" }, instruction + "硬链.csv"), /已登记/);
  assert.equal(s.wake(), Infinity);
  await s.apply();
  renameSync(s.file, s.file + ".old");
  writeFileSync(s.file, "替换版本");
  await s.run(quiet);
  t.mock.timers.tick(60000);
  await s.run({ ...quiet, report: "文件被替换，未能核实价格" });
  const ctx = JSON.parse(s.requests.at(-1)!).context;
  assert.equal(ctx.coverage.gaps, 1);
  assert.equal(ctx.coverage.checks, 0);
  assert.doesNotMatch(s.requests.join(), /替换版本|相邻/);
  assert.deepEqual(s.turns(), ["文件被替换，未能核实价格"]);
});

test("撤权中断模型写回，项目清除覆盖未处理临时材料", async (t) => {
  const s = seed(t);
  await s.apply();
  await s.run(async () => {
    await s.apply({ op: "temporary", action: "revoke", target }, "停止关注报价.csv");
    return JSON.stringify({ ...quiet, report: "撤权后不应发出", memories: [memory] });
  });
  assert.equal(s.wake(), Infinity);
  assert.deepEqual(s.turns(), []);
  assert.deepEqual(s.store.db.prepare("SELECT * FROM narrative_facts").all(), []);
  await s.apply();
  await s.run({});
  clearLiteScope(s.store, await projectBinding(s.project));
  t.mock.timers.tick(60000);
  await s.run(quiet);
  assert.equal(s.requests.length, 2);
  assert.equal(s.wake(), Infinity);
  assert.doesNotMatch(JSON.stringify(s.store.db.prepare("SELECT * FROM sources_cursor").all()), /42元/);
});

test("本机单对话只允许授权期内本人输入，已到期不再调用读取器", async (t) => {
  const s = seed(t);
  const reads: string[] = [];
  s.access.options.chats = [{ id: "chat", name: "跟踪", projectId: "p" }];
  s.chats.getSession = (() => ({
    title: "跟踪",
    projectId: "p",
    loomReferenceEnabled: true,
    createdAt: iso(start - 60000),
  })) as unknown as Chats["getSession"];
  s.chats.matterChatRows = (id, from) => {
    reads.push(id, from);
    return [
      { id: "1", origin: null, at: iso(start), content: "本人报价" },
      { id: "2", origin: "fork", at: iso(start), content: "分支报价" },
    ];
  };
  await s.apply({ ...grant, kind: "chat", target: "跟踪" }, "关注交付里的跟踪，六点前价格变化");
  await s.run(quiet);
  t.mock.timers.tick(60000);
  await s.run(quiet);
  assert.deepEqual(reads, ["chat", iso(start)]);
  assert.match(s.requests.join(), /本人报价/);
  assert.doesNotMatch(s.requests.join(), /分支报价/);
});

for (const action of ["accept", "decline"] as const)
  test("补充申请只随有原件依据的汇报出现一次，不产生待办，批准前不访问文件 " + action, async (t) => {
    const s = seed(t),
      { store } = s;
    store.source({ source_id: "a", category: "mail", access_tier: "full", collection_state: "active" });
    const quote = "交付项目的报价.csv有具体变化";
    const originalId = store.ingest({
      source_id: "a",
      external_object: "notice",
      version_stamp: "v1",
      locator: "notice",
      origin_class: "direct",
      occurred_at: start,
      observed_at: start,
      raw_text: quote,
    });
    const ctx = { domain: "work" as const, os: [original(store.db, originalId, "work")!], now: start };
    const p = {
      project: "交付",
      target,
      purpose: "需要核实报价",
      until: grant.until,
      originalId: "O1",
      quote,
    };
    const refs = [{ originalId }];
    assert.equal(withSupplement(store, ctx, "告知", refs, { ...p, quote: "杜撰" }), "告知");
    const report = withSupplement(store, ctx, "告知", refs, p);
    const code = report.match(/允许 ([a-f0-9]{8})/)?.[1];
    assert.ok(code);
    assert.equal(withSupplement(store, ctx, "告知", refs, p), "告知");
    const io: LiteIO = { now: start, owner: "", role: "", infer: async () => "" };
    const reply = () =>
      s.apply({ op: "temporary", action, code }, (action === "accept" ? "允许 " : "拒绝 ") + code);
    assert.doesNotMatch(await reply(), /已登记/);
    publishObservation(store, io, "work", report, refs);
    await runSchedule(store, io, []);
    assert.equal(s.wake(), Infinity);
    assert.deepEqual(store.db.prepare("SELECT * FROM work_items").all(), []);
    assert.match(await reply(), action === "accept" ? /已登记/ : /已拒绝/);
    assert.doesNotMatch(await reply(), /已登记/);
    await s.run(quiet);
    assert.equal(s.requests.length, action === "accept" ? 1 : 0);
    assert.equal(s.wake(), Infinity);
    assert.equal(withSupplement(store, ctx, "告知", refs, p), "告知");
  });

test("本人原话经独立复核才落地临时授权，拒绝或混入其他操作不开放整项目", async (t) => {
  const s = seed(t);
  const replies = [
    { setting: grant },
    { approved: false },
    { setting: grant, alert: "混合意图" },
    { setting: grant },
    { approved: true },
  ];
  const calls: string[] = [];
  const ask = () =>
    chat(
      s.store,
      {
        now: start,
        owner: "本人",
        role: "采购",
        infer: async (r) => {
          calls.push(r.input);
          if (!r.system.includes("独立核对")) assert.match(r.system, /temporary/);
          return JSON.stringify(replies.shift());
        },
      },
      { op: "chat", text: instruction },
      false,
      (a) => s.apply(temporarySetting.parse(a))
    );
  await ask();
  assert.equal(s.wake(), Infinity);
  assert.deepEqual(JSON.parse(calls[1]).context, { text: instruction, proposed: grant });
  await ask();
  assert.equal(s.wake(), Infinity);
  await ask();
  assert.equal(calls.length, 5);
  assert.match(String(s.turns().at(-1)), /报价.csv/);
  assert.ok(s.wake() <= start);
  assert.equal(s.access.auth.bindings.length, 0);
  assert.deepEqual(s.store.db.prepare("SELECT * FROM work_items").all(), []);
});

test("项目未获授权时只解码指定的报价工作簿，同目录文件和授权菜单保持隔离", async (t) => {
  const s = seed(t);
  const path = "报价.xlsx";
  const book = new Excel.Workbook();
  book.addWorksheet("明细").addRow(["报价工作簿中的内容", "91元"]);
  await book.xlsx.writeFile(join(s.project.path, path));
  assert.match(await s.apply({ ...grant, target: path }, instruction.replace(target, path)), /已登记/);
  const result = await s.run(quiet);
  assert.deepEqual(result.issues, []);
  assert.equal(s.requests.length, 1);
  assert.match(s.requests[0], /91元/);
  assert.doesNotMatch(s.requests[0], /相邻|42元/);
  assert.deepEqual(s.access.auth.bindings, []);
  assert.deepEqual(s.access.auth.selection.projectIds, []);
});

test("授予临时权限后撤销原有项目授权，后续进度和汇报同时被阻止", async (t) => {
  const s = seed(t);
  const binding = await projectBinding(s.project);
  const selected = {
    ...s.access,
    auth: { ...s.access.auth, bindings: [binding], selection: { ...owner, projectIds: [s.project.id] } },
  };
  syncLiteSources(s.store, selected);
  assert.match(
    await handleTemporaryScope(s.store, selected, "work", instruction, grant, false, s.chats),
    /已登记/
  );
  await s.run({});
  assert.ok(Number.isFinite(s.wake()));
  syncLiteSources(s.store, s.access);
  assert.equal(s.wake(), Infinity);
  t.mock.timers.tick(60000);
  await s.run(quiet);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.turns(), []);
});

test("已收未判的临时样本绑定登记模型，主模型更换或缺少旧授权记录均不转交", async (t) => {
  const s = seed(t);
  s.access.auth.engine = "test-original";
  await s.apply();
  await s.run({});
  assert.equal(s.requests.length, 1);
  s.reopen();
  s.access.auth.engine = "test-replaced";
  t.mock.timers.tick(60000);
  const result = await s.run({ ...quiet, report: "收到缓存", memories: [memory] });
  assert.match(result.issues.join(), /整理模型/);
  assert.equal(s.requests.length, 1);
  assert.equal(s.wake(), Infinity);
  assert.deepEqual(s.turns(), []);
  assert.equal(
    s.store.db.prepare("SELECT 1 FROM sources_cursor WHERE plan_cache_json IS NOT NULL").get(),
    undefined
  );
});
test("旧临时授权没有接收模型信息时不能将缓存交给现用模型", async (t) => {
  const s = seed(t);
  await s.apply();
  await s.run({});
  s.store.db.exec(
    "UPDATE sources_cursor SET plan_cache_json=json_remove(plan_cache_json,'$.processor') WHERE category='temporary'"
  );
  t.mock.timers.tick(60000);
  const result = await s.run(quiet);
  assert.match(result.issues.join(), /无法核实/);
  assert.equal(s.requests.length, 1);
  assert.equal(s.wake(), Infinity);
});

test("不留记忆的正文和判断进度不落盘，同一进程可在截止后完成，重启标明缺口", async (t) => {
  for (const reopen of [false, true]) {
    const s = seed(t);
    await s.apply({ ...grant, retain: false }, instruction + "，不留记忆");
    await s.run({});
    const cache = () =>
      JSON.stringify(s.store.db.prepare("SELECT plan_cache_json FROM sources_cursor").all());
    assert.doesNotMatch(cache(), /报价42元/);
    if (reopen) s.reopen();
    t.mock.timers.tick(60000);
    await s.run(quiet);
    const ctx = JSON.parse(s.requests.at(-1)!).context;
    assert.equal(ctx.expired, true);
    assert.equal(ctx.sample?.text, reopen ? undefined : "报价42元");
    assert.equal(ctx.coverage.gaps, reopen ? 1 : 0);
    assert.equal(s.wake(), Infinity);
    t.mock.timers.reset();
  }
});
test("不留记忆的进度只在授权期间临时传递，模型持续失败后收尾有界", async (t) => {
  const s = seed(t);
  await s.apply({ ...grant, retain: false }, instruction + "，不留记忆");
  await s.run({ ...quiet, progress: "报价42元已核查" });
  const cache = () =>
    s.store.db.prepare("SELECT plan_cache_json FROM sources_cursor WHERE category='temporary'").get()
      ?.plan_cache_json;
  assert.doesNotMatch(String(cache()), /42元/);
  t.mock.timers.tick(60000);
  await s.run({});
  assert.equal(JSON.parse(s.requests.at(-1)!).context.previousProgress, "报价42元已核查");
  t.mock.timers.tick(300000);
  await s.run({});
  assert.ok(s.wake() > Date.now() + 300000);
  const n = s.requests.length;
  t.mock.timers.tick(86400000);
  const r = await s.run({});
  assert.equal(s.requests.length, n);
  assert.equal(cache(), null);
  assert.equal(s.wake(), Infinity);
  assert.ok(r.issues.length);
});
test("停止临时关注只定位当前授权，重名历史仍可单独清除", async (t) => {
  const s = seed(t);
  const first = await s.apply();
  const code = first.match(/临时关注 ([a-f0-9]{8})/)![1];
  await s.run({ ...quiet, memories: [memory] });
  t.mock.timers.tick(60000);
  await s.run(quiet);
  assert.match(await s.apply({ ...grant, until: iso(Date.now() + 60000) }), /已登记/);
  assert.match(
    await s.apply(
      { op: "temporary", action: "revoke", target, project: grant.project },
      "停止关注交付里的报价.csv"
    ),
    /已停止/
  );
  assert.equal(s.wake(), Infinity);
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 1);
  await s.apply({ op: "temporary", action: "clear", code }, "清除 " + code);
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
});
test("临时项目权限在登记和推理前后重新核实，撤回后不能再读取或写回", async (t) => {
  const s = seed(t);
  const missing = { ...s.access, options: { ...s.access.options, projects: [] } };
  const apply = (refresh: () => Promise<Access>) =>
    handleTemporaryScope(
      s.store,
      s.access,
      "work",
      instruction,
      grant,
      false,
      s.chats,
      undefined,
      undefined,
      refresh
    );
  assert.doesNotMatch(await apply(async () => missing), /已登记/);
  assert.match(await apply(async () => s.access), /已登记/);
  let calls = 0;
  let live = s.access;
  const run = () =>
    runTemporaryScopes(
      s.store,
      s.access,
      {
        now: Date.now(),
        owner: "",
        role: "",
        infer: async () => {
          calls++;
          live = missing;
          return JSON.stringify({ ...quiet, report: "已过时", memories: [memory] });
        },
      },
      s.chats,
      undefined,
      async () => live
    );
  await run();
  assert.equal(calls, 1);
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
  assert.equal(s.wake(), Infinity);
  assert.doesNotMatch(JSON.stringify(s.store.db.prepare("SELECT * FROM sources_cursor").all()), /报价42元/);
});

test("真实会话入口不会将画布自动附加内容带进临时关注", async (t) => {
  const s = seed(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(
    "create table sessions(id text,loom_reference_enabled int,archived int); create table messages(id text,origin_message_id text,created_at text,content text,session_id text,role text,blocks_json text,attachments_json text);insert into sessions values('chat',1,0)"
  );
  db.prepare("insert into messages values('1',null,?,?,'chat','user',null,null)").run(
    iso(start),
    "本人报价\n<veloom_canvas_context>自动附加的报价附件</veloom_canvas_context>"
  );
  s.access.options.chats = [{ id: "chat", name: "跟踪", projectId: "p" }];
  s.chats.getSession = (() => ({
    title: "跟踪",
    projectId: "p",
    loomReferenceEnabled: true,
    createdAt: iso(start - 60000),
  })) as unknown as Chats["getSession"];
  s.chats.matterChatRows = (...args) => listMatterChatRows(db, ...args);
  assert.match(
    await s.apply({ ...grant, kind: "chat", target: "跟踪" }, "关注交付里的跟踪，六点前价格变化"),
    /已登记/
  );
  await s.run(quiet);
  assert.equal(JSON.parse(s.requests[0]).context.sample.text, "本人报价");
  assert.doesNotMatch(s.requests.join(""), /自动附加的报价附件/);
});

test("清理旧版不留存缓存。视野只返回授权摘要，错域和小窗均不得撤销", async (t) => {
  const s = seed(t);
  await s.apply({ ...grant, retain: false }, instruction + "，不留记忆");
  const db = s.store.db;
  db.exec(
    `UPDATE sources_cursor SET plan_cache_json=json_set(plan_cache_json,'$.pending',json('[{"text":"旧明文"}]'),'$.progress','旧进度') WHERE category='temporary'`
  );
  purgeLegacyTemporaryBuffers(s.store);
  const cached = db.prepare("select plan_cache_json from sources_cursor where category='temporary'").get()!;
  assert.doesNotMatch(String(cached.plan_cache_json), /旧明文|旧进度/);
  assert.equal(JSON.parse(String(cached.plan_cache_json)).volatile, true);
  const rows = () => activeGrants(s.store, s.access.auth);
  assert.equal(rows().length, 1);
  assert.doesNotMatch(JSON.stringify(rows()), /报价42元|旧明文|旧进度|不留记忆/);
  const { kind, id, domain } = rows()[0];
  const request = { op: "revokeGrant" as const, kind, id, domain };
  assert.throws(() => revokeGrant(s.store, undefined, request, true));
  assert.throws(() => revokeGrant(s.store, undefined, { ...request, domain: "personal" }, false));
  assert.equal(rows().length, 1);
  revokeGrant(s.store, undefined, request, false);
  assert.equal(rows().length, 0);
  assert.equal(s.wake(), Infinity);
});

test("短暂无法获取当前权限时保留授权和重试点，恢复前不读取或调用模型", async (t) => {
  const s = seed(t);
  await s.apply({ ...grant, until: iso(start + 600000) });
  await runTemporaryScopes(
    s.store,
    s.access,
    { now: Date.now(), owner: "", role: "", infer: async () => assert.fail("不应调用") },
    s.chats,
    undefined,
    async () => {
      throw Error("offline");
    }
  );
  assert.equal(s.wake(), start + 300000);
  assert.doesNotMatch(JSON.stringify(s.store.db.prepare("select * from sources_cursor").all()), /报价42元/);
  t.mock.timers.tick(300000);
  await s.run(quiet);
  assert.match(s.requests.join(), /报价42元/);
});
