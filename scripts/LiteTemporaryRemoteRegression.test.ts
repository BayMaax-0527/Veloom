import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { iso } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { TemporarySetting } from "@veloom/context-loom/lite/LoomTemporary";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import { inspectConnectorReads, listConnectorReads } from "../apps/desktop/src/CoreConnectors.js";
import {
  handleTemporaryScope,
  nextTemporaryWake,
  runTemporaryScopes,
} from "../apps/desktop/src/LiteTemporaryScope.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";

function host(t: TestContext, rt: MainRuntime, access: Access) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const requests: string[] = [];
  const apply = (kind: TemporarySetting["kind"], account: string, target: string, tool?: string) => {
    const text = "关注 " + account + " " + (tool ?? "") + " " + target + " 的新进展，到今天六点";
    return handleTemporaryScope(
      store,
      access,
      "work",
      text,
      {
        op: "temporary",
        action: "grant",
        kind,
        account,
        tool,
        target,
        purpose: "新进展",
        deadline: "六点",
        until: iso(Date.now() + 60000),
        retain: false,
      },
      false,
      rt.db,
      undefined,
      rt
    );
  };
  const run = () =>
    runTemporaryScopes(
      store,
      access,
      {
        owner: "",
        role: "",
        now: Date.now(),
        infer: async (req) => {
          requests.push(req.input);
          return JSON.stringify({ progress: "已核查", report: null });
        },
      },
      rt.db,
      rt
    );
  return { store, apply, run, requests, wake: () => nextTemporaryWake(store.db) };
}

for (const kind of ["sender", "thread"] as const)
  test("临时收件授权逐一核对候选地址和线程，仅指定对象可 PEEK 正文，未选择整箱 " + kind, async (t) => {
    const at = Date.parse("2026-12-18T17:59:00+08:00");
    t.mock.timers.enable({ apis: ["Date"], now: at });
    const server = await mailboxServer();
    t.after(() => server.close());
    const account = server.account;
    const sender = "lead@example.test";
    const target = kind === "sender" ? sender : "<track@example.test>";
    const rt = {
      db: {},
      configStore: {
        listMailAccounts: async () => [account],
        listMailAccountsWithSecrets: async () => [account],
        loomSwitches: async () => ({ enabled: true, mailEnabled: true }),
      },
    } as unknown as MainRuntime;
    const access = {
      enabled: true,
      options: { mail: [account] },
      auth: { bindings: [], selection: owner },
    } as unknown as Access;
    const s = host(t, rt, access);
    assert.doesNotMatch(await s.apply(kind, account.email, "*"), /已登记/);
    assert.match(await s.apply(kind, account.email, target), /已登记/);
    assert.equal(server.commands.length, 0);
    const when = iso(at + 1000);
    server.inbox.push(
      { id: "ok", title: "报价通知", body: "属于目标", sender, reply: "track", when },
      {
        id: "wrong",
        title: "其他",
        body: "错误场景",
        sender: '"lead@example.test" <other@example.test>',
        reply: "other",
        when,
      },
      {
        id: "partial",
        title: "其他线程",
        body: "不能看",
        sender: "notlead@example.test",
        reply: "track",
        when,
        mimeHeaders: ["References: <other@example.test> <track@example.test>"],
      },
      { id: "old", title: "之前", body: "过去数据", sender, reply: "track", when: iso(at - 60000) }
    );
    t.mock.timers.tick(3000);
    const result = await s.run();
    assert.deepEqual(result.issues, [], server.commands.join("\n"));
    assert.equal(s.requests.length, 1);
    assert.match(s.requests[0], /属于目标/);
    assert.doesNotMatch(s.requests[0], /错误场景|不能看|过去数据|placeholder/);
    assert.ok(server.commands.some((c) => c.startsWith("UID SEARCH SINCE ") && c.includes(target)));
    assert.deepEqual(
      server.commands.filter((c) => c.includes("BODY.PEEK[]")),
      ["UID FETCH 1 (UID BODY.PEEK[])"]
    );
    assert.ok(!server.commands.some((c) => /SELECT|STORE|LIST/.test(c)));
    assert.ok(
      !server.commands
        .filter((c) => c.includes("RFC822.SIZE"))
        .some((c) => /[23]/.test(c.slice(0, c.indexOf(" (UID"))))
    );
    const remote = JSON.parse(
      String(
        s.store.db.prepare("SELECT plan_cache_json FROM sources_cursor WHERE category='temporary'").get()
          ?.plan_cache_json
      )
    ).remote;
    assert.equal(remote.cursor.uid, 4);
    assert.equal(remote.known, undefined);
    const count = server.commands.length;
    t.mock.timers.tick(60000);
    await s.run();
    assert.equal(server.commands.length, count);
    assert.equal(s.wake(), Infinity);
    assert.deepEqual(access.auth.bindings, []);
  });

