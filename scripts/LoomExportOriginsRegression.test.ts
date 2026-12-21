import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, rename, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import {
  openOfficeWriteApproval,
  queryDesktopLoom,
} from "../packages/workspace-mcp/src/OfficeWriteApproval.js";
import {
  exportFolder,
  exportSubdir,
  writeExportBinary,
  writeMarkdown,
} from "../apps/desktop/src/CoreExportFiles.js";
import {
  exportOrigin,
  exportOrigins,
  maxExportOrigins,
  recordExportOrigin,
  retainExportOrigin,
} from "../apps/desktop/src/CoreExportOrigins.js";
import {
  projectBinding,
  projectSignals,
  readProject,
  verifyWorkspaceVersion,
} from "../apps/desktop/src/CoreSources.js";
import { verifyFileSource } from "../apps/desktop/src/CoreDeliveryFile.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { hash, type Original, type ReadIndex } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { makeSnapshot, parseSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { exportMarkdown, exportPrefix } from "../packages/shared/src/LoomExport.js";
import { isolatedRoot, owner, samples } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";

const signal = new AbortController().signal;

test("D only the actual local export is excluded before reads, cache reuse, signals and version checks", async (t) => {
  const project = { id: "test", name: "项目", path: isolatedRoot(t) };
  const binding = await projectBinding(project);
  const root = isolatedRoot(t);
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  const initial = makeSnapshot(db);
  const index = new Set(exportOrigins(db));
  const original = "独立原件.md";
  const markdown = exportMarkdown({ title: "保留正文", body: "项目材料\n\n包含原始空行。" });
  await writeFile(join(project.path, original), markdown);
  const at = () => new Date(Date.now() + 1000).toISOString();
  const hints = () => projectSignals(binding, project, at(), signal, "", false, index);
  const baseline = await hints();
  assert.equal(baseline.changes.length, 1);
  const list = async (origins: ReadonlySet<string>, known: ReadIndex = []) => {
    const items: Original[] = [],
      unchanged: string[] = [];
    for await (const page of readProject(binding, project, at(), signal, known, "", false, origins)) {
      assert.equal(page.complete, true);
      assert.deepEqual(page.gaps, []);
      items.push(...page.items);
      unchanged.push(...(page.unchanged ?? []));
    }
    return { items, unchanged };
  };
  const result = await writeMarkdown(
    await exportFolder(project.path),
    "保留正文",
    markdown,
    () => true,
    async (digest) => {
      recordExportOrigin(db, digest);
      retainExportOrigin(index, digest);
    }
  );
  assert.equal(result.status, "written");
  const file = join(project.path, result.file);
  assert.deepEqual((await readdir(project.path)).sort(), [original, result.file].sort());
  assert.equal(await readFile(file, "utf8"), markdown);
  const digest = exportOrigin(await lstat(file));
  assert.deepEqual(exportOrigins(db), [digest]);
  assert.deepEqual(initial, makeSnapshot(db), "the device-local exclusion cannot travel in a backup");
  assert.deepEqual(
    (await list(index)).items.map((o) => o.object),
    [original]
  );
  assert.deepEqual(await hints(), baseline);

  const sub = join(project.path, "另一个目录");
  await mkdir(sub);
  let current = file;
  const check = async (name: string, content?: string) => {
    const next = join(sub, name);
    if (current !== next) await rename(current, next);
    current = next;
    if (content) await writeFile(current, content);
    assert.equal(exportOrigin(await lstat(current)), digest);
    // An otherwise authorized reader without this device's exclusion sees both objects.
    const raw = (await list(new Set())).items;
    assert.equal(raw.length, 2);
    const known = raw.map((o) => ({ id: o.object, object: o.object, version: o.version, stamp: o.stamp }));
    const byVersion = (o: Original) =>
      verifyWorkspaceVersion(project, binding.source, o.object, o.version, "work", "", false, index);
    const copy = raw.find((o) => o.object !== original)!;
    assert.equal(copy.text, content ?? markdown);
    assert.equal(await byVersion(copy), false);
    assert.equal(await byVersion(raw.find((o) => o.object === original)!), true);
    const ctx = { project, binding, office: false, excludedRoot: "", exportOrigins: index };
    await assert.rejects(verifyFileSource(ctx, { ...copy, source: binding.source }), /文件/);
    assert.deepEqual(
      (await list(index)).items.map((o) => o.object),
      [original]
    );
    assert.deepEqual(await list(index, known), { items: [], unchanged: [original] });
    assert.deepEqual(await hints(), baseline);
  };
  await check("改名.md");
  await check("改名.md", "本地原位改正文");
  await check(exportPrefix + "保留正文.txt", "修改后缀和正文");
  // A new file occupying a formerly excluded path is a legitimate independent source.
  const former = current;
  await rename(current, join(sub, "导出文件.rst"));
  await writeFile(former, "修改后缀和正文");
  assert.notEqual(exportOrigin(await lstat(former)), digest);
  assert.deepEqual(
    (await list(index)).items.map((o) => o.object).sort(),
    [original, join("另一个目录", exportPrefix + "保留正文.txt")].sort()
  );
  assert.equal((await hints()).changes.length, 2);
});

