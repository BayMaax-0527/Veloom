import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Document, Packer, Paragraph, Table, TableCell, TableRow } from "docx";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { compareWorkspaceDocuments } from "../apps/desktop/src/DocumentCompareEngine.js";
import { OFFICE_FOUNDATIONS_IPC_SCHEMAS } from "../apps/desktop/src/IpcOfficeFoundationsSchemas.js";

async function makeTempWorkspace(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

async function createSimplePdf(filePath: string, pages: string[]): Promise<void> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = pdf.addPage([595, 842]);
    page.drawText(text, { x: 50, y: 760, size: 12, font });
  }
  await writeFile(filePath, await pdf.save());
}

test("Wave 5 Zod schema strictly validates veloom:files:compareDocuments arguments", () => {
  const schema = OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:compareDocuments"];
  assert.ok(schema, "Missing Zod schema for veloom:files:compareDocuments");

  assert.equal(
    schema.safeParse([{ projectRoot: "/ws", basePath: "/ws/a.docx", targetPath: "/ws/b.docx" }]).success,
    true
  );
  assert.equal(
    schema.safeParse([
      {
        projectRoot: "/ws",
        basePath: "/ws/a.xlsx",
        targetPath: "/ws/b.xlsx",
        sheetAlignMode: "first_column_key",
      },
    ]).success,
    true
  );
  assert.equal(
    schema.safeParse([
      {
        projectRoot: "/ws",
        basePath: "/ws/a.xlsx",
        targetPath: "/ws/b.xlsx",
        sheetAlignMode: "invalid_mode",
      },
    ]).success,
    false
  );
  assert.equal(
    schema.safeParse([
      {
        projectRoot: "/ws",
        basePath: "/ws/a.docx",
        targetPath: "/ws/b.docx",
        extraField: true,
      },
    ]).success,
    false
  );
  assert.equal(schema.safeParse([{ projectRoot: "", basePath: "/a", targetPath: "/b" }]).success, false);
});

