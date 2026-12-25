import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  executePdfDocumentTool,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  parsePdfPageSelection,
} from "../apps/desktop/src/PdfDocumentTools.js";
import { normalizedRectToPdfRect, pdfRectToNormalizedRect } from "../apps/desktop/src/PdfLibHelpers.js";
import { editPdfFromUi, inspectPdfDocument } from "../apps/desktop/src/PdfWorkbenchOps.js";
import {
  findQuoteMatchRects,
  parsePdfAnchorHash,
  type CachedPageText,
} from "../packages/ui/src/components/PdfPreviewHelpers.js";

async function createSamplePdf(pagesText: string[], withForm = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.setTitle("Sample Contract");
  doc.setAuthor("Veloom Test");

  const form = withForm ? doc.getForm() : null;
  pagesText.forEach((text, idx) => {
    const page = doc.addPage([595, 842]);
    page.drawText(text, { x: 48, y: 760, size: 12, font });
    if (form && idx === 0) {
      const nameField = form.createTextField("signer_name");
      nameField.setText("Pending");
      nameField.addToPage(page, { x: 48, y: 680, width: 200, height: 24 });
      const agreeBox = form.createCheckBox("agreed");
      agreeBox.addToPage(page, { x: 48, y: 640, width: 16, height: 16 });
    }
  });
  return doc.save();
}

test("Wave B: parsePdfPageSelection, parsePdfAnchorHash, and findQuoteMatchRects work accurately", () => {
  assert.deepEqual(parsePdfPageSelection("1-3, 5, 2", 6), [1, 2, 3, 5]);
  assert.deepEqual(parsePdfPageSelection([4, 1, 99], 5), [4, 1]);
  // Audit P1 fix: huge range clamped to totalPages without CPU DoS
  assert.deepEqual(parsePdfPageSelection("1-999999999", 5), [1, 2, 3, 4, 5]);

  assert.deepEqual(parsePdfAnchorHash("#p12"), { page: 12 });
  assert.deepEqual(parsePdfAnchorHash("page=4&quote=%E8%BF%9D%E7%BA%A6%E9%87%91"), {
    page: 4,
    quote: "违约金",
  });
  // Audit P2 fix: literal '+' and '#' inside percent-encoded quote are preserved
  assert.deepEqual(parsePdfAnchorHash("#p12&quote=A%2BB%23C"), {
    page: 12,
    quote: "A+B#C",
  });
  assert.deepEqual(parsePdfAnchorHash("p7&q=termination%20clause"), {
    page: 7,
    quote: "termination clause",
  });
  assert.equal(parsePdfAnchorHash("#L42"), null);

  const pageText: CachedPageText = {
    fullText: "Clause 4.2 Termination fee shall not exceed 15% of contract value.",
    lowerText: "clause 4.2 termination fee shall not exceed 15% of contract value.",
    spans: [
      { start: 0, end: 11, rect: { x: 0.1, y: 0.2, w: 0.2, h: 0.02 } },
      { start: 11, end: 36, rect: { x: 0.31, y: 0.2, w: 0.35, h: 0.02 } },
      { start: 36, end: 66, rect: { x: 0.1, y: 0.23, w: 0.45, h: 0.02 } },
    ],
  };
  const rects = findQuoteMatchRects(pageText, "Termination   fee\nshall not exceed");
  assert.equal(rects.length, 2);
  assert.ok(rects[0]!.x >= 0.31 && rects[1]!.y === 0.23);
});

