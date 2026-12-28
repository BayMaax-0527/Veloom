import { generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import {
  createDefaultMindMap,
  mindMapCanvasAnchor,
  serializeMindMapToPlaybook,
} from "../packages/shared/src/Mindmap.js";
import assert from "node:assert/strict";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { readSpreadsheetCells, readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";

test("A distant spreadsheet hit keeps sparse bounds and first cells in other sheets, and limits preserve order", async (t) => {
  const file = join(isolatedRoot(t), "Books.xlsx");
  const book = new ExcelJS.Workbook();
  const main = book.addWorksheet("Orders");
  for (let i = 1; i <= 12000; i++) main.addRow([i, "Line " + i, i * 3]);
  main.getCell("BC8300").value = 172;
  main.getCell("C24000").value = "Final row";
  const text = book.addWorksheet("Memo");
  text.getCell("A1").value = "Other sheet";
  text.getCell("B2").value = { formula: "1+2", result: 3 };
  await book.xlsx.writeFile(file);
  const view = await readSpreadsheetPreview(file, {
    kind: "spreadsheet",
    sheet: "Orders",
    row: 24000,
    column: 3,
  });
  const [first, second] = view.sheets;
  assert.equal(first.totalCols, 55);
  assert.equal(first.totalRows, 24000);
  assert.equal(first.rows[23999 - first.rowOffset!][2], "Final row");
  assert.equal(second.rows[0][0], "Other sheet");
  const middle = (
    await readSpreadsheetPreview(file, { kind: "spreadsheet", sheet: "Orders", row: 8300, column: 55 })
  ).sheets[0];
  assert.equal(middle.rows[8299 - middle.rowOffset!][54 - middle.columnOffset!], "172");
  assert.equal((await readSpreadsheetPreview(file)).sheets[0].rows[199][1], "Line 200");
  const cells = await readSpreadsheetCells(file, 12000);
  assert.equal(cells.length, 12000);
  assert.deepEqual(cells.at(-1), {
    text: "12000",
    location: { kind: "spreadsheet", sheet: "Orders", row: 4000, column: 3 },
  });
});

test("Restore repairs a stale same-size search index and preserves non-ASCII skill names and permissions", async (t) => {
  const root = isolatedRoot(t),
    dataDir = join(root, "Data"),
    target = join(root, "Target");
  const configDir = join(dataDir, "config"),
    folder = join(configDir, "skills", "test");
  await mkdir(folder, { recursive: true });
  await mkdir(target, { recursive: true });
  await writeFile(join(folder, "原件.txt"), "original", { mode: 0o700 });
  const source = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  const id = source.createSession(source.upsertProject("History", root).id, "api:fixture", "Notes").id;
  for (const content of ["apricot", "blueberry"])
    source.addMessage({ sessionId: id, providerId: "api:fixture", role: "user", content });
  source.close();
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir, configDir, conversationScope: "all" });
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const entry = zip.file("config/skills/test/原件.txt")!;
  assert.equal(await entry.async("string"), "original");
  assert.ok(Number(entry.unixPermissions) & 0o100);
  for (const pass of [1, 2, 3]) {
    const restore = await restoreSanitizedBackupBuffer({ dataDir: target, zipBuffer: buffer });
    assert.equal(restore.ok, true, restore.error);
    const db = new VeloomDatabase(join(target, "veloom.sqlite"));
    try {
      const raw = db.getRawDatabase();
      assert.equal(db.listMessages(id).length, 2);
      for (const token of ["apricot", "blueberry"])
        assert.equal(
          raw.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH ?").get(token)?.n,
          1
        );
      if (pass === 1) raw.exec("UPDATE messages_fts SET content='outdated'");
    } finally {
      db.close();
    }
  }
});