test("D replacing an enumerated original with an export cannot silently certify a complete page", async (t) => {
  const project = { id: "test", name: "项目", path: isolatedRoot(t) };
  const binding = await projectBinding(project);
  const index = new Set<string>();
  const output = await writeMarkdown(
    await exportFolder(project.path),
    "导出",
    "不读此文",
    () => true,
    async (digest) => retainExportOrigin(index, digest)
  );
  assert.equal(output.status, "written");
  const victim = join(project.path, "指定原件.md");
  await writeFile(victim, "旧原件");
  const earlier = new Date(Date.now() - 60000);
  await utimes(victim, earlier, earlier);
  for (let n = 0; n < 16; n++) await writeFile(join(project.path, n + ".md"), "内容");
  const stream = readProject(
    binding,
    project,
    new Date(Date.now() + 1000).toISOString(),
    signal,
    [],
    "",
    false,
    index
  );
  const first = await stream.next();
  assert.ok(!first.done && first.value.next && first.value.items.length === 16);
  await rename(victim, join(project.path, ".保留原件"));
  await rename(join(project.path, output.file), victim);
  const last = await stream.next();
  assert.ok(!last.done && !last.value.next);
  assert.deepEqual(last.value.items, []);
  assert.equal(last.value.complete, false);
  assert.match(last.value.gaps.join(), /指定原件.*变化/);
  await stream.return(undefined);
});

test("D failed or revoked registration writes no document bytes, and a concurrent replacement survives", async (t) => {
  const root = isolatedRoot(t);
  const folder = await exportFolder(root);
  const published = (name: string) => join(root, exportPrefix + name + ".md");
  for (const reason of ["unavailable", "changed"] as const) {
    let allowed = true;
    let during: number | undefined;
    const result = await writeMarkdown(
      folder,
      reason,
      "不可交付的正文",
      () => allowed,
      async () => {
        during = (await lstat(published(reason))).size;
        if (reason === "unavailable") throw new Error("私有数据库路径");
        allowed = false;
      }
    );
    assert.equal(during, 0);
    assert.equal(result.status, "failed");
    assert.equal(result.issue, reason);
    assert.deepEqual(await readdir(root), []);
    assert.doesNotMatch(JSON.stringify(result), /私有|正文/);
  }
  const target = published("测试");
  const moved = join(root, "被移动的空文件.md");
  const changed = await writeMarkdown(
    folder,
    "测试",
    "未批准",
    () => true,
    async () => {
      await rename(target, moved);
      await writeFile(target, "另一个写者");
    }
  );
  assert.equal(changed.status, "failed");
  assert.equal(changed.issue, "unverified");
  assert.equal(await readFile(target, "utf8"), "另一个写者");
  assert.equal(await readFile(moved, "utf8"), "");
});