test("DocumentCompareEngine detects added, removed, and word-level modified clauses across real .docx, .md, and .pdf contracts", async () => {
  const root = await makeTempWorkspace("veloom-wave5-doc-");
  try {
    // 1) Real .docx contracts with paragraphs + table cell change
    const docxV1 = new Document({
      sections: [
        {
          children: [
            new Paragraph("第一条 合作范围：双方开展企业级 AI 办公套件年度授权合作。"),
            new Paragraph("第二条 付款周期：甲方应在验收合格后 30 日内支付合同款项，逾期违约金为 5%。"),
            new Paragraph("第三条 旧版保密条款：本条将在修订版中被移除。"),
            new Table({
              rows: [
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph("服务项")] }),
                    new TableCell({ children: [new Paragraph("年度费用")] }),
                  ],
                }),
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph("标准支持")] }),
                    new TableCell({ children: [new Paragraph("120,000")] }),
                  ],
                }),
              ],
            }),
          ],
        },
      ],
    });
    const docxV2 = new Document({
      sections: [
        {
          children: [
            new Paragraph("第一条 合作范围：双方开展企业级 AI 办公套件年度授权合作。"),
            new Paragraph("第二条 付款周期：甲方应在验收合格后 45 日内支付合同款项，逾期违约金为 10%。"),
            new Paragraph("第四条 新增免责条款：因不可抗力导致的履约延期免除违约责任。"),
            new Table({
              rows: [
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph("服务项")] }),
                    new TableCell({ children: [new Paragraph("年度费用")] }),
                  ],
                }),
                new TableRow({
                  children: [
                    new TableCell({ children: [new Paragraph("标准支持")] }),
                    new TableCell({ children: [new Paragraph("135,000")] }),
                  ],
                }),
              ],
            }),
          ],
        },
      ],
    });

    const v1Path = join(root, "contract-v1.docx");
    const v2Path = join(root, "contract-v2.docx");
    await writeFile(v1Path, await Packer.toBuffer(docxV1));
    await writeFile(v2Path, await Packer.toBuffer(docxV2));

    const docxDiff = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: v1Path,
      targetPath: v2Path,
    });
    assert.equal(docxDiff.ok, true);
    assert.equal(docxDiff.kind, "text");
    assert.equal(docxDiff.summary?.identical, false);
    assert.ok((docxDiff.summary?.totalChanges ?? 0) >= 3);
    assert.ok(docxDiff.textHunks && docxDiff.textHunks.length >= 3);

    const paymentHunk = docxDiff.textHunks.find(
      (h) => h.kind === "modified" && h.baseText.includes("30 日") && h.targetText.includes("45 日")
    );
    assert.ok(paymentHunk, "Expected modified payment clause hunk");
    assert.ok(
      paymentHunk.locationLabel.startsWith("P"),
      `Unexpected locationLabel: ${paymentHunk.locationLabel}`
    );
    assert.ok(paymentHunk.wordDiff?.some((s) => s.kind === "removed" && s.value.includes("30")));
    assert.ok(paymentHunk.wordDiff?.some((s) => s.kind === "added" && s.value.includes("45")));
    assert.ok(paymentHunk.wordDiff?.some((s) => s.kind === "removed" && s.value.includes("5")));
    assert.ok(paymentHunk.wordDiff?.some((s) => s.kind === "added" && s.value.includes("10")));

    const tableHunk = docxDiff.textHunks.find(
      (h) => h.baseText.includes("120,000") && h.targetText.includes("135,000")
    );
    assert.ok(tableHunk, "Expected table cell price change hunk");
    assert.ok(tableHunk.locationLabel.includes("table:1"));

    assert.ok(docxDiff.aiReviewPrompt?.includes("contract-v1.docx"));
    assert.ok(docxDiff.aiReviewPrompt?.includes("135,000"));
    assert.equal(
      docxDiff.aiReviewPrompt?.includes("双方开展企业级 AI 办公套件年度授权合作"),
      false,
      "Unchanged clauses should not bloat aiReviewPrompt"
    );

    // 2) Markdown diff with exact line anchors + added/removed/modified
    const md1 = join(root, "terms-v1.md");
    const md2 = join(root, "terms-v2.md");
    await writeFile(md1, "# 合作协议\n交付周期：14 天\n旧条款：需预付全款\n", "utf8");
    await writeFile(md2, "# 合作协议\n交付周期：21 天\n新条款：分两期结算\n附加说明：含 1 年质保\n", "utf8");
    const mdDiff = await compareWorkspaceDocuments({ projectRoot: root, basePath: md1, targetPath: md2 });
    assert.equal(mdDiff.ok, true);
    assert.equal(mdDiff.summary?.modifiedCount, 2);
    assert.equal(mdDiff.summary?.addedCount, 1);
    assert.equal(mdDiff.textHunks?.[0]?.baseLocation, "L2");
    assert.ok(mdDiff.textHunks?.[0]?.wordDiff?.some((s) => s.kind === "added" && s.value.includes("21")));

    // 3) Real 2-page PDF diff
    const pdf1 = join(root, "sla-v1.pdf");
    const pdf2 = join(root, "sla-v2.pdf");
    await createSimplePdf(pdf1, [
      "Section 1: Uptime guarantee is 99.5 percent.",
      "Section 2: Support fee 10000 USD.",
    ]);
    await createSimplePdf(pdf2, [
      "Section 1: Uptime guarantee is 99.5 percent.",
      "Section 2: Support fee 12500 USD.",
    ]);
    const pdfDiff = await compareWorkspaceDocuments({ projectRoot: root, basePath: pdf1, targetPath: pdf2 });
    assert.equal(pdfDiff.ok, true);
    assert.equal(pdfDiff.summary?.modifiedCount, 1);
    assert.equal(pdfDiff.textHunks?.[0]?.locationLabel, "Page 2 · P1");
    assert.ok(
      pdfDiff.textHunks?.[0]?.wordDiff?.some((s) => s.kind === "removed" && s.value.includes("10000"))
    );
    assert.ok(pdfDiff.textHunks?.[0]?.wordDiff?.some((s) => s.kind === "added" && s.value.includes("12500")));
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("DocumentCompareEngine compares spreadsheets accurately in coordinate and first_column_key modes with inserted rows, formulas, and added sheets", async () => {
  const root = await makeTempWorkspace("veloom-wave5-sheet-");
  try {
    // 1) .xlsx with 3 changed monetary/formula cells + unchanged sheet + added sheet
    const wb1 = new ExcelJS.Workbook();
    const q1 = wb1.addWorksheet("报价明细");
    q1.addRow(["编号", "品名", "数量", "金额"]);
    q1.addRow(["SKU-001", "网关", 2, 120000]);
    q1.addRow(["SKU-002", "存储节点", 4, 80000]);
    const totalRow1 = q1.addRow(["TOTAL", "合计", 6, { formula: "SUM(D2:D3)", result: 200000 }]);
    void totalRow1;
    const note1 = wb1.addWorksheet("说明");
    note1.addRow(["备注", "不含税"]);

    const wb2 = new ExcelJS.Workbook();
    const q2 = wb2.addWorksheet("报价明细");
    q2.addRow(["编号", "品名", "数量", "金额"]);
    q2.addRow(["SKU-001", "网关", 2, 135000]); // change 1: D2
    q2.addRow(["SKU-002", "存储节点", 4, 85000]); // change 2: D3
    q2.addRow(["TOTAL", "合计", 6, { formula: "SUM(D2:D3)*0.95", result: 209000 }]); // change 3: D4 value + formula
    const note2 = wb2.addWorksheet("说明");
    note2.addRow(["备注", "不含税"]);
    const extra2 = wb2.addWorksheet("补充报价");
    extra2.addRow(["编号", "金额"]);
    extra2.addRow(["OPT-1", 18000]);

    const x1Path = join(root, "quote-v1.xlsx");
    const x2Path = join(root, "quote-v2.xlsx");
    await wb1.xlsx.writeFile(x1Path);
    await wb2.xlsx.writeFile(x2Path);

    const coordDiff = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: x1Path,
      targetPath: x2Path,
      sheetAlignMode: "coordinate",
    });
    assert.equal(coordDiff.ok, true);
    assert.equal(coordDiff.kind, "spreadsheet");
    assert.equal(coordDiff.sheetAlignMode, "coordinate");
    assert.equal(coordDiff.summary?.identical, false);

    const mainSheet = coordDiff.sheetDiffs?.find((s) => s.sheetName === "报价明细");
    const unchangedSheet = coordDiff.sheetDiffs?.find((s) => s.sheetName === "说明");
    const addedSheet = coordDiff.sheetDiffs?.find((s) => s.sheetName === "补充报价");
    assert.equal(mainSheet?.status, "modified");
    assert.equal(mainSheet?.changedCells.length, 3);
    assert.deepEqual(
      mainSheet?.changedCells.map((c) => c.address),
      ["D2", "D3", "D4"]
    );
    assert.equal(mainSheet?.changedCells[2]?.baseFormula, "=SUM(D2:D3)");
    assert.equal(mainSheet?.changedCells[2]?.targetFormula, "=SUM(D2:D3)*0.95");
    assert.equal(unchangedSheet?.status, "unchanged");
    assert.equal(addedSheet?.status, "added");
    assert.ok(coordDiff.aiReviewPrompt?.includes("报价明细!D2"));
    assert.ok(coordDiff.aiReviewPrompt?.includes("补充报价"));

    // 2) Inserted row in CSV tested under first_column_key mode (zero cascading shift noise!)
    const csv1 = join(root, "bom-v1.csv");
    const csv2 = join(root, "bom-v2.csv");
    await writeFile(
      csv1,
      ["SKU,名称,单价", "SKU-001,主机,10000", "SKU-002,网卡,2000", "SKU-003,电源,1500"].join("\n"),
      "utf8"
    );
    await writeFile(
      csv2,
      [
        "SKU,名称,单价",
        "SKU-001,主机,10000",
        "SKU-001B,机柜导轨,600",
        "SKU-002,网卡,2000",
        "SKU-003,电源,1800",
      ].join("\n"),
      "utf8"
    );

    const keyDiff = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: csv1,
      targetPath: csv2,
      sheetAlignMode: "first_column_key",
    });
    assert.equal(keyDiff.ok, true);
    assert.equal(keyDiff.sheetAlignMode, "first_column_key");
    const csvSheet = keyDiff.sheetDiffs?.[0];
    assert.equal(csvSheet?.status, "modified");
    // Should NOT report any diff for SKU-001 or SKU-002 even though SKU-002 shifted from row 3 to row 4!
    assert.equal(
      csvSheet?.changedCells.some((c) => c.rowKey === "SKU-002"),
      false,
      "Unchanged shifted row SKU-002 must align cleanly without false diffs"
    );
    const priceChange = csvSheet?.changedCells.find((c) => c.rowKey === "SKU-003");
    assert.ok(priceChange);
    assert.equal(priceChange.address, "C5");
    assert.equal(priceChange.baseValue, "1500");
    assert.equal(priceChange.targetValue, "1800");
    const insertedCells = csvSheet?.changedCells.filter((c) => c.rowKey === "SKU-001B") ?? [];
    assert.equal(insertedCells.length, 3);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("DocumentCompareEngine handles identical files, cross-category mismatches, unsupported binaries, and blocked sensitive files", async () => {
  const root = await makeTempWorkspace("veloom-wave5-guard-");
  try {
    const mdA = join(root, "same-a.md");
    const mdB = join(root, "same-b.md");
    const csvPath = join(root, "sheet.csv");
    const pngPath = join(root, "img.png");
    const envPath = join(root, ".env");

    await writeFile(mdA, "Same content\nLine 2\n", "utf8");
    await writeFile(mdB, "Same content\nLine 2\n", "utf8");
    await writeFile(csvPath, "a,b\n1,2\n", "utf8");
    await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(envPath, "SECRET_KEY=123\n", "utf8");

    const same = await compareWorkspaceDocuments({ projectRoot: root, basePath: mdA, targetPath: mdB });
    assert.equal(same.ok, true);
    assert.equal(same.summary?.identical, true);
    assert.equal(same.summary?.totalChanges, 0);
    assert.deepEqual(same.textHunks, []);

    const mismatch = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: mdA,
      targetPath: csvPath,
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error ?? "", /跨类型/);

    const unsupported = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: pngPath,
      targetPath: mdA,
    });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.error ?? "", /暂不支持/);

    const blockedSensitive = await compareWorkspaceDocuments({
      projectRoot: root,
      basePath: envPath,
      targetPath: mdA,
    });
    assert.equal(blockedSensitive.ok, false);
    assert.match(blockedSensitive.error ?? "", /安全拦截|敏感/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});
