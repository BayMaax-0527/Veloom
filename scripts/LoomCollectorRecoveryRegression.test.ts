import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { migrateLegacyChatReceipts } from "../packages/context-loom/src/ChatRevisions.js";
import { collectWorkspaceFileDeltas, LoomKernel, runCoalaFastCycle, type LoomPhaseRunner } from "../packages/context-loom/src/Index.js";
import { createDefaultMindMap } from "../packages/shared/src/Mindmap.js";
import type { LoomSenseDeltaItem } from "../packages/shared/src/LoomTypes.js";

const noop: LoomPhaseRunner = async () => ({ summaryText: "", toolCallsExecuted: 0 });

test("chat receipts follow amended and compacted messages and suppress copied fork history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-chat-revision-"));
  const db = new VeloomDatabase(join(root, "app.sqlite"));
  const project = db.upsertProject("交付", root);
  const kernel = new LoomKernel({ dataRoot: root, projectId: project.id });
  t.after(() => { kernel.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const source = db.createSession(project.id, "codex", "历史");
  db.updateSessionConfig(source.id, { loomReferenceEnabled: true });
  const add = (sessionId: string, role: "user" | "assistant", content: string) =>
    db.addMessage({ sessionId, role, content, providerId: "codex" });
  for (let i = 0; i < 5; i++) {
    add(source.id, "user", "原始问题 " + i);
    add(source.id, "assistant", "原始回复 " + i);
  }
  const cycle = (...ids: string[]) => runCoalaFastCycle({
    kernel, runner: noop, triggerSource: "post_chat", projectRoot: root,
    chatSessions: ids.map((id) => ({ sessionId: id, sessionTitle: db.getSession(id)!.title, messages: db.listMessages(id) })),
  });
  const first = await cycle(source.id);
  assert.equal(first.recordedEvidenceIds.length, 1);
  const initial = db.listMessages(source.id);
  const fork = db.forkSessionFromMessage(source.id, initial.at(-1)!.id);
  assert.equal((await cycle(fork.id)).skippedZeroToken, true);
  const nested = db.forkSessionFromMessage(fork.id, db.listMessages(fork.id).at(-1)!.id);
  assert.equal((await cycle(nested.id)).skippedZeroToken, true);
  add(fork.id, "user", "分支特有的补充");
  const branchInput = kernel.readEvidence((await cycle(fork.id, source.id)).recordedEvidenceIds);
  assert.equal(branchInput.length, 1);
  assert.match(branchInput[0]!.excerpt, /分支特有的补充/);
  assert.doesNotMatch(branchInput[0]!.excerpt, /原始问题/);
  db.replaceTurnFrom({
    expectedIds: initial.map((m) => m.id), fromIndex: 8,
    user: { sessionId: source.id, role: "user", content: "改到星期五", providerId: "codex" },
    assistant: { sessionId: source.id, role: "assistant", content: "按更正验收", providerId: "codex" },
  });
  assert.equal(db.listMessages(source.id).length, initial.length);
  const revised = kernel.readEvidence((await cycle(source.id)).recordedEvidenceIds);
  assert.equal(revised.length, 1);
  assert.match(revised[0]!.excerpt, /改到星期五/);
  assert.doesNotMatch(revised[0]!.excerpt, /原始问题/);
  db.replaceSessionMessagesWithCompaction(source.id, "压缩摘要", 4);
  add(source.id, "user", "压缩后的新期限");
  add(source.id, "assistant", "按新期限提交");
  assert.ok(db.listMessages(source.id).length < initial.length);
  const compacted = kernel.readEvidence((await cycle(source.id)).recordedEvidenceIds);
  assert.equal(compacted.length, 1);
  assert.match(compacted[0]!.excerpt, /压缩后的新期限/);
  assert.doesNotMatch(compacted[0]!.excerpt, /压缩摘要|原始回复|改到星期五/);
  assert.equal((await cycle(source.id, fork.id, nested.id)).skippedZeroToken, true);
});