test("D bounded opaque origins distinguish inode reuse, reject bad keys, and survive restart without touching grants", (t) => {
  const root = isolatedRoot(t);
  const db = new CoreDatabase(root);
  const first = exportOrigin({ dev: 1, ino: 42, birthtimeMs: 10 });
  const last = exportOrigin({ dev: 1, ino: 42, birthtimeMs: 20 });
  assert.notEqual(first, last);
  const index = new Set<string>();
  try {
    const auth = db.auth;
    const snapshot = makeSnapshot(db);
    assert.throws(() => recordExportOrigin(db, "private/path.md"), /标识/);
    assert.throws(() => recordExportOrigin(db, "a".repeat(65)), /标识/);
    assert.deepEqual(exportOrigins(db), []);
    recordExportOrigin(db, first);
    retainExportOrigin(index, first);
    db.tx(() => {
      for (let n = 1; n < maxExportOrigins; n++) {
        const digest = hash("seed", n);
        db.set("export:v1:" + digest, true);
        retainExportOrigin(index, digest);
      }
    });
    recordExportOrigin(db, last);
    recordExportOrigin(db, last);
    retainExportOrigin(index, last);
    retainExportOrigin(index, last);
    assert.equal(index.size, maxExportOrigins);
    assert.ok(!index.has(first) && index.has(last));
    assert.deepEqual(exportOrigins(db), [...index]);
    const rows = db.sql.prepare("SELECT id,value FROM meta WHERE id GLOB 'export:*'").all();
    assert.equal(rows.length, maxExportOrigins);
    assert.ok(rows.every((r) => /^export:v1:[a-f0-9]{64}$/.test(String(r.id)) && r.value === "true"));
    assert.deepEqual(db.auth, auth);
    assert.deepEqual(makeSnapshot(db), snapshot);
  } finally {
    db.close();
  }
  const restart = new CoreDatabase(root);
  try {
    assert.deepEqual(exportOrigins(restart), [...index]);
  } finally {
    restart.close();
  }
});

// Build the real client and worker side by side in a disposable directory, so its
// import.meta.url lookup never needs to write generated files into the source tree.
async function desktop(root: string) {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const entry = (name: string) =>
    fileURLToPath(new URL("../apps/desktop/src/" + name + ".ts", import.meta.url));
  const client = join(root, "CoreWorkerClient.mjs");
  await Promise.all([
    build({
      entryPoints: [entry("CoreWorkerClient")],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: client,
    }),
    build({
      entryPoints: [entry("CoreWorker")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: join(root, "CoreWorker.cjs"),
    }),
  ]);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "electron") return { shortCircuit: true, url: api };
      if (name === "./CoreWorkerClient.js") return { shortCircuit: true, url: pathToFileURL(client).href };
      return next(name, context);
    },
  });
  try {
    const { DesktopLoom } = await import("../apps/desktop/src/DesktopLoom.js");
    const { net, dialog } = (await import(api)) as {
      net: { fetch: typeof fetch };
      dialog: Record<string, unknown>;
    };
    return { DesktopLoom, net, dialog };
  } finally {
    hooks.deregister();
  }
}

