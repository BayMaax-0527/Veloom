import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ReadSession } from "../apps/desktop/src/CoreAccess.js";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import { planReaders, routeReceipt } from "../apps/desktop/src/CoreRoutes.js";
import { coreRoute } from "../apps/desktop/src/CoreProvider.js";
import type { ApiProviderProfile, AppPreferences } from "../packages/shared/src/CoreTypes.js";
import type { CoreProgress, CoreSelection } from "../packages/shared/src/LoomCoreTypes.js";
import type { Request } from "../packages/context-loom/src/core/Contracts.js";
import { replay } from "./fixtures/CoreReplay.js";
import { isolatedRoot, owner, samples } from "./fixtures/CoreSamples.js";

// Substitute only the Electron exports. The host, worker, SQLite store, file reads, fetch
// transport and HTTP listeners are real. Each test gets fresh synthetic profiles and files.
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
    const { findAccess } = await import("../apps/desktop/src/CoreAccess.js");
    return { net, DesktopLoom, findAccess };
  } finally {
    hook.deregister();
  }
}
const { net, DesktopLoom, findAccess } = await desktop();

const originals = [samples.role, samples.pilot, samples.guide];
const files = ["负责人.md", "审批表.md", "说明书.md"];
const efforts = ["high", "low", "medium"];
type Stage = Request["stage"];
type RecordEntry = {
  port: number;
  target: number;
  stage: Stage;
  model: string;
  input: string;
  status: "held" | "answered" | "interrupted";
  reply: (reported?: string) => void;
  response: ServerResponse;
};
type Controls = {
  spent: number;
  timeoutSource: string;
  onRequest: (entry: RecordEntry) => void;
  onProfiles: () => Promise<void>;
  onBudget: () => void;
  onUsage: () => void;
  onCheck: () => Promise<void>;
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

async function fixture(root: string, bundle: URL, run: (context: Fixture) => Promise<void>) {
  const events = new EventEmitter();
  const progress: CoreProgress[] = [],
    calls: RecordEntry[] = [],
    faults: unknown[] = [];
  const usage: { modelId: string; providerId: string; totalTokens: number }[] = [];
  const timeout = new AbortController();
  const state: Controls = {
    spent: 0,
    timeoutSource: "",
    onRequest: (entry: RecordEntry) => entry.reply(),
    onProfiles: async () => {},
    onBudget: () => {},
    onUsage: () => {},
    onCheck: async () => {},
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
    const stage = body.messages[0].content.match(/(?:^|\n)(S[1-4]) /)?.[1] as Stage;
    assert.ok(stage);
    const input: string = body.messages[1].content;
    assert.doesNotMatch(raw, /placeholder-(?:key|header)/);
    if (stage === "S1") {
      const origins = JSON.parse(input).origins as Array<{ content: string }>;
      assert.ok(
        origins.length &&
          origins.every((b) => b.content === originals[target] || b.content === "noise-" + target)
      );
      assert.ok(!input.includes(owner.rules));
    } else assert.equal(target, 0);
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
        const content = JSON.stringify(replay({ stage, input }));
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
        const id = "project" + i,
          path = join(root, id);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, file), originals[i]);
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
        loomSwitches: async () => ({ enabled: true, mailEnabled: false, calendarEnabled: false }),
      },
    } as unknown as MainRuntime;
    const selection: CoreSelection = { ...owner, projectIds: projects.map((p) => p.id) };
    const { auth } = await findAccess(rt, selection, 0, true);
    const sources = projects.map((p) => auth.bindings.find((b) => b.account === p.id)!.source);
    // S1 uses the primary explicitly, the default light route and a source-specific third route.
    selection.readers = [0, 2].map((i) => ({
      source: sources[i],
      provider: "api:service" + i,
      model: "selected-" + i,
      thoughtLevel: efforts[i],
    }));
    loom = new DesktopLoom(rt);
    const client = new CoreWorkerClient(
      root,
      async (job, signal) => {
        const session = Reflect.get(loom!, "current") as ReadSession;
        const q = job.query;
        if (q.kind === "check") await state.onCheck();
        const timed = q.kind === "infer" && q.request.source === state.timeoutSource;
        return session.handle(job, timed ? AbortSignal.any([signal, timeout.signal]) : signal);
      },
      (event) => {
        progress.push(event.progress);
        changed();
      },
      (error) => {
        faults.push(error);
        changed();
      },
      bundle
    );
    Object.assign(loom, { connection: client });
    await loom.configure(selection, 0);
    await run({
      loom,
      wait,
      usage,
      calls,
      progress,
      timeout,
      state,
      sources,
      prefs,
      profiles,
      selection,
      bindings: auth.bindings,
      paths: projects.map((p) => p.path),
    });
    assert.deepEqual(faults, []);
    assert.doesNotMatch(
      JSON.stringify([await client.call("auth"), await loom.overview(), usage, progress]),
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
  loom: InstanceType<typeof DesktopLoom>;
  paths: string[];
  wait: (ready: () => boolean) => Promise<void>;
  calls: RecordEntry[];
  progress: CoreProgress[];
  usage: { modelId: string; providerId: string; totalTokens: number }[];
  timeout: AbortController;
  state: Controls;
  sources: string[];
  prefs: AppPreferences;
  profiles: ApiProviderProfile[];
  selection: CoreSelection;
  bindings: Awaited<ReturnType<typeof findAccess>>["auth"]["bindings"];
};