test("isolated legacy chat deduplication upgrades a numeric cursor before the first scan of a new fork", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-legacy-cursor-"));
  const db = new VeloomDatabase(join(root, "app.sqlite"));
  const project = db.upsertProject("旧库", root);
  const kernel = new LoomKernel({ dataRoot: root, projectId: project.id });
  t.after(() => { kernel.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const source = db.createSession(project.id, "codex");
  const old = db.addMessage({ sessionId: source.id, role: "user", content: "升级前已蒸馏", providerId: null });
  kernel.setIngestCursor("chat_session:" + source.id, "1");
  migrateLegacyChatReceipts(kernel, id => db.listMessages(id));
  const fork = db.forkSessionFromMessage(source.id, old.id);
  const cycle = () => runCoalaFastCycle({
    kernel, runner: noop, triggerSource: "post_chat", projectRoot: root,
    chatSessions: [{ sessionId: fork.id, sessionTitle: fork.title, messages: db.listMessages(fork.id) }],
  });
  assert.equal((await cycle()).skippedZeroToken, true);
  db.addMessage({ sessionId: fork.id, role: "assistant", content: "升级后新回复", providerId: "codex" });
  const [newReceipt] = kernel.readEvidence((await cycle()).recordedEvidenceIds);
  assert.match(newReceipt!.excerpt, /升级后新回复/);
  assert.doesNotMatch(newReceipt!.excerpt, /升级前已蒸馏/);
});

test("long document changes reach the model excerpt; native mind map and Excel are read by content", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-workspace-deltas-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const kernel = new LoomKernel({ dataRoot: root, projectId: "files" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const collect = (file: string) => collectWorkspaceFileDeltas(kernel, workspace, { onlyRelativePaths: [file] });
  const accept = (file: Awaited<ReturnType<typeof collect>>[number]) =>
    kernel.setIngestCursor(file.sourceKey, file.nextCursorValue, file.contentHash);
  const doc = join(workspace, "进度.md");
  const head = "背景".repeat(6_000);
  const middle = "居中说明".repeat(2_000);
  writeFileSync(doc, head + "\n交付一版\n" + middle + "\n验收日：星期一");
  accept((await collect("进度.md"))[0]!);
  writeFileSync(doc, head + "\n交付一版\n" + middle + "\n验收日：星期五");
  const tail = (await collect("进度.md"))[0]!;
  assert.match(tail.delta.excerpt.slice(0, 4500), /验收日：星期五/);
  assert.ok(tail.delta.excerpt.length <= 6_000);
  accept(tail);
  writeFileSync(doc, head + "\n改交二版\n" + middle + "\n验收日：星期五");
  const changed = (await collect("进度.md"))[0]!;
  assert.match(changed.delta.excerpt.slice(0, 4500), /改交二版/);
  accept(changed);
  assert.deepEqual(await collect("进度.md"), []);

  const map = createDefaultMindMap("验收脑图");
  for (let i = 0; i < 45; i++) {
    const id = "node" + i;
    map.nodes.root!.children.push(id);
    map.nodes[id] = { id, parentId: "root", children: [], label: "主题" + i, note: i === 44 ? "最终节点的归档批注" : "说明" };
  }
  writeFileSync(join(workspace, "验收.vmap"), JSON.stringify(map, null, 2));
  const outline = (await collect("验收.vmap"))[0]!.delta.excerpt;
  assert.match(outline, /主题44/);
  assert.match(outline, /最终节点的归档批注/);
  assert.doesNotMatch(outline, /"parentId"/);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("交付");
  sheet.addRow(["初版"]);
  const path = join(workspace, "交付.xlsx");
  await workbook.xlsx.writeFile(path);
  const excel = Object.getPrototypeOf(workbook.xlsx);
  const decode = excel.load;
  let loads = 0;
  excel.load = function (...args: unknown[]) { loads++; return decode.apply(this, args); };
  t.after(() => { excel.load = decode; });
  accept((await collect("交付.xlsx"))[0]!);
  assert.equal(loads, 1);
  assert.deepEqual(await collect("交付.xlsx"), []);
  assert.equal(loads, 1);
  sheet.getCell("A1").value = "修订版";
  await workbook.xlsx.writeFile(path);
  assert.match((await collect("交付.xlsx"))[0]!.delta.excerpt, /修订版/);
  assert.equal(loads, 2);
});

test("stable source revisions deduplicate repeated observations and checkpoint independently of model success", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-source-revision-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "polls" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const snapshot = (revision: string, excerpt: string, eventAt: string, previousCursorValue: string | null): LoomSenseDeltaItem => ({
    sourceKind: "external_plugin", sourceKey: "feed", sourceLocator: "server/tool", channelId: "server",
    isolationKey: "snapshot:" + revision, eventAt, excerpt, metadata: { contentRevision: revision },
    sourceCheckpoints: [{ sourceKey: "poll:feed", cursorValue: revision, previousCursorValue }],
  });
  const run = (externalPluginItems: LoomSenseDeltaItem[], runner = noop) => runCoalaFastCycle({
    kernel, runner, triggerSource: "post_chat", projectRoot: root, externalPluginItems,
  });
  const one = snapshot("revision-1", "Text", "2026-12-03T10:00:00Z", null);
  await assert.rejects(run([one], async () => { throw new Error("暂停"); }), /暂停/);
  assert.equal(kernel.getIngestCursor("poll:feed")?.cursorValue, "revision-1");
  assert.equal((await run([])).stage1DistillRuns, 1);
  assert.equal((await run([{ ...one, eventAt: "2026-12-03T10:05:00Z" }])).skippedZeroToken, true);
  const two = snapshot("revision-2", "text", "2026-12-03T10:00:10Z", "revision-1");
  assert.equal((await run([two])).stage1DistillRuns, 1);
  assert.equal((await run([one])).skippedZeroToken, true);
  assert.equal(kernel.getIngestCursor("poll:feed")?.cursorValue, "revision-2");
});

test("upgrading desktop message storage preserves identifiable fork origins", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-old-fork-"));
  const path = join(root, "app.sqlite");
  let db = new VeloomDatabase(path);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const project = db.upsertProject("迁移", root);
  const source = db.createSession(project.id, "codex");
  const original = db.addMessage({ sessionId: source.id, role: "assistant", content: "历史尾节点", providerId: "codex" });
  const fork = db.forkSessionFromMessage(source.id, original.id);
  db.close();
  const { DatabaseSync } = await import("node:sqlite");
  const oldDb = new DatabaseSync(path);
  oldDb.exec("ALTER TABLE messages DROP COLUMN origin_message_id");
  oldDb.close();
  db = new VeloomDatabase(path);
  assert.equal(db.listMessages(fork.id)[0]!.originMessageId, original.id);
  assert.equal(db.listMessages(source.id)[0]!.originMessageId, undefined);
});
