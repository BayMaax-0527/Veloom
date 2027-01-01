import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CanvasDraftRecord } from "@veloom/shared";
import { canvasDraftPath, readCanvasDrafts } from "@veloom/shared/CanvasState.js";
import { resolveCitationLocation } from "@veloom/shared/CitationAnchor.js";
import { readStructuredDocument } from "@veloom/shared/DocumentReader.js";
import { generatePptxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { editDocxInPlace, editXlsxBuffer } from "@veloom/shared/OfficeInPlaceEditor.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { runWorkspaceOfficeEdit } from "@veloom/workspace-mcp/OfficeEditDraftHelper.js";
import {
  openOfficeWriteApproval,
  requestOfficeDraftStaging,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { Document, Packer, Paragraph, Table, TableCell, TableRow } from "docx";
import ExcelJS from "exceljs";
import { restorePreEditSnapshot } from "../apps/desktop/src/FileSnapshotStore.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { resolveCanvasDraft } from "../apps/desktop/src/MainRuntimeWorkspace.js";
import {
  applyStagedOfficeDraft,
  computeFileSha256,
  rejectStagedOfficeDraft,
  stageOfficeEditDraft,
} from "../apps/desktop/src/OfficeDraftStaging.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

async function makeTempDir(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

test("OfficeDraftStaging (.xlsx): non-destructive staging, cell diff rows, optimistic lock conflict, and atomic apply", async () => {
  const root = await makeTempDir("veloom-office-xlsx-");
  const draftsDir = await makeTempDir("veloom-office-drafts-");
  try {
    const xlsxPath = join(root, "budget.xlsx");
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet("预算");
    sheet.addRow(["项目", "金额"]);
    sheet.addRow(["云服务", 10000]);
    await wb.xlsx.writeFile(xlsxPath);

    const beforeHash = await computeFileSha256(xlsxPath);
    const proposed: CanvasDraftRecord[] = [];

    const stageRes = await stageOfficeEditDraft({
      tool: "veloom_edit_xlsx",
      rawPath: "budget.xlsx",
      ops: [{ op: "set_cell", sheet: "预算", cell: "B2", value: 12500 }],
      rationale: "调整年度云服务预算至 12500",
      projectRoot: root,
      draftsDir,
      onDraftProposed: (d) => {
        proposed.push(d);
      },
    });
    assert.equal(stageRes.isError, undefined);
    assert.equal(proposed.length, 1);

    // Original file MUST remain byte-identical before user accepts
    assert.equal(await computeFileSha256(xlsxPath), beforeHash);

    const draft = proposed[0]!;
    assert.equal(draft.kind, "office");
    assert.equal(draft.officeMeta?.format, "xlsx");
    assert.ok(draft.officeMeta && draft.officeMeta.diffRows.length >= 1);
    const b2Row = draft.officeMeta.diffRows.find((r) => r.anchor.includes("B2"));
    assert.ok(b2Row, "Expected B2 cell diff row");
    assert.equal(b2Row.before, "10000");
    assert.equal(b2Row.after, "12500");
    assert.equal(existsSync(draft.officeMeta.stagedPath), true);

    // Conflict guard: mutating original file externally must block apply
    const origBytes = await readFile(xlsxPath);
    await writeFile(xlsxPath, Buffer.concat([origBytes, Buffer.from(" ")]));
    await assert.rejects(
      () => applyStagedOfficeDraft({ draft, targetPath: xlsxPath, draftsDir }),
      /已发生变更/
    );

    // Restore original bytes -> apply succeeds atomically and trashes staged copy
    await writeFile(xlsxPath, origBytes);
    const applied = await applyStagedOfficeDraft({ draft, targetPath: xlsxPath, draftsDir });
    assert.ok(applied.revision.length > 10);
    assert.notEqual(await computeFileSha256(xlsxPath), beforeHash);
    assert.equal(existsSync(draft.officeMeta.stagedPath), false);

    // Verify updated workbook value on disk
    const updatedWb = new ExcelJS.Workbook();
    await updatedWb.xlsx.readFile(xlsxPath);
    assert.equal(updatedWb.getWorksheet("预算")?.getCell("B2").value, 12500);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(draftsDir).catch(() => {});
  }
});

test("OfficeDraftStaging (.docx): stages word-level diff and reject cleans staged copy leaving original untouched", async () => {
  const root = await makeTempDir("veloom-office-docx-");
  const draftsDir = await makeTempDir("veloom-office-docx-drafts-");
  try {
    const docxPath = join(root, "report.docx");
    const doc = new Document({
      sections: [
        {
          children: [new Paragraph("云帆科技 2026 年度复盘"), new Paragraph("当前交付周期为 30 个工作日。")],
        },
      ],
    });
    await writeFile(docxPath, await Packer.toBuffer(doc));
    const beforeHash = await computeFileSha256(docxPath);

    const res = await stageOfficeEditDraft({
      tool: "veloom_edit_docx",
      rawPath: "report.docx",
      ops: [{ op: "replace_text", find: "30 个工作日", replace: "20 个工作日" }],
      projectRoot: root,
      draftsDir,
    });
    assert.equal(res.isError, undefined);
    assert.equal(await computeFileSha256(docxPath), beforeHash);

    const savedDrafts = await readCanvasDrafts(draftsDir);
    assert.equal(savedDrafts.length, 1);
    const draft = savedDrafts[0]!;
    assert.equal(draft.kind, "office");
    assert.equal(draft.officeMeta?.format, "docx");
    assert.ok(draft.officeMeta?.diffRows.some((r) => r.before.includes("30") && r.after.includes("20")));

    await rejectStagedOfficeDraft({ draft, draftsDir });
    assert.equal((await readCanvasDrafts(draftsDir)).length, 0);
    assert.equal(existsSync(draft.officeMeta!.stagedPath), false);
    assert.equal(await computeFileSha256(docxPath), beforeHash);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(draftsDir).catch(() => {});
  }
});

test("OfficeDraftStaging (.pptx): stages slide-anchored diff and applies cleanly to presentation", async () => {
  const root = await makeTempDir("veloom-office-pptx-");
  const draftsDir = await makeTempDir("veloom-office-pptx-drafts-");
  try {
    const pptxPath = join(root, "deck.pptx");
    const buf = await generatePptxBuffer({
      title: "季度汇报",
      slides: [
        { title: "开场", bullets: ["[Slide 58]"] },
        { title: "大纲", bullets: ["A", "B"] },
        { title: "营收总览", bullets: ["华东区目标 500 万", "华南区目标 300 万"] },
      ],
    });
    await writeFile(pptxPath, buf);
    const beforeHash = await computeFileSha256(pptxPath);

    const stageRes = await stageOfficeEditDraft({
      tool: "veloom_edit_pptx",
      rawPath: "deck.pptx",
      ops: [{ op: "replace_text", find: "500 万", replace: "620 万" }],
      projectRoot: root,
      draftsDir,
    });
    assert.equal(stageRes.isError, undefined);
    assert.equal(await computeFileSha256(pptxPath), beforeHash);

    const drafts = await readCanvasDrafts(draftsDir);
    const draft = drafts[0]!;
    assert.equal(draft.officeMeta?.format, "pptx");
    assert.ok(draft.officeMeta?.diffRows.some((r) => r.after.includes("620 万")));
    assert.deepEqual(
      draft.officeMeta.diffRows.map((r) => r.anchor),
      ["Slide 4 · #2"]
    );

    await applyStagedOfficeDraft({ draft, targetPath: pptxPath, draftsDir });
    const textAfter = await readStructuredDocument({ filePath: pptxPath, mode: "read", layer: "text" });
    assert.ok(textAfter.text.includes("620 万"));
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(draftsDir).catch(() => {});
  }
});

test("ACP /office-draft bridge routes interactive requests to host staging and returns unsupported when absent", async () => {
  const noStageServer = await openOfficeWriteApproval(async () => true);
  try {
    const res = await requestOfficeDraftStaging(noStageServer.endpoint, {
      tool: "veloom_edit_xlsx",
      path: "a.xlsx",
      ops: [{ op: "set_cell", cell: "A1", value: 1 }],
    });
    assert.equal("unsupported" in res && res.unsupported, true);
    const unavailable = await runWorkspaceOfficeEdit({
      tool: "veloom_edit_docx",
      mode: "propose",
      path: "plan.docx",
      ops: [{ op: "replace_text", find: "10", replace: "20" }],
      approvalEndpoint: noStageServer.endpoint,
      approveEdit: async () => assert.fail("propose cannot become an overwrite after 501"),
      applyInPlace: editDocxInPlace,
    });
    assert.ok(unavailable.isError);
  } finally {
    await noStageServer.close();
  }

  const stageServer = await openOfficeWriteApproval(
    async () => true,
    undefined,
    undefined,
    undefined,
    async (req) => ({ outputText: JSON.stringify({ ok: true, staged: true, tool: req.tool }) })
  );
  try {
    const res = await requestOfficeDraftStaging(stageServer.endpoint, {
      tool: "veloom_edit_docx",
      path: "b.docx",
      ops: [{ op: "replace_text", find: "a", replace: "b" }],
    });
    assert.equal("unsupported" in res && res.unsupported, false);
    if (!("unsupported" in res && res.unsupported)) {
      assert.equal(res.isError, false);
      assert.ok(res.outputText.includes("veloom_edit_docx"));
    }
  } finally {
    await stageServer.close();
  }
});

test("A second acceptance of the same Office file conflicts, can be saved separately, and rejection clears the record", async (t) => {
  const root = await makeTempDir("OfficeAcceptance");
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const draftsDir = join(root, "drafts");
  const path = join(root, "plan.docx");
  const base = await Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph("Amount 10"), new Paragraph("June")] }] })
  );
  await writeFile(path, base);
  const rt = {
    dataDir: root,
    draftsDir,
    resolvingDrafts: new Set(),
    db: { listProjects: () => [{ path: root }] },
  } as unknown as MainRuntime;
  const stage = async (find: string, replace: string) => {
    const result = await stageOfficeEditDraft({
      tool: "veloom_edit_docx",
      rawPath: "plan.docx",
      projectRoot: root,
      draftsDir,
      ops: [{ op: "replace_text", find, replace }],
    });
    assert.ok(!result.isError, result.outputText);
    const { draftId } = JSON.parse(result.outputText);
    return (await readCanvasDrafts(draftsDir)).find((d) => d.draftId === draftId)!;
  };
  // Overlapping same-span drafts cannot rebase cleanly: the second conflicts fail-closed.
  const drafts = [await stage("10", "20"), await stage("10", "30")];
  const revisions = await Promise.all(drafts.map((d) => readFile(d.officeMeta!.stagedPath)));
  const results = await Promise.all(
    drafts.map((d) => resolveCanvasDraft(rt, { projectRoot: root, draftId: d.draftId, status: "applied" }))
  );
  assert.equal(results.filter((r) => r.ok).length, 1);
  const winner = results.findIndex((r) => r.ok),
    other = 1 - winner;
  const conflict = results[other];
  assert.ok(!conflict.ok && conflict.conflict);
  assert.deepEqual(await readFile(path), revisions[winner]);
  const collision = join(root, "plan-edited.docx");
  await writeFile(collision, "untouched");
  const copy = await resolveCanvasDraft(rt, {
    projectRoot: root,
    draftId: drafts[other].draftId,
    status: "applied",
    saveAsCopy: true,
  });
  assert.ok(copy.ok && copy.copyPath);
  assert.deepEqual(await readFile(copy.copyPath), revisions[other]);
  assert.equal(await readFile(collision, "utf8"), "untouched");
  assert.deepEqual(await readFile(path), revisions[winner]);
  assert.ok((await restorePreEditSnapshot(root, path, drafts[winner].baseRevision!, true)).ok);
  assert.deepEqual(await readFile(path), base);

  const rejected = await stage("10", "30");
  assert.ok(
    (await resolveCanvasDraft(rt, { projectRoot: root, draftId: rejected.draftId, status: "rejected" })).ok
  );
  assert.equal(existsSync(rejected.officeMeta!.stagedPath), false);
  assert.equal(existsSync(canvasDraftPath(draftsDir, rejected.draftId)), false);
  assert.ok(!(await readCanvasDrafts(draftsDir)).some((d) => d.draftId === rejected.draftId));
  assert.deepEqual(await readFile(path), base);
});