test("Wave B: veloom_read_pdf & veloom_edit_pdf run end-to-end (read, merge, extract, rotate, watermark, fill_form, annotate)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave-b-pdf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pdfA = join(dir, "contract.pdf");
  const pdfB = join(dir, "appendix.pdf");
  writeFileSync(
    pdfA,
    await createSamplePdf(
      ["Page 1: Master Agreement Clause 4.2 Termination Fee 15%", "Page 2: Payment Schedule Net 30"],
      true
    )
  );
  writeFileSync(pdfB, await createSamplePdf(["Appendix A: Service Level Targets 99.9%"], false));

  const writes: string[] = [];
  const ctx = {
    projectRoot: dir,
    permit: async () => true,
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: (p: string) => writes.push(p),
  };

  // 1. Read PDF (metadata + AcroForm fields + per-page text)
  const readRes = await executePdfDocumentTool(PDF_READ_TOOL_NAME, { path: "contract.pdf" }, ctx);
  assert.ok(!readRes.isError, readRes.outputText);
  const parsedRead = JSON.parse(readRes.outputText) as {
    pageCount: number;
    metadata: { title: string | null };
    formFields: Array<{ name: string; type: string; value: unknown }>;
    pages: Array<{ page: number; text: string }>;
  };
  assert.equal(parsedRead.pageCount, 2);
  assert.equal(parsedRead.metadata.title, "Sample Contract");
  assert.equal(parsedRead.formFields.length, 2);
  assert.match(parsedRead.pages[0]!.text, /Termination Fee 15%/);

  // 2. Merge
  const mergeRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    { action: "merge", paths: ["contract.pdf", "appendix.pdf"], outputPath: "merged.pdf" },
    ctx
  );
  assert.ok(!mergeRes.isError, mergeRes.outputText);
  assert.equal(JSON.parse(mergeRes.outputText).pageCount, 3);

  // 3. Extract pages
  const extractRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    { action: "extract_pages", path: "merged.pdf", pages: "2-3", outputPath: "extracted.pdf" },
    ctx
  );
  assert.ok(!extractRes.isError, extractRes.outputText);
  assert.equal(JSON.parse(extractRes.outputText).pageCount, 2);

  // 4. Reorder + rotate + delete
  const reorderRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "reorder_rotate_delete",
      path: "merged.pdf",
      order: [3, 1, 2],
      deletePages: [2],
      rotations: { "3": 90 },
      outputPath: "reordered.pdf",
    },
    ctx
  );
  assert.ok(!reorderRes.isError, reorderRes.outputText);
  const reorderedDoc = await PDFDocument.load(readFileSync(join(dir, "reordered.pdf")));
  assert.equal(reorderedDoc.getPageCount(), 2);
  assert.equal(reorderedDoc.getPage(0).getRotation().angle, 90);

  // 5. Watermark + header + footer + pageNumbers
  const wmRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "watermark_header_footer",
      path: "contract.pdf",
      watermark: "CONFIDENTIAL 机密",
      header: "Veloom Review",
      footer: "Draft",
      pageNumbers: true,
      outputPath: "watermarked.pdf",
    },
    ctx
  );
  assert.ok(!wmRes.isError, wmRes.outputText);
  assert.equal(JSON.parse(wmRes.outputText).pageCount, 2);

  // 6. Fill AcroForm fields
  const fillRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "fill_form",
      path: "contract.pdf",
      fields: { signer_name: "Alice Chen", agreed: true },
      outputPath: "filled.pdf",
    },
    ctx
  );
  assert.ok(!fillRes.isError, fillRes.outputText);
  const readFilled = await executePdfDocumentTool(PDF_READ_TOOL_NAME, { path: "filled.pdf" }, ctx);
  const filledFields = JSON.parse(readFilled.outputText).formFields as Array<{
    name: string;
    value: unknown;
  }>;
  assert.equal(filledFields.find((f) => f.name === "signer_name")?.value, "Alice Chen");
  assert.equal(filledFields.find((f) => f.name === "agreed")?.value, true);

  // 7. Standard PDF Highlight + Sticky Note annotations (auto-located by quote!)
  const annotRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "annotate",
      path: "contract.pdf",
      outputPath: "annotated.pdf",
      annotations: [
        { page: 1, kind: "highlight", quote: "Termination Fee 15%", note: "Review cap" },
        { page: 2, kind: "note", note: "Confirm Net 30 term" },
      ],
    },
    ctx
  );
  assert.ok(!annotRes.isError, annotRes.outputText);
  assert.equal(JSON.parse(annotRes.outputText).addedAnnotations, 2);
  const annotDoc = await PDFDocument.load(readFileSync(join(dir, "annotated.pdf")));
  assert.ok(annotDoc.getPage(0).node.Annots(), "Page 1 must contain Highlight annotation");
  assert.ok(annotDoc.getPage(1).node.Annots(), "Page 2 must contain Text Note annotation");

  // 8. Audit hardening checks:
  // 8a. fill_form string boolean "false" unchecks checkbox
  const uncheckRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "fill_form",
      path: "filled.pdf",
      fields: { agreed: "false" },
      outputPath: "unchecked.pdf",
    },
    ctx
  );
  assert.ok(!uncheckRes.isError, uncheckRes.outputText);
  const readUnchecked = await executePdfDocumentTool(PDF_READ_TOOL_NAME, { path: "unchecked.pdf" }, ctx);
  const uncheckedFields = JSON.parse(readUnchecked.outputText).formFields as Array<{
    name: string;
    value: unknown;
  }>;
  assert.equal(uncheckedFields.find((f) => f.name === "agreed")?.value, false);

  // 8b. annotate rejects non-matching quote when 0 annotations are added, and supports CJK author via PDFHexString
  const emptyAnnot = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "annotate",
      path: "contract.pdf",
      outputPath: "empty_annot.pdf",
      annotations: [{ page: 1, kind: "highlight", quote: "NON_EXISTENT_CLAUSE_XYZ" }],
    },
    ctx
  );
  assert.equal(emptyAnnot.isError, true);

  const cjkAuthorAnnot = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "annotate",
      path: "contract.pdf",
      outputPath: "cjk_annot.pdf",
      annotations: [{ page: 1, kind: "note", note: "法务复核", author: "评审人" }],
    },
    ctx
  );
  assert.ok(!cjkAuthorAnnot.isError, cjkAuthorAnnot.outputText);

  // 8c. negative rotation normalized to 270 and non-.pdf outputPath rejected
  const negRot = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "reorder_rotate_delete",
      path: "contract.pdf",
      rotations: { "1": -90 },
      outputPath: "neg_rot.pdf",
    },
    ctx
  );
  assert.ok(!negRot.isError, negRot.outputText);
  const negRotDoc = await PDFDocument.load(readFileSync(join(dir, "neg_rot.pdf")));
  assert.equal(negRotDoc.getPage(0).getRotation().angle, 270);

  const badExt = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    { action: "extract_pages", path: "contract.pdf", pages: "1", outputPath: "not_a_pdf.html" },
    ctx
  );
  assert.equal(badExt.isError, true);
  assert.ok(writes.length >= 9);
});