test("D desktop single writer reloads exclusions before scanning, with no changes to credentials or exported state", async (t) => {
  const root = isolatedRoot(t);
  const { DesktopLoom, net, dialog } = await desktop(root);
  const project = { id: "demo", name: "测试工作区", path: join(root, "workspace") };
  await mkdir(project.path);
  const path = join(project.path, "原始记录.md");
  const earlier = new Date(Date.now() - 60000);
  await writeFile(path, samples.role);
  await utimes(path, earlier, earlier);
  const profile = {
    id: "fixture",
    protocol: "openai-compatible",
    name: "仅本机",
    enabled: true,
    apiKey: "isolated-secret",
    baseUrl: "https://mock.example.test/v1",
    defaultModel: fixtureModel,
    models: [fixtureModel],
    headers: {},
  };
  const prefs = {
    loomBackgroundProviderId: "api:fixture",
    loomBackgroundModelId: fixtureModel,
    budget: { dailyLimitUsd: 5, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
  };
  const config = structuredClone({ profile, prefs });
  let optedIn = true;
  const rt = {
    dataDir: join(root, "app", "veloom-data"),
    cachedPreferences: prefs,
    isQuitting: false,
    mainWindow: {
      isVisible: () => true,
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, mainFrame: {}, send() {} },
    },
    db: {
      listProjects: () => [project],
      getSession: () => ({ projectId: project.id, loomReferenceEnabled: optedIn }),
      getUsageStats: () => ({ totals: { costsByCurrency: { USD: 0 } } }),
      recordUsageEvent() {},
    },
    configStore: {
      listApiProfiles: async () => [profile],
      listMailAccounts: async () => [],
      loomSwitches: async () => ({
        enabled: true,
        mailEnabled: false,
        calendarEnabled: false,
        excludedRoot: "",
      }),
    },
  } as unknown as MainRuntime;
  const requests: string[] = [];
  net.fetch = async (_url, init) => {
    const data = JSON.parse(String(init?.body));
    const input: string = data.messages[1].content;
    const material = JSON.parse(input).context.materials[0];
    const answer = {
      memoryOps: [
        {
          factKind: "decision",
          topicKey: "分工",
          narrative: material.text,
          citations: [{ originalId: material.id }],
        },
      ],
      workOps: [],
    };
    requests.push(input);
    return Response.json({
      model: fixtureModel,
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }],
    });
  };
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project.path] });
  dialog.showMessageBox = async () => ({ response: 1 });

  let loom = new DesktopLoom(rt);
  try {
    await loom.start(true);
    const selection = { ...owner, projectIds: [project.id] };
    await loom.configure(selection, (await loom.overview()).options.revision);
    const first = await loom.run();
    assert.equal(first.status, "completed", first.issues.join());
    const before = await loom.overview();
    assert.equal(before.coverage[0].received, 1);
    const memory = (await loom.snapshot()).data.lite as {
      data: { narrative_facts: { narrative: string }[] };
    };
    const doc = { title: "分工", body: memory.data.narrative_facts[0].narrative };
    assert.match(doc.body, /张总/);
    const backup = await loom.snapshot();
    const calls = requests.length;
    assert.ok(calls > 0);
    const item = await writeMarkdown(
      await exportFolder(project.path),
      doc.title,
      exportMarkdown(doc),
      () => true,
      loom["recordOrigin"]
    );
    assert.equal(item.status, "written");
    const exported = join(project.path, item.file);
    assert.equal(await readFile(exported, "utf8"), exportMarkdown(doc));
    const digest = exportOrigin(await lstat(exported));
    const moved = join(project.path, "独立工作文档.txt");
    await rename(exported, moved);
    await writeFile(moved, samples.newRole);
    assert.equal(exportOrigin(await lstat(moved)), digest);
    // The host timestamps every backup. Verify both digests and compare every
    // stored field after accounting for that single, independently checked time.
    const after = parseSnapshot(await loom.snapshot());
    const prior = parseSnapshot(backup);
    assert.ok(
      prior.data.takenAt &&
        after.data.takenAt &&
        Date.parse(after.data.takenAt) >= Date.parse(prior.data.takenAt)
    );
    const data = { ...prior.data, takenAt: after.data.takenAt };
    assert.deepEqual(after, { data, digest: hash(data) });
    for (const restart of [false, true]) {
      if (restart) {
        await loom.close();
        const db = new CoreDatabase(rt.dataDir);
        try {
          assert.deepEqual(exportOrigins(db), [digest]);
        } finally {
          db.close();
        }
        loom = new DesktopLoom(rt);
        await loom.start(true);
      }
      const progress = await loom.run();
      assert.equal(progress.status, "completed", progress.issues.join());
      const view = await loom.overview();
      assert.equal(view.coverage[0].received, 1);
      assert.equal(view.documents.length, 0);
      const current = (await loom.snapshot()).data.lite as typeof memory;
      assert.deepEqual(current.data.narrative_facts, memory.data.narrative_facts);
      assert.deepEqual(view.options, before.options);
      assert.equal(requests.length, calls);
      assert.ok(!JSON.stringify([view, requests, await loom.snapshot()]).includes(digest));
      assert.doesNotMatch(JSON.stringify([view, requests]), /isolated-secret|李总|独立工作文档/);
      assert.deepEqual({ profile, prefs }, config);
    }
    const bridge = await openOfficeWriteApproval(
      async () => false,
      undefined,
      (name, query) => loom.loomTool(project.id, "session", name, query)
    );
    try {
      const ask = (name: string, query: string) => queryDesktopLoom(bridge.endpoint, name, query);
      assert.match(await ask("veloom_loom_search", "张总"), /张总/);
      await assert.rejects(loom.loomTool("other", "session", "veloom_loom_search", "分工"), /授权/);
      await assert.rejects(loom.loomTool(project.id, undefined, "veloom_loom_watch", "交接"), /前台/);
      optedIn = false;
      await assert.rejects(ask("veloom_loom_search", "分工"), /未获准/);
      optedIn = true;
      await ask("veloom_loom_watch", "交接变更");
      assert.match(await ask("veloom_loom_work", "交接变更"), /standing_watch/);
    } finally {
      await bridge.close();
    }
    const invalidBackup = structuredClone(backup);
    invalidBackup.data.lite!.digest = "bad";
    invalidBackup.digest = hash(invalidBackup.data);
    await assert.rejects(loom.restore(invalidBackup), /备份/);
    assert.deepEqual((await loom.overview()).options.selection.projectIds, [project.id]);
    await loom.restore(backup);
    assert.deepEqual((await loom.overview()).options.selection.projectIds, []);
    const local = await loom.lite({ op: "chat", text: "张总" });
    assert.ok(local.cards.some((c) => c.title === "本机记忆"));
    assert.equal(requests.length, calls);
    await loom.close();
    const invalid = new CoreDatabase(rt.dataDir);
    try {
      invalid.set("export:v1:invalid", true);
    } finally {
      invalid.close();
    }
    loom = new DesktopLoom(rt);
    await assert.rejects(loom.start(true), /标识/);
    await assert.rejects(loom.overview(), /标识/);
    await assert.rejects(loom.run(), /标识/);
    assert.equal(requests.length, calls);
  } finally {
    await loom.close();
  }
});