test("C independent HTTP readers through desktop host and SQLite worker", { timeout: 45_000 }, async (t) => {
  const root = isolatedRoot(t);
  const outfile = join(root, "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile,
  });
  let number = 0;
  const scenario = (title: string, run: (f: Fixture) => Promise<void>) =>
    t.test(title, () => fixture(join(root, String(++number)), pathToFileURL(outfile), run));

  await scenario(
    "three distinct requests overlap, inputs never mix and S2 waits for the last sealed HTTP response",
    async (f) => {
      f.state.onRequest = (e) => {
        if (e.stage !== "S1") e.reply();
      };
      const pending = f.loom.run();
      await f.wait(() => f.calls.length === 3);
      assert.deepEqual(
        f.calls.map((e) => [e.port, e.status, e.stage]).sort(),
        [0, 1, 2].map((i) => [i, "held", "S1"])
      );
      for (const i of [1, 0]) f.calls.find((e) => e.target === i)!.reply();
      await f.wait(() => f.progress.some((p) => p.calls.length === 2));
      assert.equal(f.progress.at(-1)?.stage, "S1");
      assert.equal(f.calls.length, 3);
      f.calls.find((e) => e.target === 2)!.reply();
      const run = await pending;
      assert.equal(run.status, "completed", run.issues.join());
      assert.deepEqual(
        f.calls.slice(3).map((e) => [e.port, e.stage]),
        [[0, "S2"]]
      );
      assert.deepEqual(
        run.calls.map((c) => c.provider).sort(),
        f.calls.map((c) => "api:service" + c.target).sort()
      );
      assert.ok(run.calls.every((c) => c.reported === c.model && c.tokens === 12));
      assert.deepEqual(
        f.usage.map((e) => [e.providerId, e.modelId, e.totalTokens]).sort(),
        f.calls.map((c) => ["api:service" + c.target, c.model, 12]).sort()
      );
      const view = await f.loom.overview();
      assert.equal(view.documents.length, 1);
      assert.equal(view.documents[0].proposals[0].kind, "patch");
      assert.equal(view.documents[0].proposals[0].state, "preview");
      assert.equal(view.coverage.filter((c) => c.processed === 1).length, 3);
      assert.equal((await f.loom.run()).calls.length, 0);
      assert.equal(f.calls.length, 4);
    }
  );

  await scenario(
    "a substituted S1 response is discarded once, a targeted retry never changes providers",
    async (f) => {
      f.state.onRequest = (e) => e.reply(e.target === 2 ? "selected-0" : e.model);
      const run = await f.loom.run();
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /无法核实响应模型/);
      assert.equal(f.calls.filter((c) => c.target === 2).length, 1);
      assert.equal(f.usage.filter((e) => e.modelId === "selected-2").length, 1);
      assert.equal((await f.loom.overview()).coverage.find((c) => c.source === f.sources[2])?.processed, 0);
      assert.ok(f.calls.filter((e) => e.stage !== "S1").every((e) => !e.input.includes("说明书中试点人数")));
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.retry([f.sources[2]]);
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.deepEqual(
        resumed.calls.filter((c) => c.stage === "S1").map((c) => c.provider),
        ["api:service2"]
      );
      assert.equal((await f.loom.overview()).documents[0].proposals[0].kind, "patch");
    }
  );

  await scenario(
    "substituting the reasoning model cannot move S2 to a reader or discard sealed S1 work",
    async (f) => {
      f.state.onRequest = (e) => e.reply(e.stage === "S2" ? "selected-2" : e.model);
      const run = await f.loom.run();
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /无法核实响应模型/);
      assert.deepEqual(
        f.calls.slice(3).map((e) => [e.port, e.stage]),
        [[0, "S2"]]
      );
      const state = await f.loom.overview();
      assert.equal(state.documents.length, 0);
      assert.ok(state.coverage.every((c) => c.processed === 1));
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.run();
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.deepEqual(
        f.calls.slice(4).map((e) => [e.port, e.stage]),
        [[0, "S2"]]
      );
    }
  );

  await scenario(
    "credential rotation during S1 revokes the old grant, including the first reply and two open sockets",
    async (f) => {
      f.state.onRequest = () => {};
      const pending = f.loom.run();
      await f.wait(() => f.calls.length === 3);
      f.profiles[2].apiKey = "rotated-placeholder-key";
      f.calls.find((e) => e.target === 2)!.reply();
      const run = await pending;
      assert.equal(run.status, "partial", run.issues.join());
      assert.match(run.issues.join(), /授权失效/);
      await f.wait(() => f.calls.filter((e) => e.status === "interrupted").length === 2);
      assert.equal(f.calls.length, 3);
      const state = await f.loom.overview();
      assert.ok(state.coverage.every((c) => c.processed === 0));
      assert.equal(state.documents.length, 0);
      f.state.onRequest = (e) => e.reply();
      const resumed = await f.loom.run();
      assert.equal(resumed.status, "completed", resumed.issues.join());
      assert.equal(resumed.calls.filter((c) => c.stage === "S1").length, 3);
    }
  );

  await scenario("cancel interrupts all three sockets, no cross-stage request or late commit", async (f) => {
    f.state.onRequest = () => {};
    const pending = f.loom.run();
    await f.wait(() => f.calls.length === 3);
    await f.loom.cancel();
    assert.equal((await pending).status, "cancelled");
    await f.wait(() => f.calls.every((e) => e.status === "interrupted"));
    assert.equal(f.calls.length, 3);
    assert.equal(f.usage.length, 0);
    const state = await f.loom.overview();
    assert.equal(state.documents.length, 0);
    assert.ok(state.coverage.every((c) => c.processed === 0));
  });

  await scenario(
    "an injected reader deadline closes an incomplete HTTP stream and other sources finish",
    async (f) => {
      f.state.timeoutSource = f.sources[2];
      f.state.onRequest = (e) => {
        if (e.target !== 2) return e.reply();
        e.response.writeHead(200, { "content-type": "application/json" });
        e.response.write('{"choices":[');
        f.timeout.abort(new DOMException("request timed out", "TimeoutError"));
      };
      const run = await f.loom.run();
      assert.equal(run.status, "partial", run.issues.join());
      assert.match(run.issues.join(), /超时|timed out/);
      await f.wait(() => f.calls.some((e) => e.target === 2 && e.status === "interrupted"));
      assert.equal(f.calls.filter((e) => e.target === 2).length, 1);
      const view = await f.loom.overview();
      assert.equal(view.coverage.filter((c) => c.processed === 1).length, 2);
      assert.equal(view.coverage.find((c) => c.source === f.sources[2])?.processed, 0);
      assert.ok(f.calls.some((e) => e.stage === "S2" && e.target === 0));
    }
  );

  await scenario(
    "a budget reached during S1 prevents all later stages from reaching any HTTP service",
    async (f) => {
      f.state.onRequest = (e) => {
        if (e.stage !== "S1") e.reply();
      };
      f.state.onUsage = () => {
        f.state.spent = 5;
      };
      const pending = f.loom.run();
      await f.wait(() => f.calls.length === 3);
      for (const e of f.calls) {
        e.reply();
      }
      const run = await pending;
      assert.equal(run.status, "partial", run.issues.join());
      assert.match(run.issues.join(), /预算/);
      assert.equal(f.calls.length, 3);
      assert.equal(f.usage.length, 3);
      assert.equal((await f.loom.overview()).documents.length, 0);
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
      const run = await f.loom.retry([f.sources[2]]);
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
    "three concurrent S1 queues respect the shared 20-call ceiling, the next run only processes the remainder",
    async (f) => {
      // Each source fills 7 batches (high effort: 12 items/batch => 83+1=84; normal: 16 items/batch => 111+1=112).
      // Total 21 batches across 3 sources compete for the 20-call S1 ceiling.
      const extraCounts = [83, 111, 111];
      for (const [i, path] of f.paths.entries()) {
        await Promise.all(
          Array.from({ length: extraCounts[i]! }, async (_, n) => {
            const file = join(path, String(n) + ".txt");
            await writeFile(file, "noise-" + i);
            const modified = new Date(Date.now() - 90_000);
            await utimes(file, modified, modified);
          })
        );
      }
      f.state.onRequest = (e) => {
        if (e.stage !== "S1" || f.calls.length > 18) return e.reply();
        if (f.calls.length % 3 === 0) for (const item of f.calls.slice(-3)) item.reply();
      };
      let checks = 0;
      const barrier = new EventEmitter();
      f.state.onCheck = async () => {
        if (f.calls.length !== 18 || ++checks <= 3) return;
        // Synchronize the next three asynchronous authorizations before reservation.
        if (checks === 6) barrier.emit("ready");
        else if (checks < 6) await once(barrier, "ready", { signal: AbortSignal.timeout(5_000) });
      };
      const run = await f.loom.run();
      assert.equal(run.status, "partial");
      assert.match(run.issues.join(), /限额|上限/);
      assert.equal(f.calls.filter((c) => c.stage === "S1").length, 20);
      assert.equal(run.calls.filter((c) => c.stage === "S1").length, 20);
      const after = await f.loom.run();
      assert.equal(after.status, "completed", after.issues.join());
      assert.equal(after.calls.filter((c) => c.stage === "S1").length, 1);
      assert.ok((await f.loom.overview()).coverage.every((c) => c.processed === c.blocks && c.blocks >= 84));
    }
  );

  await scenario(
    "profiles sharing one effective HTTP credential serialize despite profile headers and trailing slash",
    async (f) => {
      f.profiles[2].baseUrl = f.profiles[1].baseUrl + "/";
      f.profiles[2].apiKey = " " + f.profiles[1].apiKey + " ";
      const plan = planReaders(f.prefs, f.profiles, f.selection, f.bindings);
      const { readers } = routeReceipt(plan, f.bindings);
      assert.ok(readers);
      let pending = 0,
        peak = 0;
      f.state.onRequest = (e) => {
        if (e.port !== 1) return e.reply();
        peak = Math.max(peak, ++pending);
        setTimeout(() => {
          --pending;
          e.reply();
        }, 40);
      };
      const run = await f.loom.run();
      assert.equal(run.status, "completed", run.issues.join());
      assert.deepEqual(
        f.calls
          .filter((e) => e.port === 1)
          .map((e) => e.model)
          .sort(),
        ["selected-1", "selected-2"]
      );
      assert.equal(peak, 1, "two requests used the same endpoint and bearer credential concurrently");
      assert.equal(readers[f.sources[1]].lane, readers[f.sources[2]].lane);
      assert.notEqual(readers[f.sources[0]].lane, readers[f.sources[1]].lane);
      assert.doesNotMatch(JSON.stringify(readers), /placeholder|127\.0\.0\.1/);
      f.profiles[2].apiKey = "";
      f.profiles[2].headers = { Authorization: "bearer " + f.profiles[1].apiKey };
      const lanes = () =>
        routeReceipt(planReaders(f.prefs, f.profiles, f.selection, f.bindings), f.bindings).readers!;
      assert.equal(lanes()[f.sources[1]].lane, lanes()[f.sources[2]].lane);
      f.profiles[2].headers = { "X-Api-Key": f.profiles[1].apiKey };
      assert.equal(lanes()[f.sources[1]].lane, lanes()[f.sources[2]].lane);
      f.profiles[2].headers = { Authorization: "bearer " + f.profiles[1].apiKey };
      f.profiles[2].apiKey = "another-key";
      assert.notEqual(lanes()[f.sources[1]].lane, lanes()[f.sources[2]].lane);
    }
  );

  await scenario(
    "reasoning and per-source engine identities change independently without persisting credentials",
    async (f) => {
      const plan = () => planReaders(f.prefs, f.profiles, f.selection, f.bindings);
      const original = plan();
      assert.equal(original.models.primary, coreRoute(original.primary, "S2").engine);
      assert.equal(original.models.readers[f.sources[0]], original.models.primary);
      f.profiles[2].apiKey = "new-placeholder-key";
      assert.deepEqual(plan().models, original.models);
      f.selection.readers![1].model = "updated-third";
      const changed = plan();
      assert.notEqual(changed.engine, original.engine);
      assert.equal(changed.models.primary, original.models.primary);
      assert.notEqual(changed.models.readers[f.sources[2]], original.models.readers[f.sources[2]]);
      f.prefs.loomLightThoughtLevel = "high";
      const light = plan();
      assert.equal(light.models.primary, original.models.primary);
      assert.notEqual(light.models.readers[f.sources[1]], original.models.readers[f.sources[1]]);
      assert.equal(light.models.readers[f.sources[2]], changed.models.readers[f.sources[2]]);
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