test("已授权插件只用声明过的详情接口，列表型来源拒绝，始终不搜索或枚举其他对象", async (t) => {
  const dataDir = isolatedRoot(t);
  const root = join(dataDir, "plugin-cli-runtime", "node_modules", ".bin");
  await mkdir(root, { recursive: true });
  const executable = join(root, "dws");
  await copyFile(resolve("scripts/fixtures/ConnectorReadCli.cjs"), executable);
  await chmod(executable, 0o700);
  await writeFile(join(root, "case.json"), JSON.stringify({ minutes: 2 }));
  const raw = JSON.parse(await readFile(resolve("plugins/templates/dingtalk/plugin.json"), "utf8"));
  const plugin = {
    ...raw,
    enabled: true,
    bundled: false,
    path: join(dataDir, "plugin.json"),
    settings: { ...raw.settings, defaultGroupId: "team-a" },
  };
  const rt = {
    dataDir,
    bundledPluginsDir: resolve("plugins"),
    db: {},
    configStore: { listPlugins: async () => [plugin], listMcpServers: async () => [] },
  } as unknown as MainRuntime;
  const { options } = await listConnectorReads(rt);
  const available = await inspectConnectorReads(rt, options[0].instance, new AbortController().signal);
  const account = "org:alice";
  const grants = available.flatMap((o) =>
    o.grant && o.grant.account === account && ["minutes_mine", "group_messages"].includes(o.grant.tool)
      ? [o.grant]
      : []
  );
  assert.equal(grants.length, 2);
  const { bindings } = await listConnectorReads(rt, grants);
  const access = {
    enabled: true,
    options: {},
    auth: { bindings, selection: { ...owner, connectors: grants } },
  } as unknown as Access;
  const s = host(t, rt, access);
  assert.doesNotMatch(await s.apply("plugin", account, "team-a", "group_messages"), /已登记/);
  assert.doesNotMatch(await s.apply("plugin", account, "--help", "minutes_mine"), /已登记/);
  assert.match(await s.apply("plugin", account, "task-1", "minutes_mine"), /已登记/);
  const result = await s.run();
  assert.deepEqual(result.issues, []);
  assert.equal(s.requests.length, 1);
  assert.match(s.requests[0], /详情 task-1/);
  assert.doesNotMatch(s.requests[0], /task-0/);
  const calls = (await readFile(join(root, "trace.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).args as string[])
    .filter((args) => args[0] === "minutes" || args[0] === "chat");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 5), ["minutes", "get", "summary", "--id", "task-1"]);
});

test("同一发件人有不同收件账户时，停止只作用于指定账户", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const a = server.account,
    b = { ...a, id: "b", email: "b@example.test", username: "b@example.test" };
  const rt = { db: {}, configStore: { listMailAccounts: async () => [a, b] } } as unknown as MainRuntime;
  const access = {
    enabled: true,
    options: { mail: [a, b] },
    auth: { bindings: [], selection: owner },
  } as unknown as Access;
  const s = host(t, rt, access);
  const target = "lead@example.test";
  for (const { email } of [a, b]) assert.match(await s.apply("sender", email, target), /已登记/);
  const stop = (account?: string) =>
    handleTemporaryScope(
      s.store,
      access,
      "work",
      "停止关注 " + (account ?? "") + " " + target,
      { op: "temporary", action: "revoke", target, account, kind: "sender" },
      false,
      rt.db,
      undefined,
      rt
    );
  assert.match(await stop(), /唯一/);
  assert.match(await stop(b.email), /已停止/);
  const active = s.store.db
    .prepare(
      "SELECT json_extract(plan_cache_json,'$.remote.account') account FROM sources_cursor WHERE plan_cache_json IS NOT NULL"
    )
    .all();
  assert.deepEqual(
    active.map((r) => r.account),
    [a.email]
  );
  assert.equal(server.commands.length, 0);
});
