import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ApiProviderProfile, UsageBudgetConfig } from "../packages/shared/src/CoreTypes.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { emptySelection, hash, type ModelResponse } from "../packages/context-loom/src/core/Contracts.js";
import { BudgetNotice, budgetSubtotal } from "../packages/ui/src/components/BudgetNotice.js";

// No desktop app or external service. Use the production host, parser, in-memory SQLite ledger and guard.
async function desktop() {
  const stub =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hooks = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
    },
  });
  try {
    const { net } = (await import(stub)) as { net: { fetch: typeof fetch } };
    const { ReadSession, findAccess, budget } = await import("../apps/desktop/src/CoreAccess.js");
    const { computeBudgetStatus } = await import("../apps/desktop/src/SettingsSystemIpc.js");
    const { CoreContinuity } = await import("../apps/desktop/src/CoreContinuity.js");
    return { net, ReadSession, findAccess, budget, computeBudgetStatus, CoreContinuity };
  } finally {
    hooks.deregister();
  }
}
const { net, ReadSession, findAccess, budget, computeBudgetStatus, CoreContinuity } = await desktop();

async function setup(t: TestContext) {
  const profile: ApiProviderProfile = {
    id: "budget",
    name: "测试",
    enabled: true,
    protocol: "openai-compatible",
    apiKey: "",
    baseUrl: "https://example.invalid/v1",
    defaultModel: "chosen",
    models: ["chosen"],
  };
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const guard: UsageBudgetConfig = { dailyLimitUsd: 1, monthlyLimitUsd: null, pauseBackgroundOnLimit: true };
  const rt = {
    cachedPreferences: { defaultProviderId: "api:budget", defaultModelId: "chosen", budget: guard },
    db,
    configStore: {
      listApiProfiles: async () => [profile],
      listMailAccounts: async () => [],
      loomSwitches: async () => ({ enabled: true, mailEnabled: false, excludedRoot: "" }),
    },
  } as unknown as MainRuntime;
  const selected = await findAccess(rt, emptySelection, 0, true);
  const request = {
    stage: "S2",
    system: "summary",
    input: "fixture",
    hash: hash("S2", "summary", "fixture"),
  } as const;
  let sent = 0;
  const call = async (usage: unknown, trigger = "event", model = "chosen") => {
    net.fetch = async (url, init) => {
      sent++;
      assert.equal(url, profile.baseUrl + "/chat/completions");
      assert.equal(JSON.parse(String(init?.body)).model, "chosen");
      if (usage instanceof Error) throw usage;
      if (usage instanceof Response) return usage;
      return Response.json({
        model,
        usage,
        choices: [
          {
            finish_reason: "stop",
            message: { content: '{"usage":{"cost_usd":0}}' },
          },
        ],
      });
    };
    const session = new ReadSession(rt, selected, undefined, undefined, trigger);
    try {
      return (await session.handle(
        { token: session.token, type: "request", id: 1, query: { kind: "infer", request } },
        new AbortController().signal
      )) as ModelResponse;
    } finally {
      session.close();
    }
  };
  const status = () => computeBudgetStatus(rt);
  const notice = () => renderToStaticMarkup(createElement(BudgetNotice, { status: status() }));
  return { rt, db, guard, status, notice, call, sent: () => sent, selected };
}

test("Loom budget charges the selected route even when a returned model is rejected, then stops at the USD limit", async (t) => {
  const h = await setup(t);
  h.guard.dailyLimitUsd = 0.8;
  const result = await h.call({ cost_usd: 0.1, prompt_tokens: 4, completion_tokens: 2 });
  assert.equal(result.tokens, 6);
  assert.equal("cost" in result, false);
  const rejected = await h.call({ cost: { amount: 0.7, currency: "usd" } }, "manual", "other");
  assert.ok(rejected.rejected);
  const ledger = h.db.getUsageStats("today");
  assert.equal(ledger.totals.usdUnverifiedTurns, 0);
  assert.equal(ledger.totals.totalTokens, 6);
  assert.equal(ledger.totals.reportedTokenTurns, 1);
  assert.deepEqual(ledger.recentEvents.map((e) => [e.source, e.costAmount, e.costCurrency]).sort(), [
    ["loom_auto", 0.1, "USD"],
    ["loom_manual", 0.7, "USD"],
  ]);
  assert.equal(h.status().dailyExceeded, true);
  assert.match(h.notice(), /达上限.*暂停 Loomi 模型调用/);
  for (const trigger of ["periodic", "manual", "retry"])
    await assert.rejects(h.call({}, trigger), /预算上限/);
  assert.equal(h.sent(), 2);
  assert.equal(h.db.getUsageStats("today").totals.turns, 2);
});