test("Review reports numeric to text changes, clears dependent caches only and preserves formulas on disk", async (t) => {
  const root = await makeTempDir("OfficeTypedValues");
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const draftsDir = join(root, "drafts"),
    targetPath = join(root, "budget.xlsx");
  const book = new ExcelJS.Workbook();
  const linked = book.addWorksheet("Summary");
  linked.getCell("A1").value = { formula: "'Sales Data'!B3+1", result: 111 };
  linked.getCell("A2").value = { formula: 'LEN("B1")', result: 2 };
  const sheet = book.addWorksheet("Sales Data");
  sheet.getCell("A1").value = "July";
  sheet.getCell("B1").value = 100;
  sheet.getCell("B2").value = 10;
  sheet.getCell("B3").value = { formula: "SUM($B$1:B2)", result: 110 };
  sheet.getCell("C3").value = { formula: "B2+20", result: 30 };
  await book.xlsx.writeFile(targetPath);
  const before = await readFile(targetPath);
  const result = await stageOfficeEditDraft({
    tool: "veloom_edit_xlsx",
    rawPath: "budget.xlsx",
    projectRoot: root,
    draftsDir,
    rationale: "更新预算",
    ops: [
      { op: "set_cell", sheet: sheet.name, cell: "B1", value: "100" },
      { op: "set_cell", sheet: sheet.name, cell: "A1", value: "August" },
    ],
  });
  assert.ok(!result.isError, result.outputText);
  const [draft] = await readCanvasDrafts(draftsDir);
  assert.deepEqual(
    draft.officeMeta?.diffRows.map((r) => [r.anchor, r.before, r.after]),
    [
      ["Sales Data!A1", "July", "August"],
      ["Sales Data!B1", "数值 100", '文本 "100"'],
    ]
  );
  assert.equal(draft.officeMeta?.totalChanges, 2);
  assert.equal(draft.officeMeta?.invalidatedCaches, 2);
  assert.deepEqual(await readFile(targetPath), before);
  await applyStagedOfficeDraft({ draft, targetPath, draftsDir });
  const updated = new ExcelJS.Workbook();
  await updated.xlsx.readFile(targetPath);
  const sales = updated.getWorksheet(sheet.name)!;
  assert.equal(sales.getCell("B1").value, "100");
  assert.equal(sales.getCell("B3").formula, "SUM($B$1:B2)");
  assert.equal(sales.getCell("B3").result, undefined);
  assert.equal(updated.worksheets[0].getCell("A1").result, undefined);
  assert.equal(updated.worksheets[0].getCell("A2").result, 2);
  assert.equal(sales.getCell("C3").result, 30);
  const separate = await editXlsxBuffer(before, [
    { op: "set_cell", sheet: sheet.name, cell: "B2", value: 20 },
  ]);
  assert.equal(separate.invalidatedCaches, 3);
  const repeated = await editXlsxBuffer(before, [
    { op: "set_cell", sheet: sheet.name, cell: "B2", value: 10 },
  ]);
  assert.equal(repeated.invalidatedCaches, undefined);
});