test("Wave B2: Bidirectional UI PDF Workbench inspect/edit + rotated coords + AI annotation readback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave-b2-pdf-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pdfA = join(dir, "review.pdf");
  const pdfExtra = join(dir, "extra.pdf");
  writeFileSync(pdfA, await createSamplePdf(["Page 1: Clause A", "Page 2: Clause B"], true));
  writeFileSync(pdfExtra, await createSamplePdf(["Extra Page 3"], false));

  const savedEvents: string[] = [];
  const uiCtx = {
    safeSourcePath: pdfA,
    safeProjectRoot: dir,
    resolveOutputPath: async (rel: string) => join(dir, rel),
    resolveMergeSourcePath: async (raw: string) => (raw.startsWith(dir) ? raw : join(dir, raw)),
    onSaved: (p: string) => savedEvents.push(p),
  };

  // 1. User highlights & adds note on Page 1 via UI IPC
  const hlRes = await editPdfFromUi(
    {
      action: "annotate",
      filePath: pdfA,
      projectRoot: dir,
      annotation: {
        page: 1,
        kind: "highlight",
        rect: { x: 0.1, y: 0.12, w: 0.45, h: 0.04 },
        note: "Clause A",
        author: "Reviewer",
      },
    },
    uiCtx
  );
  assert.equal(hlRes.ok, true, hlRes.error);

  const noteRes = await editPdfFromUi(
    {
      action: "annotate",
      filePath: pdfA,
      projectRoot: dir,
      annotation: {
        page: 1,
        kind: "note",
        rect: { x: 0.6, y: 0.2, w: 0.05, h: 0.05 },
        note: "用户批注：请核实付款周期",
        author: "张三",
      },
    },
    uiCtx
  );
  assert.equal(noteRes.ok, true, noteRes.error);

  // 2. Inspect PDF returns both annotations with accurate normalized rects & form fields
  const inspected = await inspectPdfDocument(pdfA);
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.pageCount, 2);
  assert.equal(inspected.formFields.length, 2);
  assert.equal(inspected.annotations.length, 2);
  assert.equal(inspected.annotations[0]?.kind, "highlight");
  assert.ok(Math.abs((inspected.annotations[0]?.rect.x ?? 0) - 0.1) < 0.005);
  assert.ok(Math.abs((inspected.annotations[0]?.rect.y ?? 0) - 0.12) < 0.005);
  assert.equal(inspected.annotations[1]?.kind, "note");
  assert.equal(inspected.annotations[1]?.contents, "用户批注：请核实付款周期");
  assert.equal(inspected.annotations[1]?.author, "张三");

  // 3. Bidirectional loop: AI veloom_read_pdf immediately sees user-created annotations!
  const aiRead = await executePdfDocumentTool(
    PDF_READ_TOOL_NAME,
    { path: "review.pdf" },
    {
      projectRoot: dir,
      permit: async () => true,
      denied: () => ({ isError: true, outputText: "denied" }),
      onWrite: () => {},
    }
  );
  assert.ok(!aiRead.isError, aiRead.outputText);
  const aiParsed = JSON.parse(aiRead.outputText) as {
    annotations: Array<{ page: number; kind: string; contents: string; author: string }>;
  };
  assert.equal(aiParsed.annotations.length, 2);
  assert.equal(aiParsed.annotations[1]?.contents, "用户批注：请核实付款周期");

  // 4. Delete first annotation & fill form fields via UI IPC
  const delRes = await editPdfFromUi(
    {
      action: "delete_annotation",
      filePath: pdfA,
      projectRoot: dir,
      deleteAnnotation: { page: 1, indexOnPage: inspected.annotations[0]!.indexOnPage },
    },
    uiCtx
  );
  assert.equal(delRes.ok, true, delRes.error);

  const formRes = await editPdfFromUi(
    {
      action: "fill_form",
      filePath: pdfA,
      projectRoot: dir,
      fields: { signer_name: "Bob Li", agreed: true },
    },
    uiCtx
  );
  assert.equal(formRes.ok, true, formRes.error);

  const afterForm = await inspectPdfDocument(pdfA);
  assert.equal(afterForm.annotations.length, 1);
  assert.equal(afterForm.formFields.find((f) => f.name === "signer_name")?.value, "Bob Li");
  assert.equal(afterForm.formFields.find((f) => f.name === "agreed")?.value, true);

  // 5. Extract page 1 as copy, merge extra.pdf, reorder + rotate, watermark
  const extractRes = await editPdfFromUi(
    { action: "extract_pages", filePath: pdfA, projectRoot: dir, pages: [1], saveAsCopy: true },
    uiCtx
  );
  assert.equal(extractRes.ok, true, extractRes.error);
  assert.equal(extractRes.pageCount, 1);
  assert.ok(extractRes.savedPath && extractRes.savedPath !== pdfA);

  const mergeRes = await editPdfFromUi(
    { action: "merge", filePath: pdfA, projectRoot: dir, mergePaths: [pdfExtra] },
    uiCtx
  );
  assert.equal(mergeRes.ok, true, mergeRes.error);
  assert.equal(mergeRes.pageCount, 3);

  const reorderRes = await editPdfFromUi(
    {
      action: "reorder_rotate_delete",
      filePath: pdfA,
      projectRoot: dir,
      order: [3, 1, 2],
      deletePages: [2],
      rotations: { "3": 90 },
    },
    uiCtx
  );
  assert.equal(reorderRes.ok, true, reorderRes.error);
  assert.equal(reorderRes.pageCount, 2);

  // 6. Verify rotated page (90° CW) normalized<->PDF coordinate round-trip accuracy
  const rotDoc = await PDFDocument.load(readFileSync(pdfA));
  const rotPage = rotDoc.getPage(0);
  assert.equal(rotPage.getRotation().angle, 90);
  const inputRect = { x: 0.15, y: 0.25, w: 0.3, h: 0.1 };
  const pdfRect = normalizedRectToPdfRect(rotPage, inputRect);
  const roundTrip = pdfRectToNormalizedRect(rotPage, pdfRect);
  assert.ok(Math.abs(roundTrip.x - inputRect.x) < 0.002);
  assert.ok(Math.abs(roundTrip.y - inputRect.y) < 0.002);
  assert.ok(Math.abs(roundTrip.w - inputRect.w) < 0.002);
  assert.ok(Math.abs(roundTrip.h - inputRect.h) < 0.002);

  const wmRes = await editPdfFromUi(
    {
      action: "watermark_header_footer",
      filePath: pdfA,
      projectRoot: dir,
      watermark: "DRAFT",
      pageNumbers: true,
      saveAsCopy: true,
    },
    uiCtx
  );
  assert.equal(wmRes.ok, true, wmRes.error);
  assert.ok(savedEvents.length >= 7);
});
