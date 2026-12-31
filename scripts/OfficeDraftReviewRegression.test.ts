import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CanvasDraftRecord } from "@veloom/shared";
import { readCanvasDrafts } from "@veloom/shared/CanvasState.js";
import { readStructuredDocument } from "@veloom/shared/DocumentReader.js";
import { generatePptxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  openOfficeWriteApproval,
  requestOfficeDraftStaging,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import {
  applyStagedOfficeDraft,
  computeFileSha256,
  rejectStagedOfficeDraft,
  stageOfficeEditDraft,
} from "../apps/desktop/src/OfficeDraftStaging.js";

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
      slides: [{ title: "营收总览", bullets: ["华东区目标 500 万", "华南区目标 300 万"] }],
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
