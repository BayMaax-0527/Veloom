import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { CoreProgress } from "../packages/shared/src/LoomCoreTypes.js";
import { fixtureModel, replay } from "./fixtures/CoreReplay.js";
import { isolatedRoot, original, owner, page, samples } from "./fixtures/CoreSamples.js";

async function desktop() {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  try {
    return (await import("../apps/desktop/src/DesktopLoom.js")).DesktopLoom;
  } finally {
    hook.deregister();
  }
}
const DesktopLoom = await desktop();

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5500;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), "review did not reach the expected state");
}
function latch() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function open(t: TestContext, bundle: URL) {
  const root = isolatedRoot(t);
  const project = { id: "demo", name: "Demo", path: join(root, "workspace") };
  await mkdir(project.path);
  const rt = {
    dataDir: join(root, "desktop", "veloom-data"),
    cachedPreferences: { loomBackgroundProviderId: "api:offline", loomBackgroundModelId: fixtureModel },
    db: { listProjects: () => [project] },
    configStore: {
      listApiProfiles: async () => [
        {
          id: "offline",
          name: "Synthetic",
          protocol: "openai-compatible",
          baseUrl: "https://mock.example.invalid/v1",
          enabled: true,
          models: [fixtureModel],
          defaultModel: fixtureModel,
          apiKey: "mock",
        },
      ],
      listMailAccounts: async () => [],
      loomSwitches: async () => ({ enabled: true, mailEnabled: true }),
    },
  } as unknown as MainRuntime;
  const loom = new DesktopLoom(rt);
  const changes = { fail: false, hook: async () => {} };
  const runs = new Set<string>(),
    events: CoreProgress[] = [],
    queries: string[] = [],
    inputs: string[] = [];
  const when = new Date(Date.now() - 120000).toISOString();
  const client = new CoreWorkerClient(
    rt.dataDir,
    async ({ query }) => {
      queries.push(query.kind);
      if (query.kind === "pull")
        return page(
          query.binding,
          [original(samples.role, "project.md", { when }), original(samples.dates, "budget.md", { when })],
          query.until
        );
      if (query.kind !== "infer") return;
      inputs.push(query.request.input);
      await changes.hook();
      if (changes.fail) throw Error("HTTP 429");
      return { reported: fixtureModel, text: JSON.stringify(replay(query.request)) };
    },
    ({ progress }) => {
      runs.add(progress.runId);
      events.push(progress);
    },
    (message) => assert.fail(message),
    bundle
  );
  Object.assign(loom, { connection: client });
  t.after(() => loom.close());
  await loom.configure({ ...owner, projectIds: [project.id] }, 0);
  const baseline = await loom.run();
  assert.equal(baseline.status, "completed", baseline.issues.join());
  const view = () => client.call("view");
  const initial = await view();
  const doc = initial.documents.find((d) => d.topic === "北辰试点")!;
  assert.ok(doc && doc.documentRefs?.length);
  const originalRef = doc.documentRefs[0];
  const memory = initial.library!.find((m) => m.id === originalRef.id)!;
  const context = async () => (await view()).documents.find((d) => d.id === doc.id)!;
  const article = async () => (await view()).library!.find((m) => m.id === memory.id)!;
  const idle = () => !loom["pendingRun"] && !loom["reviews"].size && !loom["resolvingReview"];
  function reset() {
    runs.clear();
    events.length = 0;
    queries.length = 0;
    inputs.length = 0;
  }
  function isolated() {
    assert.ok(
      queries.every((q) => q === "check" || q === "infer"),
      queries.join()
    );
    assert.ok(events.every((e) => !["S0", "S1"].includes(e.stage)));
    assert.ok(inputs.every((input) => !input.includes("预算汇总")));
  }
  reset();
  return {
    loom,
    changes,
    runs,
    events,
    inputs,
    view,
    initial,
    doc,
    memory,
    context,
    article,
    idle,
    reset,
    isolated,
  };
}

