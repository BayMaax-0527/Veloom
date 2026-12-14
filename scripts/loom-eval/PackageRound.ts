/**
 * Run on Apple Silicon, in the same checkout used to build the local development package:
 * node_modules/.bin/tsx scripts/loom-eval/PackageRound.ts --app "$OUTPUT/Veloom 脉络开发版（未公证）.app"
 * No user profile, network provider, native file picker or system service is needed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import JSZip from "jszip";
import { restoreSanitizedBackupBuffer } from "../../apps/desktop/src/BackupArchive.js";
import { CoreWorkerClient } from "../../apps/desktop/src/CoreWorkerClient.js";
import { parseSnapshot } from "../../packages/context-loom/src/core/Snapshot.js";
import type { CoreState } from "../../packages/shared/src/LoomCoreTypes.js";
import { samples } from "../fixtures/CoreSamples.js";
import { type Call, withPackage } from "./PackageBrowser.js";
import { type Fixture, withFixture } from "./PackageFixture.js";

const note = "本人备注：复核前暂缓汇总。";
const guide = "说明书.md";

async function seed(call: Call, path: string) {
  const files: [string, string, number?][] = [
    ["名册.md", samples.roster],
    ["纪要.md", samples.meeting],
    [guide, samples.guide],
    ["营收.md", samples.sales],
    ["上季.md", samples.last, 12],
    ["过期.md", samples.other, 31],
  ];
  for (const [file, content, days] of files) {
    const absolute = join(path, file);
    assert.ok((await call("files.createText", absolute, path, content)).ok);
    assert.equal(realpathSync(absolute), absolute);
    if (days) {
      const old = new Date(Date.now() - days * 86400000);
      utimesSync(absolute, old, old);
    }
  }
}

function document(state: CoreState, topic: string, period = "2026年四季度") {
  const found = state.documents.filter((d) => d.topic === topic && d.period === period);
  assert.equal(found.length, 1, topic + " 应唯一");
  return found[0];
}

async function run(call: Call, mock: Fixture, label: string, full: number, overview = 0) {
  const offset = mock.depths.length;
  const turn = mock.calls.length;
  const progress = await call("run");
  const depths = mock.depths.slice(offset);
  const calls = mock.calls.slice(turn);
  const state = await call("overview");
  console.log(
    JSON.stringify({
      label,
      status: progress.status,
      issues: progress.issues.length,
      calls,
      depths,
      coverage: state.coverage.map((c) => [c.category, c.status, c.processed]),
      documents: state.documents.length,
    })
  );
  assert.equal(progress.status, "completed");
  assert.deepEqual(progress.issues, []);
  assert.deepEqual(depths.sort(), [...Array(full).fill("full"), ...Array(overview).fill("overview")]);
  assert.equal(calls.includes("S1"), !!(full + overview));
  if (label === "idle") assert.deepEqual(calls, [], "静止轮应复用已有分析");
  assert.deepEqual(state.coverage.map((c) => c.category).sort(), ["mail", "sent", "workspace"]);
  assert.ok(state.coverage.every((c) => c.status === "complete" && !c.gaps.length));
  assert.equal(state.documents.length, 4);
  return state;
}

async function checkFirst(call: Call, state: CoreState, path: string) {
  const talent = document(state, "人才盘点");
  assert.match(talent.body, /正式12人.*候补3人/);
  assert.deepEqual(
    talent.proposals.map((p) => p.kind),
    ["decision"]
  );
  assert.equal(talent.proposals[0].options.length, 2);
  assert.equal(document(state, "人才盘点", "2026年三季度").proposals.length, 0);
  assert.ok(!talent.evidence.some((ref) => ref.quote.includes("会议室")));
  assert.equal(new Set(talent.evidence.map((ref) => ref.origin)).size, 3);
  for (const ref of talent.evidence) {
    const raw = await call("inspect", talent.id, ref.id);
    assert.equal(raw.content.slice(raw.start, raw.end), ref.quote);
  }
  const pilot = document(state, "北辰试点");
  assert.match(pilot.body, /40人.*60人/);
  assert.deepEqual(
    pilot.proposals.map((p) => [p.kind, p.state]),
    [["patch", "preview"]]
  );
  assert.ok((await call("checkPreview", pilot.id, pilot.revision, pilot.proposals[0].id)).valid);
  assert.equal(readFileSync(join(path, guide), "utf8"), samples.guide);
  console.log(
    JSON.stringify({ verifiedQuotes: talent.evidence.length, decisionOptions: 2, readOnlyPreview: true })
  );
}

async function history(call: Call, state: CoreState) {
  const sales = document(state, "营收复核");
  assert.ok(sales.body.includes(note));
  assert.ok(
    (await call("history", sales.id)).some((rev) => rev.author === "human" && rev.body.includes(note))
  );
  return sales;
}

async function checkUpdated(call: Call, state: CoreState) {
  const sales = await history(call, state);
  assert.ok(sales.links.some((link) => link.relation === "correction"));
  assert.match(sales.body, /更正为980万元/);
  assert.match(sales.body, /1200万元 − 980万元 = 220万元/);
  assert.match(sales.body, /120万元 − 98万元 = 22万元/);
  const talent = document(state, "人才盘点");
  assert.equal(talent.proposals.length, 0);
  assert.match(talent.body, /本人已答复/);
}

async function backup(call: Call, data: string, mock: Fixture) {
  const saved = await call("settings.runAutoBackupNow");
  assert.ok(saved.ok && saved.savedPath && !saved.notice, "完整备份失败");
  assert.equal(dirname(saved.savedPath), join(data, "auto-backups"));
  assert.equal(realpathSync(saved.savedPath), saved.savedPath);
  const bytes = readFileSync(saved.savedPath);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
  assert.equal(manifest.schema, "veloom-backup-v2");
  assert.equal(manifest.sanitized, true);
  assert.equal(manifest.fileCount, saved.fileCount);
  for (const item of Object.values(zip.files))
    if (!item.dir) {
      assert.doesNotMatch(item.name, /sqlite|keychain/i);
      mock.checkSecrets(await item.async("string"));
    }
  const snapshot = parseSnapshot(JSON.parse(await zip.file("state/matters.json")!.async("string")));
  assert.equal(snapshot.data.entries.length, 4);
  assert.ok(
    snapshot.data.entries.some((e) => e.history.some((h) => h.author === "human" && h.body.includes(note)))
  );
  console.log(
    JSON.stringify({
      autoBackupFiles: saved.fileCount,
      entries: snapshot.data.entries.length,
      crcAndDigest: true,
      syntheticSecretsAbsent: true,
    })
  );
  return bytes;
}

// Exercise the production archive reader with the packaged worker, offline, in an unused profile.
// The interactive restore dialog is deliberately excluded. Do not restore over a running desktop.
async function recover(dataDir: string, worker: string, bytes: Buffer) {
  mkdirSync(dataDir, { mode: 0o700 });
  const faults: string[] = [];
  const client = new CoreWorkerClient(
    dataDir,
    async () => assert.fail("恢复不应读取来源"),
    () => {},
    (message) => faults.push(message),
    pathToFileURL(worker)
  );
  try {
    const core = {
      snapshot: () => client.call("backup"),
      restore: (s: ReturnType<typeof parseSnapshot>) => client.call("restore", s),
    };
    const restore = (zipBuffer: Buffer) => restoreSanitizedBackupBuffer({ dataDir, zipBuffer, core });
    const bad = await restore(bytes.subarray(0, bytes.length >> 1));
    assert.ok(!bad.ok && bad.restoredFiles === 0);
    assert.equal((await client.call("auth")).revision, 0);
    assert.ok(!existsSync(join(dataDir, "veloom.sqlite")));
    const good = await restore(bytes);
    assert.ok(good.ok && good.notice?.includes("已恢复备份中的记忆"));
    assert.equal((await client.call("auth")).bindings.length, 0);
    const restored = await client.call("view");
    assert.equal(restored.documents.length, 4);
    assert.ok(restored.documents.every((d) => d.status === "history" && !d.proposals.length));
    assert.ok(
      restored.library?.length && restored.library.every((d) => d.archivedAt && d.status === "history")
    );
    assert.equal(restored.actions.length, 0);
    assert.equal((await client.call("backup")).data.archivedEntries?.length, 4);
    assert.equal(faults.length, 0);
    console.log(
      JSON.stringify({
        corruptArchiveRejected: true,
        restoredFiles: good.restoredFiles,
        historical: 4,
        restoredGrants: 0,
      })
    );
  } finally {
    await client.close();
  }
}

async function round(path: string) {
  await withPackage(path, (desktop) =>
    withFixture(async (mock) => {
      const data = desktop.data("Profile");
      const projectPath = join(data, "personal-workspace");
      const project = await desktop.launch("Profile", async (call) => {
        const initial = await call("overview");
        assert.ok(!initial.options.enabled && !initial.options.mail.length && !initial.documents.length);
        const project = await call("projects.ensureDefault");
        assert.equal(project.path, projectPath);
        assert.equal(realpathSync(project.path), projectPath);
        await seed(call, project.path);
        await mock.configure(call, project.id);
        const state = await run(call, mock, "first", 6, 1);
        assert.deepEqual([...new Set(mock.calls)].sort(), ["S1", "S2", "S3", "S4"]);
        await checkFirst(call, state, projectPath);
        const sales = document(state, "营收复核");
        const edit = await call("edit", {
          id: sales.id,
          revision: sales.revision,
          requestId: randomUUID(),
          title: sales.title,
          body: sales.body + "\n\n" + note,
        });
        assert.equal(edit.revision, sales.revision + 1);
        assert.equal(edit.author, "human");
        return project;
      });
      const bytes = await desktop.launch("Profile", async (call) => {
        const cold = await call("overview");
        assert.deepEqual(cold.options.selection.projectIds, [project.id]);
        assert.ok(!cold.options.scopeIssue && !cold.options.unavailable);
        await history(call, cold);
        await history(call, await run(call, mock, "after-human-edit", 0));
        await history(call, await run(call, mock, "idle", 0));
        assert.ok(
          (await call("files.createText", join(project.path, "更正.md"), project.path, samples.correction)).ok
        );
        mock.answer();
        await checkUpdated(call, await run(call, mock, "incremental", 2));
        return backup(call, data, mock);
      });
      await recover(desktop.data("Recovery"), desktop.worker, bytes);
      await desktop.launch("Recovery", async (call) => {
        const cold = await call("overview");
        assert.equal(cold.documents.length, 0);
        assert.deepEqual(cold.options.selection.projectIds, []);
        assert.deepEqual(cold.options.selection.mailIds, []);
        assert.equal((await call("projects.ensureDefault")).path, project.path);
        await mock.configure(call, project.id);
        assert.equal((await call("overview")).documents.length, 0);
        await checkUpdated(call, await run(call, mock, "revalidated", 8, 1));
        assert.equal(readFileSync(join(project.path, guide), "utf8"), samples.guide);
        console.log(
          JSON.stringify({
            reauthorized: true,
            humanEditRetained: true,
            correctionVerified: true,
            replySuppressed: true,
          })
        );
      });
    })
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== "--app") {
    throw new Error("请只传 --app 和本次本机打包生成的开发版 .app 绝对路径");
  }
  await round(process.argv[3]);
}
