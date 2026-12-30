import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import { planReaders, routeReceipt } from "../apps/desktop/src/CoreRoutes.js";
import { coreRoute } from "../apps/desktop/src/CoreProvider.js";
import type { ApiProviderProfile, AppPreferences } from "../packages/shared/src/CoreTypes.js";
import type { CoreSelection } from "../packages/shared/src/LoomCoreTypes.js";
import {
  hash,
  PIPELINE_MAX_CALLS,
  type ModelResponse,
  type Request,
} from "../packages/context-loom/src/core/Contracts.js";
import { runLanes } from "../packages/context-loom/src/core/ReadPlan.js";
import { isolatedRoot, owner, samples } from "./fixtures/CoreSamples.js";

// Substitute only the Electron exports. The desktop host, LiteStateHost, SQLite store,
// file reads, fetch transport and HTTP listeners are real. Each test gets fresh synthetic profiles and files.
async function desktop() {
  const specifier =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: specifier } : next(name, context);
    },
  });
  try {
    const { net } = (await import(specifier)) as { net: { fetch: typeof fetch } };
    const { DesktopLoom } = await import("../apps/desktop/src/DesktopLoom.js");
    const { findAccess, ReadSession } = await import("../apps/desktop/src/CoreAccess.js");
    return { net, DesktopLoom, findAccess, ReadSession };
  } finally {
    hook.deregister();
  }
}
const { net, DesktopLoom, findAccess, ReadSession } = await desktop();

const originals = [samples.role, samples.pilot, samples.guide];
const files = ["负责人.md", "审批表.md", "说明书.md"];
const efforts = ["high", "low", "medium"];
type Stage = Request["stage"];
type RecordEntry = {
  port: number;
  target: number;
  model: string;
  stage: Stage;
  input: string;
  status: "held" | "answered" | "interrupted";
  reply: (reported?: string) => void;
  response: ServerResponse;
};
type Controls = {
  spent: number;
  onRequest: (entry: RecordEntry) => void;
  onProfiles: () => Promise<void>;
  onBudget: () => void;
  onUsage: () => void;
};