test("Loom distinguishes explicit zero, unpriced, foreign, malformed and conflicting charges independently of tokens", async (t) => {
  const h = await setup(t);
  h.guard.pauseBackgroundOnLimit = false;
  for (const usage of [
    null,
    { total_tokens: 10 },
    { cost: 1 },
    { cost: "0", currency: "USD" },
    { cost_usd: -1 },
    { cost_usd: 1, cost: 2, currency: "USD" },
    { cost_usd: 1, cost_currency: "EUR" },
    { cost: { amount: 0, currency: "" } },
    { cost_usd: 0.5, cost: { amount: 0.5, currency: "EUR" } },
  ])
    await h.call(usage);
  assert.equal(h.status().todayUsd, null);
  assert.equal(h.status().todayUnverified, 9);
  assert.doesNotMatch(budgetSubtotal(h.status(), "daily"), /\$0/);
  assert.doesNotMatch(budgetSubtotal(null, "monthly"), /\$0/);
  await h.call({ cost_amount: 6.5, cost_currency: "CNY" });
  assert.equal(h.status().todayUsd, null);
  await h.call({ cost: 0, currency: "USD" });
  assert.equal(h.status().todayUsd, 0);
  assert.equal(h.status().todayUnverified, 10);
  assert.match(budgetSubtotal(h.status(), "daily"), /10 次未计入/);
  assert.deepEqual({ ...h.db.getUsageStats("today").totals.costsByCurrency }, { USD: 0, CNY: 6.5 });
  assert.equal(h.status().loomBudgetGap, undefined);
  assert.equal(h.notice(), "");
});

test("unknown Loom USD pauses only new automatic requests with an enabled positive cap", async (t) => {
  const h = await setup(t);
  await h.call({ total_tokens: 42 });
  assert.equal(h.status().loomBudgetGap, "daily");
  assert.equal(h.status().dailyExceeded, false);
  assert.match(h.notice(), /剩余额度未知.*手动更新/);
  for (const trigger of ["event", "periodic", "chat", "capture"])
    await assert.rejects(h.call({}, trigger), /剩余限额/);
  assert.equal(h.sent(), 1);
  await h.call({ cost: 0.2, cost_currency: "USD" }, "manual");
  await h.call({ cost_usd: 0.2 }, "retry");
  assert.equal(h.status().todayUsd, 0.4);
  assert.equal(h.status().loomBudgetGap, "daily");
  h.guard.dailyLimitUsd = null;
  await h.call({});
  h.guard.monthlyLimitUsd = 0;
  await h.call({});
  h.guard.monthlyLimitUsd = 0.3;
  assert.equal(h.status().monthlyExceeded, true);
  await assert.rejects(h.call({}, "manual"), /预算上限/);
  h.guard.pauseBackgroundOnLimit = false;
  await h.call({});
  assert.equal(h.sent(), 6);
});

test("USD coverage is scoped to the configured window, not the last 30 rows or unrelated chat receipts", async (t) => {
  const h = await setup(t);
  const base = { providerId: "api:budget", source: "loom_auto" } as const;
  const earlier = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  h.db.recordUsageEvent(base, earlier(32));
  h.db.recordUsageEvent({ ...base, source: "chat" });
  h.guard.monthlyLimitUsd = 1;
  assert.equal(h.status().loomBudgetGap, undefined);
  h.db.recordUsageEvent({ ...base, costAmount: 2, costCurrency: "EUR" }, earlier(2));
  for (let i = 0; i < 35; i++) h.db.recordUsageEvent({ ...base, costAmount: 0, costCurrency: "USD" });
  assert.equal(h.db.getUsageStats("30d").recentEvents.length, 30);
  assert.equal(h.status().todayUnverified, 1);
  assert.equal(h.status().monthUnverified, 2);
  assert.equal(h.status().loomBudgetGap, "monthly");
  await assert.rejects(h.call({}), /近 30 天/);
  h.guard.monthlyLimitUsd = null;
  await h.call({ cost_usd: 0.0000001 });
  assert.match(budgetSubtotal(h.status(), "daily"), /不足/);
});

