import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { iso, type Binding, type Request } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { collectLiteSources, syncLiteSources } from "../apps/desktop/src/LiteSources.js";
import type { LiteStateClient } from "../apps/desktop/src/LiteStateHost.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import type { ReadSession as Session } from "../apps/desktop/src/CoreAccess.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { owner, workspace, page, original } from "./fixtures/CoreSamples.js";
import { findAccess, ReadSession, runtime } from "./LoomCoreWorkerTestHarness.js";
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { LiteStateHost } = await import("../apps/desktop/src/LiteStateHost.js");

function setup(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  return {
    store,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

for (const mode of ["restart", "newContent", "periodic", "revoke", "newSequence"] as const)
  test("来源故障与恢复只在模型成功后结算 · " + mode, async (t) => {
    const { rt } = await runtime(t);
    const { store, advance } = setup(t);
    let host = new LiteStateHost(rt.dataDir);
    t.after(() => host.close());
    const binding: Binding = { ...workspace, category: "cli", signals: false, source: "cli:demo" };
    const seed = await host.call("auth");
    const auth = await host.call(
      "authorize",
      {
        ...seed,
        engine: "test",
        automaticEngine: "test",
        bindings: [binding],
        selection: {
          ...owner,
          automation: { cadence: "manual", events: true, independent: false, notifications: false },
        },
      },
      seed.revision
    );
    const access = { auth, enabled: true, options: { projects: [] } };
    const failure = () =>
      host.call("pulse", { op: "failure", source: binding.source, review: true, revision: auth.revision });
    await failure();
    advance(200);
    await host.call("pulse", {
      op: "probe",
      source: binding.source,
      set: { status: "complete", changes: [] },
      revision: auth.revision,
    });
    advance(21000);
    const queued = async () => ((await host.call("priorities")).sourceEvents ?? []).map((e) => e.kind);
    const view = () => host.call("pulse", { op: "view", revision: auth.revision });
    assert.deepEqual(await queued(), ["failed", "recovered"]);
    let pulls = 0;
    const session = {
      access,
      token: "check",
      controller: new AbortController(),
      handle: async ({ query: q }: HostJob) => {
        if (q.kind !== "pull") return;
        pulls++;
        return page(
          binding,
          mode === "newContent" ? [original("本轮新消息", "new", { when: iso(Date.now() - 1000) })] : [],
          q.until
        );
      },
    } as unknown as Session;
    let failing = mode !== "periodic" && mode !== "newSequence";
    const prompts: string[][] = [];
    const assistant = Object.assign(Object.create(LiteAssistant.prototype), {
      store,
      rt,
      lastPrune: Date.now(),
      retryAfter: 0,
      notify: () => {},
      io: () => ({
        now: Date.now(),
        owner: "",
        role: "",
        infer: async (r: Request) => {
          const x = JSON.parse(r.input).context;
          prompts.push(
            (x.conversation?.sourceEvents ?? x.sourceEvents ?? []).map((e: { kind: string }) => e.kind)
          );
          if (failing) throw Error("临时故障");
          if (mode === "newSequence") await failure();
          return JSON.stringify({ memoryOps: [] });
        },
      }),
    });
    const periodic = mode === "periodic";
    await assistant.run(
      session,
      periodic ? "periodic" : "event",
      host,
      periodic ? undefined : (await view()).batch!.targets
    );
    assert.deepEqual(prompts[0], ["failed", "recovered"]);
    assert.equal(pulls, 1);
    const quota = (await view()).status.eventQuota!.remaining;
    assert.equal(quota, periodic ? 24 : 23);
    if (!failing) {
      assert.deepEqual(await queued(), periodic ? [] : ["failed"]);
      return;
    }
    assert.deepEqual(await queued(), ["failed", "recovered"]);
    await host.close();
    host = new LiteStateHost(rt.dataDir);
    advance(6 * 60000);
    assert.ok((await view()).retryJudgment);
    if (mode === "revoke") {
      await host.call("authorize", { ...auth, bindings: [] }, auth.revision);
      assert.deepEqual(await queued(), []);
      return;
    }
    failing = false;
    await assistant.run(session, "event", host, [], true);
    assert.deepEqual(prompts[1], ["failed", "recovered"]);
    assert.deepEqual(await queued(), []);
    assert.equal((await view()).status.eventQuota!.remaining, quota);
    assert.equal(pulls, 1);
    assert.equal((await view()).status.waiting, 0);
  });

for (const mode of ["thread", "source", "sent", "paused", "gap"] as const)
  test("指定线程到期补读与配对范围 · " + mode, async (t) => {
    const server = await mailboxServer();
    t.after(() => server.close());
    const { rt, selection } = await runtime(t, server.account.imapPort);
    Object.assign(rt.configStore, {
      listMailAccounts: async () => [server.account],
      listMailAccountsWithSecrets: async () => [server.account],
    });
    const access = await findAccess(rt, { ...selection, projectIds: [] }, 0, true);
    const { store, advance } = setup(t);
    const start = Date.now();
    server.inbox.push({
      id: "quote",
      title: "报价",
      body: "报价42元，确认后回复本线程",
      when: iso(start - 60000),
    });
    const initial = new ReadSession(rt, access);
    try {
      assert.deepEqual((await collectLiteSources(store, initial)).gaps, []);
    } finally {
      initial.close();
    }
    const response = await runLoom(store, {
      now: start,
      owner: "",
      role: "",
      infer: async () =>
        JSON.stringify({
          workOps: [
            {
              itemKind: "standing_watch",
              title: "核实报价回复",
              progressState: "open",
              condition: "等报价回复",
              checkAt: iso(start + 60000),
              watch: {
                originalId: "O1",
                by: mode === "source" ? "source" : "thread",
                until: iso(start + 3600000),
              },
              citations: [{ originalId: "O1", quote: "报价42元" }],
            },
          ],
        }),
    });
    assert.deepEqual(response.issues, []);
    const sent = access.auth.bindings.find((b) => b.category === "sent")!;
    if (mode === "paused") {
      access.auth.selection.paused = [sent.source];
      syncLiteSources(store, access);
    }
    if (mode === "gap") server.setUnavailable(true);
    advance(61000);
    server.inbox.push({
      id: "other",
      title: "报价",
      body: "同名无关线索",
      when: iso(start + 10000),
      sender: "other@example.test",
    });
    (mode === "thread" || mode === "source" ? server.inbox : server.sent).push({
      id: "answer",
      title: "答复",
      body: "确认报价",
      when: iso(start + 15000),
      reply: "quote",
    });
    const prompts: { materials: { text: string }[]; gaps: string[] }[] = [];
    const assistant = Object.assign(Object.create(LiteAssistant.prototype), {
      store,
      rt,
      lastPrune: Date.now(),
      retryAfter: 0,
      notify: () => {},
      io: () => ({
        now: Date.now(),
        owner: "",
        role: "",
        infer: async (r: Request) => {
          prompts.push(JSON.parse(r.input).context);
          return JSON.stringify({ memoryOps: [] });
        },
      }),
    });
    const focus = assistant.due();
    assert.equal(focus.includes(sent.source), mode !== "paused");
    const session = new ReadSession(rt, access, undefined, focus, "event");
    const commands = server.commands.length;
    try {
      const result = await assistant.run(
        session,
        "event",
        { call: async () => ({ cursor: 0 }) } as unknown as LiteStateClient,
        focus,
        true
      );
      assert.ok(prompts.length);
      const missing = mode === "paused" || mode === "gap";
      assert.equal(!!result.issues.length, missing, result.issues.join());
      assert.equal(
        prompts.some((p) => p.gaps.length),
        missing
      );
      if (!missing && mode !== "source") {
        assert.equal(prompts.length, 2);
        assert.ok(prompts.every((p) => p.materials.some((o) => o.text === "确认报价")));
      }
      if (missing) assert.ok(!prompts.some((p) => p.materials.some((o) => o.text === "确认报价")));
      const commandsRun = server.commands.slice(commands);
      if (mode === "paused") assert.ok(!commandsRun.includes('EXAMINE "Sent"'));
      assert.equal(
        prompts.some((p) => p.materials.some((o) => o.text === "同名无关线索")),
        mode === "source"
      );
      if (mode !== "source") {
        assert.ok(!commandsRun.includes("UID FETCH 2 (UID BODY.PEEK[])"));
        assert.ok(commandsRun.some((c) => c.includes("HEADER IN-REPLY-TO")));
        assert.equal(
          store.db.prepare("SELECT last_synced_at t FROM sources_cursor WHERE category='mail'").get()?.t,
          start
        );
      }
    } finally {
      session.close();
    }
  });