async function localProfile(
  index: number,
  receive: (port: number, request: IncomingMessage, response: ServerResponse) => Promise<void>,
  faults: unknown[]
) {
  const server = createServer((req, res) => {
    receive(index, req, res).catch((error) => {
      faults.push(error);
      res.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const profile: ApiProviderProfile = {
    id: "service" + index,
    name: "本地",
    enabled: true,
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1",
    defaultModel: "unselected",
    models: [],
    apiKey: "placeholder-key-" + index,
    headers: { ["X-Reader-" + index]: "placeholder-header-" + index },
  };
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { profile, close };
}

function makeDirectRequest(stage: Stage, source: string | undefined, content: string): Request {
  const system = `${stage} synthetic routing check`;
  const input = JSON.stringify({ content });
  return {
    ...(source ? { source } : {}),
    stage,
    system,
    input,
    hash: hash(stage, system, input),
  };
}

function buildReplyContent(input: string) {
  try {
    const parsed = JSON.parse(input) as {
      context?: { materials?: Array<{ id: string; text: string }> };
    };
    const materials = parsed.context?.materials ?? [];
    if (materials.length > 0) {
      return JSON.stringify({
        memoryOps: materials.map((m) => ({
          factKind: "decision",
          topicKey: "路由核验-" + m.id,
          narrative: m.text.slice(0, 120),
          citations: [{ originalId: m.id }],
        })),
        workOps: [],
      });
    }
  } catch {
    // Non-context synthetic payload
  }
  return JSON.stringify({ memoryOps: [], workOps: [] });
}

async function fixture(root: string, run: (context: Fixture) => Promise<void>) {
  const events = new EventEmitter();
  const calls: RecordEntry[] = [];
  const faults: unknown[] = [];
  const usage: { modelId: string; providerId: string; totalTokens: number }[] = [];
  const state: Controls = {
    spent: 0,
    onRequest: (entry: RecordEntry) => entry.reply(),
    onProfiles: async () => {},
    onBudget: () => {},
    onUsage: () => {},
  };
  const changed = () => events.emit("updated");
  const wait = async (ready: () => boolean) => {
    const signal = AbortSignal.timeout(5_000);
    while (!ready()) {
      if (faults.length) throw faults[0];
      await once(events, "updated", { signal });
    }
  };
  const profiles: ApiProviderProfile[] = [];
  async function receive(port: number, req: IncomingMessage, res: ServerResponse) {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = JSON.parse(raw);
    const target = Number(body.model.match(/^selected-([0-2])$/)?.[1]);
    const profile = profiles[target];
    assert.ok(profile, "unexpected model");
    assert.equal(req.method, "POST");
    assert.equal(
      "http://" + req.headers.host + req.url,
      new URL(profile.baseUrl.replace(/\/+$/, "") + "/chat/completions").href
    );
    assert.equal(req.headers.authorization, "Bearer " + profile.apiKey.trim());
    assert.deepEqual(
      Object.keys(req.headers).filter((h) => h.startsWith("x-reader-")),
      ["x-reader-" + target]
    );
    assert.equal(req.headers["x-reader-" + target], "placeholder-header-" + target);
    assert.equal(body.reasoning_effort, efforts[target]);
    const expectStream = efforts[target] === "high";
    assert.equal(body.stream, expectStream);
    if (expectStream) {
      assert.deepEqual(body.stream_options, { include_usage: true });
    }
    assert.ok(!body.tools && !body.functions);
    assert.deepEqual(
      body.messages.map((m: { role: string }) => m.role),
      ["system", "user"]
    );
    assert.doesNotMatch(raw, /placeholder-(?:key|header)/);
    const systemText = String(body.messages[0].content);
    const input = String(body.messages[1].content);
    const explicitStage = systemText.match(/^(S[1-4]) /)?.[1] as Stage | undefined;
    let stage: Stage = explicitStage ?? "S2";
    if (!explicitStage) {
      const parsed = JSON.parse(input) as {
        context?: { newCount?: number; conversation?: unknown; materials?: Array<{ text: string }> };
      };
      const firstText = parsed.context?.materials?.[0]?.text ?? "";
      const isPendingBatch = (parsed.context?.newCount ?? 0) > 0 && !parsed.context?.conversation;
      if (isPendingBatch && (firstText === originals[0] || firstText === originals[2])) {
        stage = "S1";
      } else {
        stage = "S2";
        assert.equal(target, 0);
      }
    } else if (stage === "S1") {
      const parsed = JSON.parse(input) as { content?: string };
      if (parsed.content !== undefined) {
        assert.ok(
          parsed.content === originals[target] || parsed.content.startsWith("noise-" + target),
          `unexpected S1 content on target ${target}`
        );
      }
      assert.ok(!input.includes(owner.rules));
    } else {
      assert.equal(target, 0);
    }
    const entry: RecordEntry = {
      port,
      target,
      model: body.model,
      stage,
      input,
      status: "held",
      response: res,
      reply(reported = body.model) {
        assert.equal(entry.status, "held");
        entry.status = "answered";
        const content = buildReplyContent(input);
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const chunks = [
            `data: ${JSON.stringify({
              model: reported,
              choices: [{ delta: { role: "assistant", reasoning_content: "高强度推演中" } }],
            })}`,
            `data: ${JSON.stringify({
              model: reported,
              choices: [{ delta: { content }, finish_reason: "stop" }],
            })}`,
            `data: ${JSON.stringify({
              model: reported,
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            })}`,
            "data: [DONE]",
            "",
          ];
          res.end(chunks.join("\n\n"));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: reported,
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content },
              },
            ],
          })
        );
      },
    };
    calls.push(entry);
    res.on("close", () => {
      if (!res.writableEnded) entry.status = "interrupted";
      changed();
    });
    state.onRequest(entry);
    changed();
  }
  const listeners: Awaited<ReturnType<typeof localProfile>>[] = [];
  let loom: InstanceType<typeof DesktopLoom> | undefined;
  try {
    for (let i = 0; i < 3; i++) {
      const socket = await localProfile(i, receive, faults);
      listeners.push(socket);
      profiles.push(socket.profile);
    }
    const origins = profiles.map((p) => new URL(p.baseUrl).origin);
    net.fetch = async (input, init) => {
      assert.ok(origins.includes(new URL(String(input)).origin));
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      return fetch(input, init);
    };
    const projects = await Promise.all(
      files.map(async (file, i) => {
        const id = "project" + i;
        const path = join(root, id);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, file), originals[i]!);
        const at = new Date(Date.now() - 60_000);
        await utimes(join(path, file), at, at);
        return { id, path, name: id };
      })
    );
    const prefs = {
      defaultProviderId: "api:unused",
      defaultModelId: "unselected",
      defaultThoughtLevel: "max",
      loomBackgroundProviderId: "api:service0",
      loomBackgroundModelId: "selected-0",
      loomBackgroundThoughtLevel: efforts[0],
      loomLightProviderId: "api:service1",
      loomLightModelId: "selected-1",
      loomLightThoughtLevel: efforts[1],
      budget: { dailyLimitUsd: 5, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
    } as AppPreferences;
    const rt = {
      dataDir: join(root, "desktop", "veloom-data"),
      cachedPreferences: prefs,
      isQuitting: false,
      mainWindow: {
        isVisible: () => true,
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, mainFrame: {}, send() {} },
      },
      db: {
        listProjects: () => projects,
        getUsageStats: () => {
          state.onBudget();
          return { totals: { costsByCurrency: { USD: state.spent } } };
        },
        recordUsageEvent: (entry: (typeof usage)[number]) => {
          usage.push(entry);
          state.onUsage();
        },
      },
      configStore: {
        listApiProfiles: async () => {
          await state.onProfiles();
          return profiles;
        },
        listMailAccounts: async () => [],
        listPlugins: async () => [],
        listMcpServers: async () => [],
        loomSwitches: async () => ({
          enabled: true,
          mailEnabled: false,
          calendarEnabled: false,
          excludedRoot: "",
        }),
      },
    } as unknown as MainRuntime;
    const selection: CoreSelection = { ...owner, projectIds: projects.map((p) => p.id) };
    const { auth } = await findAccess(rt, selection, 0, true);
    const sources = projects.map((p) => auth.bindings.find((b) => b.account === p.id)!.source);
    // S1 uses the primary explicitly, the default light route and a source-specific third route.
    selection.readers = [0, 2].map((i) => ({
      source: sources[i]!,
      provider: "api:service" + i,
      model: "selected-" + i,
      thoughtLevel: efforts[i],
    }));
    loom = new DesktopLoom(rt);
    await loom.start(true);
    await loom.configure(selection, (await loom.overview()).options.revision);
    const openSession = async (focus?: string[]) => {
      const access = await findAccess(rt, selection, (await loom!.overview()).options.revision, true);
      return new ReadSession(rt, access, undefined, focus, "manual");
    };
    const infer = (session: InstanceType<typeof ReadSession>, request: Request, signal?: AbortSignal) => {
      const job: HostJob = {
        type: "request",
        id: 0,
        token: session.token,
        query: { kind: "infer", request },
      };
      return session.handle(job, signal ?? new AbortController().signal) as Promise<ModelResponse>;
    };
    await run({
      rt,
      loom,
      openSession,
      infer,
      wait,
      usage,
      calls,
      state,
      sources,
      prefs,
      profiles,
      selection,
      bindings: auth.bindings,
    });
    assert.deepEqual(faults, []);
    assert.doesNotMatch(
      JSON.stringify([await loom.overview(), usage]),
      /placeholder-(?:key|header)|http:\/\/127\.0\.0\.1:/
    );
  } finally {
    try {
      await loom?.close();
    } finally {
      await Promise.all(listeners.map((l) => l.close()));
    }
  }
}