test("Committed edits run only their own pending checks on the desktop worker", {
  timeout: 30000,
}, async (t) => {
  const outfile = join(isolatedRoot(t), "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile,
  });
  const bundle = pathToFileURL(outfile);

  await t.test(
    "Correction, replay and undo retain the public void contract and check only the changed judgment",
    async (t) => {
      const h = await open(t, bundle);
      const input = {
        requestId: "correct",
        id: h.doc.id,
        revision: h.doc.revision,
        kind: "correction" as const,
        text: "此处确认的是项目负责人。",
      };
      assert.equal(await h.loom.remember(input), undefined);
      await h.loom.remember(input);
      assert.equal((await h.context()).status, "pending");
      await until(h.idle);
      const after = await h.context();
      assert.equal(after.status, "current", h.events.at(-1)?.issues.join());
      assert.equal(h.runs.size, 1);
      await h.loom.remember(input);
      assert.ok(h.idle());
      const saved = after.memory!.find((row) => row.kind === "correction" && row.canUndo)!;
      await h.loom.remember({
        requestId: "undo",
        id: h.doc.id,
        revision: after.revision,
        kind: "undo",
        entry: saved.id,
      });
      await until(h.idle);
      assert.equal((await h.context()).status, "current");
      assert.equal(h.runs.size, 2);
      assert.deepEqual((await h.view()).coverage, h.initial.coverage);
      h.isolated();
    }
  );

  await t.test(
    "Title, no-op and replay do not start checks. A later paragraph edit survives an in-flight review",
    async (t) => {
      const h = await open(t, bundle);
      const base = {
        id: h.memory.id,
        revision: h.memory.revision,
        title: h.memory.title,
        body: h.memory.body,
      };
      const noop = await h.loom.edit({ ...base, requestId: "noop" });
      assert.equal(noop.revision, h.memory.revision);
      const rename = await h.loom.edit({ ...base, requestId: "rename", title: "项目职责" });
      assert.ok(h.idle());
      const held = latch();
      let entered = false;
      h.changes.hook = () => {
        entered = true;
        return held.ready;
      };
      const first = {
        id: base.id,
        revision: rename.revision,
        title: rename.title,
        body: base.body + " 本人已复核。",
        requestId: "first",
      };
      const saved = await h.loom.edit(first);
      assert.ok(!("reviewTargets" in saved));
      assert.deepEqual(await h.loom.edit(first), saved);
      await until(() => entered);
      const next = await h.loom.edit({
        ...first,
        requestId: "next",
        revision: saved.revision,
        body: saved.body + " 请保留原分工。",
      });
      assert.ok(next.body.includes("保留原分工"));
      held.release();
      await until(h.idle);
      assert.equal(h.runs.size, 2);
      assert.equal((await h.context()).status, "current", h.events.at(-1)?.issues.join());
      assert.equal((await h.article()).body, next.body);
      assert.ok(h.inputs.some((text) => text.includes("保留原分工")));
      h.isolated();
    }
  );

  await t.test(
    "A paragraph change during an ordinary run waits for that exact source read and never interrupts it",
    async (t) => {
      const h = await open(t, bundle);
      const held = latch();
      let entered = false;
      h.changes.hook = () => {
        entered = true;
        return held.ready;
      };
      const first = await h.loom.edit({
        id: h.memory.id,
        revision: h.memory.revision,
        title: h.memory.title,
        body: h.memory.body + " 请复核。",
        requestId: "before",
      });
      const running = h.loom.run();
      await until(() => entered);
      try {
        const next = await h.loom.edit({
          id: first.id,
          revision: first.revision,
          title: first.title,
          body: first.body + " 以本人补充为准。",
          requestId: "during",
        });
        assert.equal((await h.article()).body, next.body);
        assert.equal(h.runs.size, 1);
        assert.ok(h.loom["reviews"].get(h.doc.id)?.item.afterRun);
      } finally {
        held.release();
      }
      const result = await running;
      assert.notEqual(result.status, "cancelled");
      const ordinary = result.runId;
      await until(h.idle);
      assert.equal((await h.context()).status, "current", h.events.at(-1)?.issues.join());
      assert.equal(h.runs.size, 2);
      assert.ok(h.events.filter((e) => e.runId !== ordinary).every((e) => !["S0", "S1"].includes(e.stage)));
      assert.ok(h.inputs.some((text) => text.includes("以本人补充为准")));
    }
  );

  await t.test(
    "Explicit retry joins the same job and an unrelated concurrent write gets its own check",
    async (t) => {
      const h = await open(t, bundle);
      const other = h.initial.documents.find((d) => d.id !== h.doc.id)!;
      const input = {
        requestId: "review",
        id: h.doc.id,
        revision: h.doc.revision,
        kind: "correction" as const,
        text: "此处确认的是项目负责人。",
      };
      await h.loom.remember(input);
      const pending = await h.context();
      const waiting = latch();
      let entered = false;
      h.changes.hook = () => {
        entered = true;
        return waiting.ready;
      };
      try {
        await until(() => entered);
        await h.loom.remember({
          ...input,
          id: other.id,
          revision: other.revision,
          requestId: "second",
          text: "此次只核对集团签发。",
        });
        const manual = h.loom.recheck(pending.recheck!);
        assert.equal(manual, h.loom.recheck(pending.recheck!));
        waiting.release();
        const result = await manual;
        assert.equal(result.status, "completed", result.issues.join());
      } finally {
        waiting.release();
      }
      await until(h.idle);
      assert.equal(h.runs.size, 2);
      assert.ok((await h.view()).documents.every((d) => d.status === "current"));
      assert.ok(h.events.every((e) => !["S0", "S1"].includes(e.stage)));
      const current = await h.context();
      await h.loom.remember({
        requestId: "feedback",
        id: current.id,
        revision: current.revision,
        kind: "adopted",
        text: "本人已采用。",
      });
      assert.ok(h.idle());
    }
  );

  await t.test(
    "An exhausted automatic budget blocks dispatch without failing the save or invalidating the manual check",
    async (t) => {
      const h = await open(t, bundle);
      Object.assign(h.loom.rt.cachedPreferences, {
        budget: { dailyLimitUsd: 1, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
      });
      Object.assign(h.loom.rt.db, { getUsageStats: () => ({ totals: { costsByCurrency: { USD: 5 } } }) });
      const saved = await h.loom.edit({
        id: h.memory.id,
        revision: h.memory.revision,
        title: h.memory.title,
        body: h.memory.body + " 预算已达上限。",
        requestId: "budget",
      });
      await until(h.idle);
      assert.equal((await h.article()).body, saved.body);
      assert.equal(h.runs.size, 0);
      const pending = await h.context();
      assert.ok(pending.recheck && pending.status === "pending");
      assert.equal(h.inputs.length, 0);
    }
  );

  await t.test(
    "A failed check preserves the owner's edit, does not retry forever and permits explicit recovery",
    async (t) => {
      const h = await open(t, bundle);
      h.changes.fail = true;
      const saved = await h.loom.edit({
        id: h.memory.id,
        revision: h.memory.revision,
        title: h.memory.title,
        body: h.memory.body + " 请复核记录。",
        requestId: "offline",
      });
      await until(h.idle);
      assert.equal((await h.article()).body, saved.body);
      assert.equal(h.runs.size, 1);
      const pending = await h.context();
      assert.ok(pending.recheck && pending.status === "pending");
      assert.equal(pending.proposals.length, 0);
      h.changes.fail = false;
      const result = await h.loom.recheck(pending.recheck);
      assert.equal(result.status, "completed", result.issues.join());
      h.isolated();
      h.reset();
      await h.loom.edit({
        id: saved.id,
        title: saved.title,
        revision: saved.revision,
        body: saved.body + " 再核对。",
        requestId: "cancel",
      });
      await h.loom.cancel();
      assert.ok(h.idle());
      assert.equal(h.runs.size, 0);
    }
  );
});