test("B4-02 writeExportBinary and exportSubdir register anti-reflow origins for Markdown, binary documents, and sibling chart PNGs without overwriting", async (t) => {
  const project = { id: "bin-exp", name: "二进制导出验证", path: isolatedRoot(t) };
  const binding = await projectBinding(project);
  const db = new CoreDatabase(isolatedRoot(t));
  t.after(() => db.close());
  const index = new Set(exportOrigins(db));
  const record = async (digest: string) => {
    recordExportOrigin(db, digest);
    retainExportOrigin(index, digest);
  };

  const rootDir = await exportFolder(project.path);
  const sub = await exportSubdir(rootDir, "季度图表_assets");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const pngRes = await writeExportBinary(
    sub.dir,
    { title: "chart-1", ext: ".png", bytes: pngBytes, includePrefix: false },
    () => true,
    record
  );
  assert.equal(pngRes.status, "written");
  const md1 = await writeExportBinary(
    rootDir,
    {
      title: "季度简报",
      ext: ".md",
      bytes: Buffer.from(`# 季度简报\n\n![图表](./${sub.subdirName}/${pngRes.file})\n`, "utf8"),
      includePrefix: true,
    },
    () => true,
    record
  );
  assert.equal(md1.status, "written");
  const md2 = await writeExportBinary(
    rootDir,
    {
      title: "季度简报",
      ext: ".md",
      bytes: Buffer.from("# 季度简报（第二份）\n", "utf8"),
      includePrefix: true,
    },
    () => true,
    record
  );
  assert.equal(md2.status, "written");
  assert.notEqual(md1.file, md2.file, "duplicate title must not overwrite existing export");
  assert.match(md2.file, /（2）\.md$/);

  const pngDigest = exportOrigin(await lstat(join(project.path, sub.subdirName, pngRes.file)));
  const md1Digest = exportOrigin(await lstat(join(project.path, md1.file)));
  const md2Digest = exportOrigin(await lstat(join(project.path, md2.file)));
  assert.equal(exportOrigins(db).length, 3);
  assert.ok(index.has(pngDigest) && index.has(md1Digest) && index.has(md2Digest));

  // Even if renamed inside project, readProject must exclude all exported files and assets
  await rename(join(project.path, md1.file), join(project.path, "改名后的简报.md"));
  const items: string[] = [];
  for await (const page of readProject(
    binding,
    project,
    new Date(Date.now() + 1000).toISOString(),
    signal,
    [],
    "",
    false,
    index
  )) {
    items.push(...page.items.map((item) => item.object));
  }
  assert.deepEqual(items, []);
});