test("Direct and MCP proposals never fall through to an in-place edit without a draft channel", async (t) => {
  const root = await makeTempDir("OfficeProposal");
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const path = join(root, "report.docx");
  const base = await Packer.toBuffer(
    new Document({ sections: [{ children: [new Paragraph("Amount 10")] }] })
  );
  await writeFile(path, base);
  let approved = 0;
  const ops = [{ op: "replace_text" as const, find: "10", replace: "20" }];
  const tool = "veloom_edit_docx";
  const direct = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "Test",
    draftsDir: "",
    listMcpServers: async () => [],
    authorize: async () => {
      approved++;
      return true;
    },
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => direct.dispose());
  for (const mode of [undefined, "propose"] as const) {
    const out = await direct.executeTool(tool, { path, ops, mode });
    assert.ok(out.isError);
    const reply = await runWorkspaceOfficeEdit({
      tool,
      path,
      ops,
      mode,
      approveEdit: async () => {
        approved++;
        return { absPath: path };
      },
      applyInPlace: editDocxInPlace,
    });
    assert.ok(reply.isError);
    assert.equal(approved, 0);
    assert.deepEqual(await readFile(path), base);
  }
  const active = await buildApiWorkspaceToolset({
    projectRoot: root,
    projectName: "Test",
    draftsDir: join(root, "drafts"),
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => active.dispose());
  const proposal = await active.executeTool(tool, { path, ops });
  assert.equal(JSON.parse(proposal.outputText).staged, true);
  assert.deepEqual(await readFile(path), base);
  const applied = await direct.executeTool(tool, { path, ops, mode: "apply" });
  assert.ok(!applied.isError);
  assert.equal(approved, 1);
  assert.match(
    (await readStructuredDocument({ filePath: path, mode: "read", layer: "text" })).text,
    /Amount 20/
  );
});