test("Report dimensions use independent currency buckets, exclude unpriced events and weight average duration by turns", (t) => {
  const root = isolatedRoot(t),
    db = new VeloomDatabase(join(root, "Usage.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("Ledger", root);
  const costs: Array<Record<string, number> | undefined> = [
    { USD: 0.2 },
    { USD: 0.3 },
    { CNY: 1 },
    { USD: 0.5, EUR: 1 },
    undefined,
  ];
  for (const [i, costsByCurrency] of costs.entries()) {
    db.recordUsageEvent(
      {
        providerId: "api:fixture",
        projectId: project.id,
        modelId: i < 3 ? "first" : "second",
        durationMs: i === 0 ? 100 : 0,
        source: i === 2 ? "schedule" : "chat",
        costsByCurrency,
      },
      new Date(2026, 3, i < 3 ? 3 : 4, 12).toISOString()
    );
  }
  const stats = db.getUsageStats("all", project.id);
  assert.equal(stats.totals.turns, 5);
  assert.equal(stats.byProvider[0].avgDurationMs, 20);
  assert.equal(stats.byProvider[0].scheduleRuns, 1);
  assert.deepEqual({ ...stats.byProvider[0].costsByCurrency }, { USD: 1, CNY: 1, EUR: 1 });
  assert.deepEqual(
    { ...stats.byModel.find((v) => v.modelId === "first")!.costsByCurrency },
    { USD: 0.5, CNY: 1 }
  );
  assert.deepEqual({ ...stats.daily[1].costsByCurrency }, { USD: 0.5, EUR: 1 });
});

test("A large canvas publishes its current node without shortening the actual branch or exceeding the IPC budget", () => {
  const doc = createDefaultMindMap("Plan");
  doc.nodes.root.children = [];
  let parentId = doc.rootId;
  for (let i = 0; i < 120; i++) {
    const id = "step" + i;
    doc.nodes[id] = { id, parentId, label: id, note: "🌍".repeat(800), children: [] };
    doc.nodes[parentId].children.push(id);
    parentId = id;
  }
  const original = serializeMindMapToPlaybook(doc);
  const schema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:files:setActiveCanvas"];
  for (const id of [doc.rootId, parentId]) {
    const { nodeId, nodePath, summary } = mindMapCanvasAnchor(doc, id, [id]);
    const payload = {
      filePath: "/project/a.vmap",
      kind: "mindmap",
      title: "Plan",
      mindmapNodeId: nodeId,
      mindmapNodePath: nodePath,
      selectedText: summary,
    };
    assert.equal(schema.safeParse(["/project", payload]).success, true);
    assert.equal(nodePath.at(-1), doc.nodes[id].label);
    assert.equal(nodeId, id);
    assert.ok(summary.includes(doc.nodes[id].label));
    if (id === doc.rootId) assert.ok(summary.endsWith("…"));
  }
  assert.ok(original.length > 100000 && original.includes("step119"));
  assert.equal(serializeMindMapToPlaybook(doc), original);
});

test("Generated workbooks retain per-column number formats, mixed alignment and striping on distant rows", async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => [i, i / 10, i % 3 === 0 ? "Reference" : i]);
  const bytes = await generateXlsxBuffer({
    sheets: [
      {
        name: "Sales",
        columns: [{ header: "ID", numFmt: "000000" }, { header: "Pct", numFmt: "0.00%" }, { header: "Ref" }],
        rows,
      },
    ],
  });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.getWorksheet("Sales")!;
  assert.equal(sheet.getCell("A10001").numFmt, "000000");
  assert.equal(sheet.getCell("B10001").numFmt, "0.00%");
  assert.equal(sheet.getCell("C10001").alignment.horizontal, "left");
  assert.equal(sheet.getCell("C9999").alignment.horizontal, "right");
  assert.equal(sheet.getCell("C10001").value, "Reference");
  assert.deepEqual(sheet.getCell("A10001").fill, sheet.getCell("A3").fill);
  assert.notDeepEqual(sheet.getCell("A10001").fill, sheet.getCell("A2").fill);
});
