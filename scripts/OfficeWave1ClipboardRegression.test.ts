import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import {
  buildMarkdownTableXlsxBuffer,
  exportMarkdownTableXlsx,
  sanitizeSpreadsheetCellText,
  sanitizeWorksheetTitle,
  saveMarkdownTableXlsxToDialogPath,
  saveMarkdownTableXlsxToSpace,
} from "../apps/desktop/src/ChatTableExportXlsx.js";
import { isExportedFile } from "../apps/desktop/src/CoreExportOrigins.js";
import {
  MAX_EXPORT_TABLE_CELL_CHARS,
  MAX_EXPORT_TABLE_COLUMNS,
  MAX_EXPORT_TABLE_ROWS,
  MAX_EXPORT_TABLE_TOTAL_CELLS,
  OFFICE_FOUNDATIONS_IPC_SCHEMAS,
} from "../apps/desktop/src/IpcOfficeFoundationsSchemas.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { SPACE_INBOX_DIR_NAME } from "../packages/shared/src/SpaceInbox.js";

function createMockRuntime(params: {
  projects: Array<{ id: string; name: string; path: string }>;
  dataDir: string;
  recordedOrigins: string[];
  protectedFilePatterns?: string[];
}): MainRuntime {
  return {
    dataDir: params.dataDir,
    mainWindow: null,
    workbenchHub: null,
    db: {
      listProjects: () => params.projects,
    },
    configStore: {
      getPermissionPolicy: async () => ({
        protectedFilePatterns: params.protectedFilePatterns ?? [],
      }),
    },
    loomCore: {
      recordExportOrigin: async (digest: string) => {
        params.recordedOrigins.push(digest);
      },
    },
  } as unknown as MainRuntime;
}

test("buildMarkdownTableXlsxBuffer: bold header, frozen top row, bounded widths, CJK/EN & special chars", async () => {
  const longText = "超长字段描述".repeat(30);
  const buf = await buildMarkdownTableXlsxBuffer({
    title: "Q4 经营与营收:对比/汇总?",
    headers: ["序号", "项目名称 (Project)", "备注 <Notes> & \"Quotes\" 'Single'"],
    rows: [
      ["1", "云帆企业版 3.0", "第一行\n第二行 & <tag>"],
      ["2", "Alpha-Beta 🚀", longText],
      ["3", "控制字符\u0000清理\u000b测试\u001f", "多语言 Bilingual 100%"],
    ],
  });

  assert.ok(Buffer.isBuffer(buf) && buf.byteLength > 1000, "Expected non-empty .xlsx buffer");
  assert.equal(buf.subarray(0, 2).toString("ascii"), "PK", "Expected ZIP/OOXML magic header");

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  assert.equal(wb.worksheets.length, 1);

  const ws = wb.worksheets[0]!;
  assert.equal(ws.name, "Q4 经营与营收 对比 汇总");
  assert.ok(ws.name.length <= 31);

  // Frozen top row
  assert.ok(Array.isArray(ws.views) && ws.views.length > 0);
  const firstView = ws.views[0] as { state?: string; ySplit?: number };
  assert.equal(firstView.state, "frozen");
  assert.equal(firstView.ySplit, 1);

  // Bold header row and regular body row
  const headerRow = ws.getRow(1);
  assert.equal(headerRow.getCell(1).value, "序号");
  assert.equal(headerRow.getCell(2).value, "项目名称 (Project)");
  assert.equal(headerRow.getCell(3).value, "备注 <Notes> & \"Quotes\" 'Single'");
  assert.equal(headerRow.getCell(1).font?.bold, true);
  assert.equal(headerRow.getCell(2).font?.bold, true);
  assert.equal(headerRow.getCell(3).font?.bold, true);

  const row2 = ws.getRow(2);
  assert.equal(row2.getCell(1).value, "1");
  assert.equal(row2.getCell(2).value, "云帆企业版 3.0");
  assert.equal(row2.getCell(3).value, "第一行\n第二行 & <tag>");
  assert.notEqual(row2.getCell(1).font?.bold, true);

  const row4 = ws.getRow(4);
  assert.equal(row4.getCell(2).value, "控制字符清理测试");

  // Auto-fitted bounded column widths
  const col1W = ws.getColumn(1).width ?? 0;
  const col2W = ws.getColumn(2).width ?? 0;
  const col3W = ws.getColumn(3).width ?? 0;
  assert.ok(col1W >= 10 && col1W <= 48, `Expected col1 width in [10,48], got ${col1W}`);
  assert.ok(col2W > col1W && col2W <= 48, `Expected col2 width > col1 width, got ${col2W} vs ${col1W}`);
  assert.equal(col3W, 48, `Expected very long text column to clamp to 48, got ${col3W}`);
});