test("Office review anchors include empty cells, literal timestamps and sheet names with ampersands", async (t) => {
  const projectRoot = await makeTempDir("Review");
  t.after(() => moveToSystemTrash(projectRoot).catch(() => {}));
  const draftsDir = join(projectRoot, "Drafts");
  const drafts: CanvasDraftRecord[] = [];
  const config = {
    projectRoot,
    draftsDir,
    onDraftProposed: (d: CanvasDraftRecord) => {
      drafts.push(d);
    },
  };
  const row = new TableRow({
    children: ["合计", "300", "300"].map((text) => new TableCell({ children: [new Paragraph(text)] })),
  });
  await writeFile(
    join(projectRoot, "table.docx"),
    await Packer.toBuffer(new Document({ sections: [{ children: [new Table({ rows: [row] })] }] }))
  );
  await stageOfficeEditDraft({
    ...config,
    tool: "veloom_edit_docx",
    rawPath: "table.docx",
    ops: [{ op: "update_table_cell", tableIndex: 0, rowIndex: 0, colIndex: 1, text: "" }],
  });
  const rows = drafts[0]?.officeMeta?.diffRows;
  assert.equal(rows?.length, 1);
  assert.match(rows![0]!.anchor, /R1C2/);
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("R&D").addRow(["July", "2026-10-01T00:00:00Z", "2026-10-01T00:00:00Z"]);
  await wb.xlsx.writeFile(join(projectRoot, "report.xlsx"));
  const excel = { ...config, tool: "veloom_edit_xlsx" as const, rawPath: "report.xlsx" };
  const set = (cell: string, value: string) => ({ op: "set_cell", cell, value });
  const result = await stageOfficeEditDraft({
    ...excel,
    ops: [set("A1", "August"), set("B1", "2026-10-01"), set("C1", "2026-10-02")],
  });
  assert.ok(!result.isError, result.outputText);
  assert.deepEqual(
    drafts[1]?.officeMeta?.diffRows.map((r) => r.anchor),
    ["R&D!A1", "R&D!B1", "R&D!C1"]
  );
  const unchanged = await stageOfficeEditDraft({ ...excel, ops: [set("A1", "August"), set("A1", "July")] });
  assert.equal(JSON.parse(unchanged.outputText).staged, false);
  assert.equal(drafts.length, 2);
  for (const anchor of ["sheet=R&D&cell=G2", "sheet=R%26D&cell=$G$2", "R&D!$G$2"]) {
    assert.deepEqual(resolveCitationLocation("report.xlsx", anchor)?.location, {
      kind: "spreadsheet",
      sheet: "R&D",
      row: 2,
      column: 7,
    });
  }
  assert.equal(resolveCitationLocation("report.xlsx", "sheet=R%26D&cell=G0"), undefined);
});