type Fixture = {
  rt: MainRuntime;
  loom: InstanceType<typeof DesktopLoom>;
  openSession: (focus?: string[]) => Promise<InstanceType<typeof ReadSession>>;
  infer: (
    session: InstanceType<typeof ReadSession>,
    request: Request,
    signal?: AbortSignal
  ) => Promise<ModelResponse>;
  wait: (ready: () => boolean) => Promise<void>;
  calls: RecordEntry[];
  usage: { modelId: string; providerId: string; totalTokens: number }[];
  state: Controls;
  sources: string[];
  prefs: AppPreferences;
  profiles: ApiProviderProfile[];
  selection: CoreSelection;
  bindings: Awaited<ReturnType<typeof findAccess>>["auth"]["bindings"];
};

test("C independent HTTP readers through desktop host, ReadSession and LiteStateHost", {
  timeout: 45_000,
}, async (t) => {
  const root = isolatedRoot(t);
  let number = 0;
  const scenario = (title: string, run: (f: Fixture) => Promise<void>) =>
    t.test(title, () => fixture(join(root, String(++number)), run));

  await scenario(
    "three distinct ReadSession HTTP requests overlap without mixing inputs, and DesktopLoom routes dedicated readers and primary reasoning cleanly",
    async (f) => {
      // Part A: Three concurrent S1 HTTP requests on ReadSession across primary, light, and dedicated routes
      f.state.onRequest = () => {};
      const session = await f.openSession();
      try {
        const pending = [0, 1, 2].map((i) =>
          f.infer(session, makeDirectRequest("S1", f.sources[i], originals[i]!))
        );
        await f.wait(() => f.calls.length === 3);
        assert.deepEqual(
          f.calls.map((e) => [e.port, e.status, e.stage]).sort(),
          [0, 1, 2].map((i) => [i, "held", "S1"])
        );
        for (const i of [1, 0, 2]) f.calls.find((e) => e.target === i)!.reply();
        const replies = await Promise.all(pending);
        assert.deepEqual(
          replies.map((r) => [r.reported, r.tokens]),
          [
            ["selected-0", 12],
            ["selected-1", 12],
            ["selected-2", 12],
          ]
        );
        const s2Pending = f.infer(session, makeDirectRequest("S2", undefined, "reasoning"));
        await f.wait(() => f.calls.length === 4);
        assert.deepEqual([f.calls[3]!.port, f.calls[3]!.stage], [0, "S2"]);
        f.calls[3]!.reply();
        const s2Reply = await s2Pending;
        assert.equal(s2Reply.reported, "selected-0");
        assert.deepEqual(
          f.usage.map((e) => [e.providerId, e.modelId, e.totalTokens]).sort(),
          f.calls.map((c) => ["api:service" + c.target, c.model, 12]).sort()
        );
      } finally {
        session.close();
      }

      // Part B: End-to-end DesktopLoom run routes dedicated sources to S1 and primary sources to S2
      const beforeDesktop = f.calls.length;
      f.state.onRequest = (e) => e.reply();
      const run = await f.loom.run();
      assert.equal(run.status, "completed", run.issues.join());
      const desktopCalls = f.calls.slice(beforeDesktop);
      assert.ok(desktopCalls.some((c) => c.port === 2 && c.stage === "S1"));
      assert.ok(desktopCalls.some((c) => c.port === 0 && c.stage === "S2"));
      const view = await f.loom.overview();
      assert.equal(view.coverage.filter((c) => c.processed === 1).length, 3);
      // Run 2 performs at most the one-time S2 cross-source review of dedicated S1 records (0 S1 calls).
      const second = await f.loom.run();
      assert.equal(second.status, "completed", second.issues.join());
      assert.equal(second.calls.filter((c) => c.stage === "S1").length, 0);
      assert.equal((await f.loom.run()).calls.length, 0);
    }
  );

  await scenario(
    "a substituted S1 response is discarded once, a targeted retry never changes providers",
    async (f) => {
      f.state.onRequest = (e) => e.reply(e.target === 2 ? "selected-0" : e.model);
      const run = await f.loom.run();
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /无法核实响应模型|模型回报与所选模型不符/);
      assert.equal(f.calls.filter((c) => c.target === 2).length, 1);
      assert.equal(f.usage.filter((e) => e.modelId === "selected-2").length, 1);
      assert.equal((await f.loom.overview()).coverage.find((c) => c.source === f.sources[2])?.processed, 0);
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.retry([f.sources[2]!]);
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.deepEqual(
        resumed.calls.filter((c) => c.stage === "S1").map((c) => c.provider),
        ["api:service2"]
      );
      assert.equal((await f.loom.overview()).coverage.find((c) => c.source === f.sources[2])?.processed, 1);
    }
  );

  await scenario(
    "substituting the reasoning model cannot move S2 to a reader or discard sealed S1 work",
    async (f) => {
      f.state.onRequest = (e) => e.reply(e.stage === "S2" ? "selected-2" : e.model);
      const run = await f.loom.run();
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /无法核实响应模型|模型回报与所选模型不符/);
      const s2Calls = f.calls.filter((c) => c.stage === "S2");
      assert.ok(s2Calls.length >= 1 && s2Calls.every((c) => c.port === 0));
      const state = await f.loom.overview();
      assert.equal(state.coverage.find((c) => c.source === f.sources[0])?.processed, 1);
      assert.equal(state.coverage.find((c) => c.source === f.sources[2])?.processed, 1);
      assert.equal(state.coverage.find((c) => c.source === f.sources[1])?.processed, 0);
      const s1Before = f.calls.filter((c) => c.stage === "S1").length;
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.retry([f.sources[1]!]);
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.equal(resumed.calls.filter((c) => c.stage === "S1").length, 0);
      assert.equal(f.calls.filter((c) => c.stage === "S1").length, s1Before);
      assert.ok(f.calls.filter((c) => c.stage === "S2").every((c) => c.port === 0));
      assert.equal((await f.loom.overview()).coverage.filter((c) => c.processed === 1).length, 3);
    }
  );

  await scenario(
    "credential rotation during S1 revokes the old grant, including open sockets, and a fresh run recovers",
    async (f) => {
      f.state.onRequest = () => {};
      const session = await f.openSession();
      try {
        const pending = [0, 1, 2].map((i) =>
          f.infer(session, makeDirectRequest("S1", f.sources[i], originals[i]!))
        );
        await f.wait(() => f.calls.length === 3);
        f.profiles[2]!.apiKey = "rotated-placeholder-key";
        f.calls.find((e) => e.target === 2)!.reply();
        await assert.rejects(
          session.handle(
            { type: "request", id: 0, token: session.token, query: { kind: "check" } },
            new AbortController().signal
          ),
          /授权失效/
        );
        const settled = await Promise.allSettled(pending);
        assert.equal(settled.filter((s) => s.status === "rejected").length, 2);
        await f.wait(() => f.calls.filter((e) => e.status === "interrupted").length === 2);
      } finally {
        session.close();
      }
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.run();
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.equal((await f.loom.overview()).coverage.filter((c) => c.processed === 1).length, 3);
    }
  );

  await scenario("cancel interrupts all active sockets, no cross-stage request or late commit", async (f) => {
    f.state.onRequest = () => {};
    const session = await f.openSession();
    const pending = [0, 1, 2].map((i) =>
      f.infer(session, makeDirectRequest("S1", f.sources[i], originals[i]!))
    );
    await f.wait(() => f.calls.length === 3);
    session.close();
    const settled = await Promise.allSettled(pending);
    assert.ok(settled.every((s) => s.status === "rejected"));
    await f.wait(() => f.calls.every((e) => e.status === "interrupted"));
    assert.equal(f.calls.length, 3);
    assert.equal(f.usage.length, 0);

    const desktopPending = f.loom.run();
    await f.wait(() => f.calls.length === 4);
    await f.loom.cancel();
    assert.equal((await desktopPending).status, "cancelled");
    await f.wait(() => f.calls[3]!.status === "interrupted");
    assert.equal(f.usage.length, 0);
    assert.ok((await f.loom.overview()).coverage.every((c) => c.processed === 0));
  });

  await scenario(
    "an injected reader deadline closes an incomplete HTTP stream and other sources finish",
    async (f) => {
      const timeout = new AbortController();
      f.state.onRequest = (e) => {
        if (e.target !== 2) return e.reply();
        e.response.writeHead(200, { "content-type": "application/json" });
        e.response.write('{"choices":[');
        timeout.abort(new DOMException("request timed out", "TimeoutError"));
      };
      const session = await f.openSession();
      try {
        const results = await Promise.allSettled([
          f.infer(session, makeDirectRequest("S1", f.sources[0], originals[0]!)),
          f.infer(session, makeDirectRequest("S1", f.sources[1], originals[1]!)),
          f.infer(session, makeDirectRequest("S1", f.sources[2], originals[2]!), timeout.signal),
        ]);
        assert.equal(results[0]!.status, "fulfilled");
        assert.equal(results[1]!.status, "fulfilled");
        assert.equal(results[2]!.status, "rejected");
        assert.match(String(results[2]!.reason), /超时|timed out|TimeoutError/);
        await f.wait(() => f.calls.some((e) => e.target === 2 && e.status === "interrupted"));
        assert.equal(f.calls.filter((e) => e.target === 2).length, 1);
      } finally {
        session.close();
      }
    }
  );

  await scenario(
    "a budget reached during S1 prevents all later stages from reaching any HTTP service",
    async (f) => {
      f.state.onUsage = () => {
        f.state.spent = 5;
      };
      const run = await f.loom.run();
      assert.equal(run.status, "partial", run.issues.join());
      assert.match(run.issues.join(), /预算/);
      assert.equal(f.calls.length, 1);
      assert.equal(f.usage.length, 1);
      assert.equal((await f.loom.overview()).coverage.filter((c) => c.processed === 1).length, 1);
    }
  );

  await scenario(
    "budget reached while revalidating a selected reader blocks that last dispatch",
    async (f) => {
      let checked = false;
      f.state.onBudget = () => {
        checked = true;
      };
      f.state.onProfiles = async () => {
        if (checked) f.state.spent = 5;
      };
      const run = await f.loom.retry([f.sources[2]!]);
      assert.equal(f.state.spent, 5);
      assert.equal(
        f.calls.length,
        0,
        "an already exhausted budget must be checked again after awaiting the final grant"
      );
      assert.equal(f.usage.length, 0);
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /预算/);
    }
  );

  await scenario(
    "concurrent S1 dispatches respect the shared ReadSession call ceiling and a fresh session processes the remainder",
    async (f) => {
      const session = await f.openSession();
      try {
        assert.equal(session.remainingCalls, PIPELINE_MAX_CALLS);
        const batch = Array.from({ length: PIPELINE_MAX_CALLS + 1 }, (_, n) => {
          const idx = n % 3;
          return f.infer(session, makeDirectRequest("S1", f.sources[idx], "noise-" + idx + "-" + n));
        });
        const settled = await Promise.allSettled(batch);
        assert.equal(settled.filter((s) => s.status === "fulfilled").length, PIPELINE_MAX_CALLS);
        const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
        assert.equal(rejected.length, 1);
        assert.match(String(rejected[0]!.reason), /上限/);
        assert.equal(session.remainingCalls, 0);
        assert.equal(f.calls.length, PIPELINE_MAX_CALLS);
      } finally {
        session.close();
      }
      const next = await f.openSession();
      try {
        const tail = await f.infer(next, makeDirectRequest("S1", f.sources[2], "noise-2-tail"));
        assert.equal(tail.reported, "selected-2");
        assert.equal(f.calls.length, PIPELINE_MAX_CALLS + 1);
      } finally {
        next.close();
      }
    }
  );

  await scenario(
    "profiles sharing one effective HTTP credential serialize despite profile headers and trailing slash",
    async (f) => {
      f.profiles[2]!.baseUrl = f.profiles[1]!.baseUrl + "/";
      f.profiles[2]!.apiKey = " " + f.profiles[1]!.apiKey + " ";
      const plan = planReaders(f.prefs, f.profiles, f.selection, f.bindings);
      const { readers } = routeReceipt(plan, f.bindings);
      assert.ok(readers);
      let pending = 0;
      let peak = 0;
      f.state.onRequest = (e) => {
        if (e.port !== 1) return e.reply();
        peak = Math.max(peak, ++pending);
        setTimeout(() => {
          --pending;
          e.reply();
        }, 40);
      };
      const session = await f.openSession();
      try {
        await runLanes(
          [0, 1, 2],
          (i) => readers[f.sources[i]!]!.lane!,
          new AbortController().signal,
          async (i) => {
            await f.infer(session, makeDirectRequest("S1", f.sources[i], originals[i]!));
          }
        );
      } finally {
        session.close();
      }
      assert.deepEqual(
        f.calls
          .filter((e) => e.port === 1)
          .map((e) => e.model)
          .sort(),
        ["selected-1", "selected-2"]
      );
      assert.equal(peak, 1, "two requests used the same endpoint and bearer credential concurrently");
      assert.equal(readers[f.sources[1]!]!.lane, readers[f.sources[2]!]!.lane);
      assert.notEqual(readers[f.sources[0]!]!.lane, readers[f.sources[1]!]!.lane);
      assert.doesNotMatch(JSON.stringify(readers), /placeholder|127\.0\.0\.1/);
      f.profiles[2]!.apiKey = "";
      f.profiles[2]!.headers = { Authorization: "bearer " + f.profiles[1]!.apiKey };
      const lanes = () =>
        routeReceipt(planReaders(f.prefs, f.profiles, f.selection, f.bindings), f.bindings).readers!;
      assert.equal(lanes()[f.sources[1]!]!.lane, lanes()[f.sources[2]!]!.lane);
      f.profiles[2]!.headers = { "X-Api-Key": f.profiles[1]!.apiKey };
      assert.equal(lanes()[f.sources[1]!]!.lane, lanes()[f.sources[2]!]!.lane);
      f.profiles[2]!.headers = { Authorization: "bearer " + f.profiles[1]!.apiKey };
      f.profiles[2]!.apiKey = "another-key";
      assert.notEqual(lanes()[f.sources[1]!]!.lane, lanes()[f.sources[2]!]!.lane);
    }
  );

  await scenario(
    "reasoning and per-source engine identities change independently without persisting credentials",
    async (f) => {
      const plan = () => planReaders(f.prefs, f.profiles, f.selection, f.bindings);
      const original = plan();
      assert.equal(original.models.primary, coreRoute(original.primary, "S2").engine);
      assert.equal(original.models.readers[f.sources[0]!], original.models.primary);
      f.profiles[2]!.apiKey = "new-placeholder-key";
      assert.deepEqual(plan().models, original.models);
      f.selection.readers![1]!.model = "updated-third";
      const changed = plan();
      assert.notEqual(changed.engine, original.engine);
      assert.equal(changed.models.primary, original.models.primary);
      assert.notEqual(changed.models.readers[f.sources[2]!], original.models.readers[f.sources[2]!]);
      f.prefs.loomLightThoughtLevel = "high";
      const light = plan();
      assert.equal(light.models.primary, original.models.primary);
      assert.notEqual(light.models.readers[f.sources[1]!], original.models.readers[f.sources[1]!]);
      assert.equal(light.models.readers[f.sources[2]!], changed.models.readers[f.sources[2]!]);
      f.prefs.loomBackgroundModelId = "updated-reasoning";
      assert.notEqual(plan().models.primary, original.models.primary);
      assert.deepEqual(plan().models.readers, light.models.readers);
    }
  );
});

test("Unused global reader credentials cannot disable independent readers or reasoning", () => {
  const base = { defaultProviderId: "api:valid", defaultModelId: "day", loomLightProviderId: "api:missing" };
  const profiles = [
    {
      id: "valid",
      protocol: "openai-compatible",
      enabled: true,
      models: ["day", "read"],
      baseUrl: "https://example.invalid/v1",
      apiKey: "",
    },
  ];
  const selection = { readers: [{ source: "chosen", provider: "api:valid", model: "read" }] };
  const plan = (sources: string[]) =>
    planReaders(
      base as Parameters<typeof planReaders>[0],
      profiles as Parameters<typeof planReaders>[1],
      selection as Parameters<typeof planReaders>[2],
      sources.map((source) => ({ source })) as Parameters<typeof planReaders>[3]
    );
  const routed = plan(["chosen"]);
  assert.equal(coreRoute(routed.primary, "S2").model, "day");
  assert.equal(routed.approved.get("chosen")?.model, "read");
  assert.ok(plan(["chosen", "global"]).primary.unavailable);
});