test("sanitizeSpreadsheetCellText and workbook neutralizes formula injection while preserving numbers", async () => {
  assert.equal(sanitizeSpreadsheetCellText("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(
    sanitizeSpreadsheetCellText('=HYPERLINK("https://evil.example","Click")'),
    '\'=HYPERLINK("https://evil.example","Click")'
  );
  assert.equal(sanitizeSpreadsheetCellText("  =1+1"), "'  =1+1");
  assert.equal(sanitizeSpreadsheetCellText("@SUM(A1:A10)"), "'@SUM(A1:A10)");
  assert.equal(sanitizeSpreadsheetCellText("+1+1"), "'+1+1");
  assert.equal(sanitizeSpreadsheetCellText("-2+3"), "'-2+3");
  assert.equal(sanitizeSpreadsheetCellText("-cmd|' /C calc'!A0"), "'-cmd|' /C calc'!A0");
  assert.equal(sanitizeSpreadsheetCellText("\t=1+1"), "'\t=1+1");

  // Legitimate numeric and dash cells remain clean
  assert.equal(sanitizeSpreadsheetCellText("-1,234.50"), "-1,234.50");
  assert.equal(sanitizeSpreadsheetCellText("+12.5%"), "+12.5%");
  assert.equal(sanitizeSpreadsheetCellText("-42"), "-42");
  assert.equal(sanitizeSpreadsheetCellText("-"), "-");

  // Reserved/invalid worksheet names
  assert.equal(sanitizeWorksheetTitle("History"), "Sheet1");
  assert.equal(sanitizeWorksheetTitle("   "), "Sheet1");
  assert.equal(sanitizeWorksheetTitle("'Quoted'[Sheet]*:?/\\Name".repeat(3)).length <= 31, true);

  const buf = await buildMarkdownTableXlsxBuffer({
    headers: ["=Header", "Amount"],
    rows: [
      ["=SUM(A1:B1)", "-1,234.50"],
      ["@HYPERLINK(1)", "+15.2%"],
      ["@采购组", "+86 010 1234 5678"],
      ["-8.2万元", "-5%"],
    ],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0]!;
  assert.equal(ws.getRow(1).getCell(1).value, "'=Header");
  assert.notEqual(ws.getRow(1).getCell(1).type, ExcelJS.ValueType.Formula);
  assert.equal(ws.getRow(2).getCell(1).value, "'=SUM(A1:B1)");
  assert.notEqual(ws.getRow(2).getCell(1).type, ExcelJS.ValueType.Formula);
  assert.equal(ws.getRow(2).getCell(2).value, "-1,234.50");
  assert.equal(ws.getRow(3).getCell(1).value, "'@HYPERLINK(1)");
  assert.equal(ws.getRow(3).getCell(2).value, "+15.2%");
  assert.equal(ws.getCell("A4").value, "@采购组");
  assert.equal(ws.getCell("B4").value, "+86 010 1234 5678");
  assert.equal(ws.getCell("A5").value, "-8.2万元");
  assert.equal(ws.getCell("A5").type, ExcelJS.ValueType.String);
});

test("saveMarkdownTableXlsxToSpace: unique non-overwriting allocation, path sanitization & export origin tracking", async () => {
  const root = await mkdtemp(join(tmpdir(), "veloom-wave1-space-"));
  try {
    const originIndex = new Set<string>();
    const recordedDigests: string[] = [];
    const bytes1 = await buildMarkdownTableXlsxBuffer({
      headers: ["版本", "数值"],
      rows: [["v1", "100"]],
      title: "季度汇总",
    });
    const bytes2 = await buildMarkdownTableXlsxBuffer({
      headers: ["版本", "数值"],
      rows: [["v2", "200"]],
      title: "季度汇总",
    });

    const first = await saveMarkdownTableXlsxToSpace({
      projectRoot: root,
      bytes: bytes1,
      title: "季度汇总",
      originHooks: {
        originIndex,
        recordOrigin: async (digest) => {
          recordedDigests.push(digest);
        },
      },
    });
    assert.equal(first.ok, true, first.error);
    assert.ok(first.path && first.relativePath);
    assert.equal(first.relativePath, `${SPACE_INBOX_DIR_NAME}/季度汇总.xlsx`);

    // Second export with identical title MUST allocate a new unique filename and NEVER overwrite first
    const second = await saveMarkdownTableXlsxToSpace({
      projectRoot: root,
      bytes: bytes2,
      title: "季度汇总",
      originHooks: {
        originIndex,
        recordOrigin: async (digest) => {
          recordedDigests.push(digest);
        },
      },
    });
    assert.equal(second.ok, true, second.error);
    assert.ok(second.path && second.relativePath);
    assert.notEqual(second.path, first.path);
    assert.equal(second.relativePath, `${SPACE_INBOX_DIR_NAME}/季度汇总（2）.xlsx`);

    // Verify first file bytes are untouched and second file has v2 content
    assert.deepEqual(await readFile(first.path), bytes1);
    assert.deepEqual(await readFile(second.path), bytes2);

    // Export origin tracking prevents Loomi re-ingest loop
    assert.equal(recordedDigests.length, 2);
    assert.equal(isExportedFile(await stat(first.path), originIndex), true);
    assert.equal(isExportedFile(await stat(second.path), originIndex), true);

    const unrelatedFile = join(root, SPACE_INBOX_DIR_NAME, "user-note.xlsx");
    await writeFile(unrelatedFile, Buffer.from("user-authored"));
    assert.equal(isExportedFile(await stat(unrelatedFile), originIndex), false);

    // Traversal characters in title are neutralized inside inbox directory
    const traversal = await saveMarkdownTableXlsxToSpace({
      projectRoot: root,
      bytes: bytes1,
      title: "../../outside/evil:name",
    });
    assert.equal(traversal.ok, true, traversal.error);
    assert.ok(traversal.relativePath?.startsWith(`${SPACE_INBOX_DIR_NAME}/`));
    assert.ok(!basename(traversal.path ?? "").includes(".."));
  } finally {
    await moveToSystemTrash(root);
  }
});

test("exportMarkdownTableXlsx: saveToSpace validation, Save Dialog atomic write & workspace origin registration", async () => {
  const base = await mkdtemp(join(tmpdir(), "veloom-wave1-rt-"));
  const workspaceRoot = join(base, "workspace");
  const outsideDir = join(base, "outside");
  const dataDir = join(base, "veloom-data");
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const recordedOrigins: string[] = [];
    const originIndex = new Set<string>();
    const rt = createMockRuntime({
      projects: [{ id: "p1", name: "Demo", path: workspaceRoot }],
      dataDir,
      recordedOrigins,
      protectedFilePatterns: ["*secret*"],
    });

    // Unregistered projectRoot must fail closed when saveToSpace is true
    const rejectedUnregistered = await exportMarkdownTableXlsx(rt, {
      headers: ["A"],
      rows: [["1"]],
      projectRoot: outsideDir,
      saveToSpace: true,
    });
    assert.equal(rejectedUnregistered.ok, false);
    assert.ok(rejectedUnregistered.error);

    // Registered projectRoot with saveToSpace succeeds and registers origin
    const savedSpace = await exportMarkdownTableXlsx(
      rt,
      {
        headers: ["指标", "值"],
        rows: [["营收", "500万"]],
        title: "月报",
        projectRoot: workspaceRoot,
        saveToSpace: true,
      },
      { originIndex }
    );
    assert.equal(savedSpace.ok, true, savedSpace.error);
    assert.ok(savedSpace.path);
    assert.equal(isExportedFile(await stat(savedSpace.path), originIndex), true);
    assert.equal(recordedOrigins.length, 1);

    // Save Dialog canceled
    const canceled = await exportMarkdownTableXlsx(
      rt,
      { headers: ["A"], rows: [["1"]], projectRoot: workspaceRoot },
      { showSaveDialog: async () => ({ canceled: true, filePath: "" }) }
    );
    assert.deepEqual(canceled, { ok: false, canceled: true });

    // Save Dialog targeting inside workspace registers origin and returns relativePath
    const dialogInsideTarget = join(workspaceRoot, "custom-report.xlsx");
    let capturedDefaultPath = "";
    const dialogInside = await exportMarkdownTableXlsx(
      rt,
      { headers: ["Col1"], rows: [["Val1"]], title: "Custom", projectRoot: workspaceRoot },
      {
        originIndex,
        showSaveDialog: async (opts) => {
          capturedDefaultPath = opts.defaultPath ?? "";
          return { canceled: false, filePath: dialogInsideTarget };
        },
      }
    );
    assert.equal(dialogInside.ok, true, dialogInside.error);
    assert.equal(dialogInside.path, dialogInsideTarget);
    assert.equal(dialogInside.relativePath, "custom-report.xlsx");
    assert.ok(capturedDefaultPath.endsWith("Custom.xlsx"));
    assert.equal(isExportedFile(await stat(dialogInsideTarget), originIndex), true);
    assert.equal(recordedOrigins.length, 2);

    // Save Dialog targeting outside workspace writes atomically without polluting workspace origins
    const dialogOutsideTarget = join(outsideDir, "external.xlsx");
    const dialogOutside = await exportMarkdownTableXlsx(
      rt,
      { headers: ["Col1"], rows: [["Val1"]], title: "External" },
      {
        originIndex,
        showSaveDialog: async () => ({ canceled: false, filePath: dialogOutsideTarget }),
      }
    );
    assert.equal(dialogOutside.ok, true, dialogOutside.error);
    assert.equal(dialogOutside.path, dialogOutsideTarget);
    assert.equal(dialogOutside.relativePath, undefined);
    assert.equal(isExportedFile(await stat(dialogOutsideTarget), originIndex), false);
    assert.equal(recordedOrigins.length, 2);

    // Sensitive file pattern blocked in dialog mode
    const blockedSensitive = await saveMarkdownTableXlsxToDialogPath({
      filePath: join(workspaceRoot, "my-secret-table.xlsx"),
      bytes: Buffer.from("x"),
      workspaceRoots: [workspaceRoot],
      dataDir,
      allowedDataSubdirs: [workspaceRoot],
      protectedFilePatterns: ["*secret*"],
    });
    assert.equal(blockedSensitive.ok, false);
    assert.ok(blockedSensitive.error);
  } finally {
    await moveToSystemTrash(base);
  }
});

test("OFFICE_FOUNDATIONS_IPC_SCHEMAS & DEFAULT_IPC_ARGS_SCHEMAS validate veloom:files:exportMarkdownTableXlsx strictly", () => {
  const channel = "veloom:files:exportMarkdownTableXlsx";
  const schema = DEFAULT_IPC_ARGS_SCHEMAS[channel];
  assert.ok(schema, `Missing schema for ${channel} in DEFAULT_IPC_ARGS_SCHEMAS`);
  assert.equal(schema, OFFICE_FOUNDATIONS_IPC_SCHEMAS[channel]);

  // Valid payloads
  assert.equal(schema.safeParse([{ headers: ["A"], rows: [] }]).success, true);
  assert.equal(
    schema.safeParse([
      {
        headers: ["项目", "金额"],
        rows: [["云帆", "120,000"]],
        title: "Q4 汇报",
        projectRoot: null,
        saveToSpace: false,
      },
    ]).success,
    true
  );
  assert.equal(
    schema.safeParse([
      {
        headers: ["Col"],
        rows: [["Val"]],
        projectRoot: "/Users/example/work",
        saveToSpace: true,
      },
    ]).success,
    true
  );

  // Invalid payloads
  assert.equal(schema.safeParse([]).success, false, "Missing argument must fail");
  assert.equal(schema.safeParse([{ headers: [], rows: [] }]).success, false, "Empty headers must fail");
  assert.equal(
    schema.safeParse([{ headers: ["A"], rows: [["1"]], extraUnknown: true }]).success,
    false,
    "Unknown extra property must be rejected by strictObject"
  );
  assert.equal(
    schema.safeParse([
      {
        headers: Array.from({ length: MAX_EXPORT_TABLE_COLUMNS + 1 }, (_, i) => `C${i}`),
        rows: [],
      },
    ]).success,
    false,
    "Exceeding column limit must fail"
  );
  assert.equal(
    schema.safeParse([
      {
        headers: ["A"],
        rows: Array.from({ length: MAX_EXPORT_TABLE_ROWS + 1 }, () => ["1"]),
      },
    ]).success,
    false,
    "Exceeding row limit must fail"
  );
  assert.equal(
    schema.safeParse([
      {
        headers: ["A"],
        rows: [["x".repeat(MAX_EXPORT_TABLE_CELL_CHARS + 1)]],
      },
    ]).success,
    false,
    "Exceeding cell length limit must fail"
  );
  assert.equal(
    schema.safeParse([
      {
        headers: Array.from({ length: 50 }, (_, i) => `H${i}`),
        rows: Array.from({ length: Math.ceil(MAX_EXPORT_TABLE_TOTAL_CELLS / 50) + 1 }, () =>
          Array.from({ length: 50 }, () => "v")
        ),
      },
    ]).success,
    false,
    "Exceeding total cell budget must fail"
  );
});