test("Excel updates invalidate named range dependents while same-value and cancelled edits preserve the package", async () => {
  const wb = new ExcelJS.Workbook(),
    s = wb.addWorksheet("Sales");
  s.getCell("A1").value = 100;
  s.getCell("A1").name = "BaseAmount";
  s.getCell("B1").value = { formula: "BaseAmount+10", result: 110 };
  s.getCell("C1").value = { formula: "B1+10", result: 120 };
  s.getCell("D1").value = { formula: "50+60", result: 110 };
  const bytes = Buffer.from(await wb.xlsx.writeBuffer());
  const set = (value: number) => ({ op: "set_cell" as const, cell: "A1", value });
  for (const ops of [[set(100)], [set(200), set(100)]]) {
    const result = await editXlsxBuffer(bytes, ops);
    assert.equal(result.appliedOps, 0);
    assert.deepEqual(result.buffer, bytes);
  }
  const changed = await editXlsxBuffer(bytes, [set(200)]);
  const out = new ExcelJS.Workbook();
  await out.xlsx.load(Uint8Array.from(changed.buffer).buffer);
  const sheet = out.worksheets[0]!;
  assert.equal(sheet.getCell("A1").value, 200);
  assert.equal(sheet.getCell("B1").formula, "BaseAmount+10");
  assert.equal(sheet.getCell("B1").result, undefined);
  assert.equal(sheet.getCell("C1").result, undefined);
  assert.equal(sheet.getCell("D1").result, 110);
});