test("lost automatic replies leave one unpriced attempt, never a charge for a refused dispatch", async (t) => {
  const h = await setup(t);
  await assert.rejects(h.call(new Error("private-provider-detail")), /模型连接失败/);
  const stats = h.db.getUsageStats("today");
  assert.equal(stats.totals.turns, 1);
  assert.equal(stats.totals.reportedTokenTurns, 0);
  assert.equal(stats.recentEvents[0].costAmount, null);
  assert.doesNotMatch(JSON.stringify(stats), /private-provider-detail/);
  await assert.rejects(h.call({}), /剩余限额/);
  assert.equal(h.sent(), 1);
  assert.equal(h.db.getUsageStats("today").totals.turns, 1);
});

test("a late charge during authorization blocks transport without recording a second attempt", async (t) => {
  const h = await setup(t);
  const list = h.rt.configStore.listApiProfiles.bind(h.rt.configStore);
  let reads = 0;
  h.rt.configStore.listApiProfiles = async () => {
    if (++reads === 2)
      h.db.recordUsageEvent({
        source: "chat",
        providerId: "api:budget",
        costAmount: 1,
        costCurrency: "USD",
      });
    return list();
  };
  await assert.rejects(h.call({ cost_usd: 0.1 }), /预算上限/);
  assert.equal(reads, 2);
  assert.equal(h.sent(), 0);
  assert.equal(h.db.getUsageStats("today").totals.loomTurns, 0);
});

test("small daily charges reach the 30-day USD limit without rounding an earlier receipt up", async (t) => {
  const h = await setup(t);
  h.guard.dailyLimitUsd = null;
  h.guard.monthlyLimitUsd = 10;
  const event = {
    source: "loom_auto",
    providerId: "api:budget",
    costAmount: 0.01,
    costCurrency: "USD",
  } as const;
  for (let i = 0; i < 999; i++) h.db.recordUsageEvent(event);
  assert.equal(h.status().monthlyExceeded, false);
  await h.call({ cost_usd: 0.01 });
  assert.equal(h.status().monthUsd, 10);
  assert.equal(h.status().monthlyExceeded, true);
  await assert.rejects(h.call({}), /预算上限/);
  assert.equal(h.sent(), 1);
});

test("a manual malformed response and a cumulative cost report cannot certify a free background retry", async (t) => {
  const h = await setup(t);
  await assert.rejects(h.call(new Response("unparseable"), "manual"), /JSON/);
  await h.call({ cost: { amount: 45, currency: "USD", cumulative: true } }, "manual");
  const status = h.status();
  assert.equal(status.todayUnverified, 2);
  assert.equal(status.todayUsd, null);
  await assert.rejects(h.call({}), /剩余限额/);
  assert.equal(h.sent(), 2);
});

test("a missing ledger blocks only an enforceable limit, before sending and without leaking its error", async (t) => {
  const h = await setup(t);
  h.db.getUsageStats = () => {
    throw new Error("private-storage-location");
  };
  await assert.rejects(
    h.call({}),
    (error) =>
      error instanceof Error &&
      error.message.includes("预算限额") &&
      !error.message.includes("private-storage-location")
  );
  assert.equal(h.sent(), 0);
  h.guard.dailyLimitUsd = null;
  await h.call({});
  h.guard.pauseBackgroundOnLimit = false;
  h.guard.monthlyLimitUsd = 1;
  await h.call({});
  assert.equal(h.sent(), 2);
});

test("background pause keeps its budget explanation through the next status refresh", async (t) => {
  const h = await setup(t);
  await h.call({});
  const access = h.selected;
  access.auth.automaticEngine = access.auth.engine;
  access.auth.selection.automation = {
    cadence: "daily",
    events: false,
    independent: false,
    notifications: false,
  };
  access.auth.bindings = [
    {
      source: "capture",
      category: "capture",
      fingerprint: "bound",
      domain: "work",
      account: "demo",
      label: "capture",
    },
  ];
  let paused = false;
  const service = new CoreContinuity(h.rt, {
    access: async () => access,
    busy: () => false,
    notify: async () => assert.fail("no notification"),
    run: async () => assert.fail("no read or inference after pause"),
    async pulse(input) {
      if (input.op === "defer") paused = true;
      return {
        poll: [],
        status: {
          running: !paused,
          independent: false,
          waiting: 1,
          ...(paused && { pausedUntil: "2026-12-12T15:00:00.000Z", issue: "后台已暂停" }),
        },
      };
    },
  });
  try {
    await service.sync(access);
    await service["tick"]();
    await service["tick"]();
    assert.equal(service.status.running, false);
    assert.match(service.status.issue ?? "", /预算.*仍可手动/);
    assert.doesNotThrow(() => budget(h.rt, false));
  } finally {
    await service.close();
  }
});
