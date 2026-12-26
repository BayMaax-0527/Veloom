import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  executePdfDocumentTool,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
} from "../apps/desktop/src/PdfDocumentTools.js";
import { resolvePdfJsNodeAssetOptions } from "../apps/desktop/src/PdfJsNodeOptions.js";
import {
  applyPdfWatermarkHeaderFooter,
  CJK_FONT_EMBED_UNAVAILABLE_ERROR,
  embedFontForText,
  ENCRYPTED_PDF_EDIT_ERROR,
  MAX_PDF_READ_BYTES,
  sanitizeAsciiFallback,
} from "../apps/desktop/src/PdfLibHelpers.js";
import { detectPdfPageCount } from "../apps/desktop/src/OfficeDocumentPaths.js";
import { editPdfFromUi, inspectPdfDocument } from "../apps/desktop/src/PdfWorkbenchOps.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function createPlainPdf(pagesText: string[], withForm = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = withForm ? doc.getForm() : null;
  pagesText.forEach((text, idx) => {
    const page = doc.addPage([595, 842]);
    page.drawText(text, { x: 48, y: 760, size: 12, font });
    if (form && idx === 0) {
      const f = form.createTextField("signer");
      f.setText("Initial");
      f.addToPage(page, { x: 48, y: 680, width: 180, height: 22 });
    }
  });
  return doc.save();
}

async function createEncryptedMarkerPdf(): Promise<Buffer> {
  const base = Buffer.from(await createPlainPdf(["Confidential Encrypted Body"]));
  const latin1 = base.toString("latin1");
  const patched = latin1.replace(
    /\/Root\s+(\d+\s+\d+\s+R)/,
    "/Root $1 /Encrypt << /Filter /Standard /V 2 /R 3 /O (01234567890123456789012345678901) /U (01234567890123456789012345678901) /P -4 >>"
  );
  assert.notEqual(patched, latin1, "Failed to inject /Encrypt trailer marker into fixture PDF");
  return Buffer.from(patched, "latin1");
}

function createCidCjkPdf(): Buffer {
  // Minimal valid PDF using Adobe-GB1 CIDFont + UniGB-UTF16-H CMap encoding "中文测试"
  // UTF-16BE hex for "中文测试": 4E2D 6587 6D4B 8BD5
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UTF16-H /DescendantFonts [5 0 R] >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>\nendobj\n",
    "6 0 obj\n<< /Length 48 >>\nstream\nBT /F1 18 Tf 72 720 Td <4E2D65876D4B8BD5> Tj ET\nendstream\nendobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function extractTextWithPdfJs(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    ...resolvePdfJsNodeAssetOptions(),
    disableFontFace: true,
    useSystemFonts: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const chunks: string[] = [];
    for (let p = 1; p <= doc.numPages; p += 1) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      chunks.push(tc.items.map((it) => ("str" in it ? it.str : "")).join(""));
      page.cleanup();
    }
    return chunks.join("\n");
  } finally {
    await task.destroy();
  }
}

test("R1-P1-08: encrypted PDFs are rejected cleanly across UI & tool writes without modifying or trashing original file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-b2-enc-pdf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const encBytes = await createEncryptedMarkerPdf();
  const encPath = join(dir, "locked.pdf");
  const plainPath = join(dir, "plain.pdf");
  writeFileSync(encPath, encBytes);
  writeFileSync(plainPath, await createPlainPdf(["Plain Page 1"], true));

  const uiCtx = {
    safeSourcePath: encPath,
    safeProjectRoot: dir,
    resolveOutputPath: async (rel: string) => join(dir, rel),
    resolveMergeSourcePath: async (raw: string) => (raw.startsWith(dir) ? raw : join(dir, raw)),
  };

  const uiCases = [
    editPdfFromUi(
      {
        action: "annotate",
        filePath: encPath,
        projectRoot: dir,
        annotation: { page: 1, kind: "note", rect: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 }, note: "Hi" },
      },
      uiCtx
    ),
    editPdfFromUi(
      {
        action: "delete_annotation",
        filePath: encPath,
        projectRoot: dir,
        deleteAnnotation: { page: 1, indexOnPage: 0 },
      },
      uiCtx
    ),
    editPdfFromUi(
      { action: "fill_form", filePath: encPath, projectRoot: dir, fields: { signer: "A" } },
      uiCtx
    ),
    editPdfFromUi(
      { action: "reorder_rotate_delete", filePath: encPath, projectRoot: dir, rotations: { "1": 90 } },
      uiCtx
    ),
    editPdfFromUi({ action: "extract_pages", filePath: encPath, projectRoot: dir, pages: [1] }, uiCtx),
    editPdfFromUi(
      { action: "watermark_header_footer", filePath: encPath, projectRoot: dir, watermark: "DRAFT" },
      uiCtx
    ),
    editPdfFromUi(
      { action: "merge", filePath: plainPath, projectRoot: dir, mergePaths: [encPath] },
      { ...uiCtx, safeSourcePath: plainPath }
    ),
  ];

  for (const res of await Promise.all(uiCases)) {
    assert.equal(res.ok, false);
    assert.ok(res.error?.includes("Encrypted"), `Expected encrypted error, got: ${res.error}`);
  }
  assert.deepEqual(readFileSync(encPath), encBytes, "Original encrypted PDF bytes must stay untouched");

  let permitCalls = 0;
  const toolCtx = {
    projectRoot: dir,
    permit: async () => {
      permitCalls += 1;
      return true;
    },
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: () => {},
  };

  const toolCases = [
    executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "merge", paths: ["plain.pdf", "locked.pdf"] },
      toolCtx
    ),
    executePdfDocumentTool(PDF_EDIT_TOOL_NAME, { action: "split", path: "locked.pdf", pages: "1" }, toolCtx),
    executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "reorder_rotate_delete", path: "locked.pdf", rotations: { "1": 90 } },
      toolCtx
    ),
    executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "watermark_header_footer", path: "locked.pdf", watermark: "DRAFT" },
      toolCtx
    ),
    executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "fill_form", path: "locked.pdf", fields: { signer: "Bob" } },
      toolCtx
    ),
    executePdfDocumentTool(
      PDF_EDIT_TOOL_NAME,
      { action: "annotate", path: "locked.pdf", annotations: [{ page: 1, kind: "note", note: "Test" }] },
      toolCtx
    ),
  ];

  for (const res of await Promise.all(toolCases)) {
    assert.equal(res.isError, true);
    assert.ok(res.outputText.includes(ENCRYPTED_PDF_EDIT_ERROR), res.outputText);
  }
  assert.equal(permitCalls, 0, "Encrypted PDF rejection must happen before prompting for write permission");
  assert.deepEqual(readFileSync(encPath), encBytes);
});

test("R1-P1-08: enforces .pdf extension, MAX_PDF_READ_BYTES size limit, and concurrent withPathWriteLock serialization", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-b2-lock-pdf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const docPath = join(dir, "concurrent.pdf");
  const txtPath = join(dir, "notes.txt");
  const hugePath = join(dir, "oversized.pdf");
  writeFileSync(docPath, await createPlainPdf(["Page 1 Concurrent Test"]));
  writeFileSync(txtPath, "not a pdf");
  writeFileSync(hugePath, "");
  truncateSync(hugePath, MAX_PDF_READ_BYTES + 4096);

  const uiCtx = {
    safeSourcePath: docPath,
    safeProjectRoot: dir,
    resolveOutputPath: async (rel: string) => join(dir, rel),
    resolveMergeSourcePath: async (raw: string) => (raw.startsWith(dir) ? raw : join(dir, raw)),
  };

  // Non-.pdf & >120MB merge sources rejected in UI workbench
  const badExtUi = await editPdfFromUi(
    { action: "merge", filePath: docPath, projectRoot: dir, mergePaths: [txtPath] },
    uiCtx
  );
  assert.equal(badExtUi.ok, false);
  assert.match(badExtUi.error ?? "", /\.pdf/i);

  const hugeMergeUi = await editPdfFromUi(
    { action: "merge", filePath: docPath, projectRoot: dir, mergePaths: [hugePath] },
    uiCtx
  );
  assert.equal(hugeMergeUi.ok, false);
  assert.match(hugeMergeUi.error ?? "", /120 MB/i);

  // Non-.pdf & >120MB sources rejected in PDF edit tool resolveRead
  const toolCtx = {
    projectRoot: dir,
    permit: async () => true,
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: () => {},
  };
  const badExtTool = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    { action: "extract_pages", path: "notes.txt", pages: "1" },
    toolCtx
  );
  assert.equal(badExtTool.isError, true);
  assert.match(badExtTool.outputText, /\.pdf/i);

  const hugeTool = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    { action: "extract_pages", path: "oversized.pdf", pages: "1" },
    toolCtx
  );
  assert.equal(hugeTool.isError, true);
  assert.match(hugeTool.outputText, /120 MB/i);

  // Concurrent in-place UI edits serialize cleanly via withPathWriteLock (zero lost annotations)
  const uiConcurrent = await Promise.all(
    ["Alpha", "Beta", "Gamma"].map((label, idx) =>
      editPdfFromUi(
        {
          action: "annotate",
          filePath: docPath,
          projectRoot: dir,
          annotation: {
            page: 1,
            kind: "note",
            rect: { x: 0.1 + idx * 0.2, y: 0.2, w: 0.05, h: 0.05 },
            note: `Note-${label}`,
            author: label,
          },
        },
        uiCtx
      )
    )
  );
  for (const r of uiConcurrent) assert.equal(r.ok, true, r.error);

  // Concurrent in-place tool edits targeting the same file also serialize cleanly
  const toolConcurrent = await Promise.all(
    ["Delta", "Epsilon"].map((label) =>
      executePdfDocumentTool(
        PDF_EDIT_TOOL_NAME,
        {
          action: "annotate",
          path: "concurrent.pdf",
          outputPath: "concurrent.pdf",
          annotations: [{ page: 1, kind: "note", note: `Tool-${label}`, author: label }],
        },
        toolCtx
      )
    )
  );
  for (const r of toolConcurrent) assert.ok(!r.isError, r.outputText);

  const inspected = await inspectPdfDocument(docPath);
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.annotations.length, 5, "All 5 concurrent in-place annotations must be preserved");
  const contents = new Set(inspected.annotations.map((a) => a.contents));
  for (const expected of ["Note-Alpha", "Note-Beta", "Note-Gamma", "Tool-Delta", "Tool-Epsilon"]) {
    assert.ok(contents.has(expected), `Missing concurrent annotation ${expected}`);
  }
});

test("R4-P1-04: PdfJsNodeOptions returns pure filesystem paths with trailing '/' and CIDFont CJK PDFs parse across CoreOfficeWorker, PdfDocumentTools, and OfficeDocumentPaths", async (t) => {
  const opts = resolvePdfJsNodeAssetOptions({ bypassCache: true });
  assert.ok(opts.cMapUrl, "cMapUrl must be resolved");
  assert.equal(opts.cMapPacked, true);
  assert.ok(opts.standardFontDataUrl, "standardFontDataUrl must be resolved");
  assert.ok(!opts.cMapUrl.startsWith("file://"), `cMapUrl must be filesystem path, got: ${opts.cMapUrl}`);
  assert.ok(
    !opts.standardFontDataUrl.startsWith("file://"),
    `standardFontDataUrl must be filesystem path, got: ${opts.standardFontDataUrl}`
  );
  assert.ok(opts.cMapUrl.endsWith("/"), "cMapUrl must end with '/'");
  assert.ok(opts.standardFontDataUrl.endsWith("/"), "standardFontDataUrl must end with '/'");
  assert.ok(existsSync(join(opts.cMapUrl, "Adobe-GB1-UCS2.bcmap")));

  // Verify packaged process.resourcesPath/pdfjs takes precedence when present
  const fakeResDir = mkdtempSync(join(tmpdir(), "veloom-b2-res-"));
  t.after(() => rmSync(fakeResDir, { recursive: true, force: true }));
  const fakePdfJs = join(fakeResDir, "pdfjs");
  const fs = await import("node:fs");
  fs.mkdirSync(join(fakePdfJs, "cmaps"), { recursive: true });
  fs.mkdirSync(join(fakePdfJs, "standard_fonts"), { recursive: true });
  const packagedOpts = resolvePdfJsNodeAssetOptions({
    resourcesPath: fakeResDir,
    packageDir: null,
    bypassCache: true,
  });
  assert.equal(packagedOpts.cMapUrl, `${join(fakePdfJs, "cmaps")}/`);
  assert.equal(packagedOpts.standardFontDataUrl, `${join(fakePdfJs, "standard_fonts")}/`);
  assert.equal(packagedOpts.cMapPacked, true);

  // Verify CIDFont CJK PDF (Adobe-GB1 + UniGB-UTF16-H) parses cleanly in PdfDocumentTools, OfficeDocumentPaths, and CoreOfficeWorker
  const dir = mkdtempSync(join(tmpdir(), "veloom-b2-cid-cjk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cidPdfPath = join(dir, "cid_cjk.pdf");
  const cidBytes = createCidCjkPdf();
  writeFileSync(cidPdfPath, cidBytes);

  assert.equal(await detectPdfPageCount(cidPdfPath), 1);

  const toolCtx = {
    projectRoot: dir,
    permit: async () => true,
    denied: () => ({ isError: true, outputText: "denied" }),
    onWrite: () => {},
  };
  const readRes = await executePdfDocumentTool(PDF_READ_TOOL_NAME, { path: "cid_cjk.pdf" }, toolCtx);
  assert.ok(!readRes.isError, readRes.outputText);
  const readJson = JSON.parse(readRes.outputText) as { pages: Array<{ text: string }> };
  assert.match(readJson.pages[0]?.text ?? "", /中文测试/, "veloom_read_pdf must decode CIDFont CJK via CMap");

  // Also verify quote-located highlight works on CIDFont CJK PDF
  const annotRes = await executePdfDocumentTool(
    PDF_EDIT_TOOL_NAME,
    {
      action: "annotate",
      path: "cid_cjk.pdf",
      outputPath: "cid_cjk_annot.pdf",
      annotations: [{ page: 1, kind: "highlight", quote: "中文测试", note: "核对" }],
    },
    toolCtx
  );
  assert.ok(!annotRes.isError, annotRes.outputText);
  assert.equal(JSON.parse(annotRes.outputText).addedAnnotations, 1);

  // Verify CoreOfficeWorker.ts in an actual Worker thread decodes CIDFont CJK without ENOENT
  const workerPath = join(REPO_ROOT, "apps", "desktop", "src", "CoreOfficeWorker.ts");
  const workerOutput = await new Promise<{ text: string; partial: boolean } | null>(
    (resolvePromise, reject) => {
      const worker = new Worker(workerPath, {
        execArgv: [],
        workerData: { type: ".pdf", bytes: new Uint8Array(cidBytes) },
      });
      worker.once("message", (msg) => resolvePromise(msg));
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`CoreOfficeWorker exited with code ${code}`));
      });
    }
  );
  assert.ok(workerOutput, "CoreOfficeWorker must return extracted result (not null/ENOENT)");
  assert.match(
    workerOutput.text,
    /中文测试/,
    `CoreOfficeWorker must decode CJK CIDFont text, got: ${workerOutput.text}`
  );
});

test("R4-P1-07: embeds real CJK .ttc fonts accurately and fails closed (never overwrites user CJK text with 'VELOOM')", async (t) => {
  // 1. Fail-closed verification when zero CJK fonts are available
  const noFontDoc = await PDFDocument.create();
  noFontDoc.addPage([595, 842]);
  await assert.rejects(
    () =>
      applyPdfWatermarkHeaderFooter(noFontDoc, {
        watermark: "机密文件",
        header: "内部评审",
        footer: "严禁外传",
        fontCandidates: [],
      }),
    (err: unknown) => err instanceof Error && err.message === CJK_FONT_EMBED_UNAVAILABLE_ERROR
  );
  assert.throws(
    () => sanitizeAsciiFallback("机密文件", true),
    (err: unknown) => err instanceof Error && err.message === CJK_FONT_EMBED_UNAVAILABLE_ERROR
  );

  // Pure ASCII watermark still works even with empty CJK fontCandidates
  const asciiDoc = await PDFDocument.create();
  asciiDoc.addPage([595, 842]);
  const asciiRes = await applyPdfWatermarkHeaderFooter(asciiDoc, {
    watermark: "CONFIDENTIAL",
    header: "Review Copy",
    footer: "Draft",
    pageNumbers: true,
    fontCandidates: [],
  });
  assert.equal(asciiRes.pageCount, 1);
  assert.equal(asciiRes.unicodeFallbackUsed, false);
  const asciiExtracted = await extractTextWithPdfJs(await asciiDoc.save());
  assert.match(asciiExtracted, /CONFIDENTIAL/);
  assert.doesNotMatch(asciiExtracted, /VELOOM/);

  // 2. Real .ttc embedding (macOS STHeiti / Songti / Hiragino TTC or Linux Noto / WQY TTC)
  const ttcCandidates = [
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
  ].filter((p) => existsSync(p));

  const cjkDoc = await PDFDocument.create();
  cjkDoc.addPage([595, 842]);
  if (ttcCandidates.length > 0) {
    const embedded = await embedFontForText(cjkDoc, "机密文件 内部资料", {
      fontCandidates: [ttcCandidates[0]!],
    });
    assert.equal(embedded.isStandardFont, false);
    assert.equal(embedded.unicodeFallbackUsed, false);
    assert.equal(embedded.fontPath, ttcCandidates[0]);
  }

  const wmDoc = await PDFDocument.create();
  wmDoc.addPage([595, 842]);
  await applyPdfWatermarkHeaderFooter(wmDoc, {
    watermark: "机密文件",
    header: "内部评审稿",
    footer: "严禁外传",
    pageNumbers: true,
    ...(ttcCandidates.length > 0 ? { fontCandidates: [ttcCandidates[0]!] } : {}),
  });
  const savedCjk = await wmDoc.save();
  const extracted = await extractTextWithPdfJs(savedCjk);
  assert.match(extracted, /机密文件/, `Expected Chinese watermark in PDF, got: ${extracted}`);
  assert.match(extracted, /内部评审稿/, `Expected Chinese header in PDF, got: ${extracted}`);
  assert.match(extracted, /严禁外传/, `Expected Chinese footer in PDF, got: ${extracted}`);
  assert.doesNotMatch(extracted, /VELOOM/, "Must NEVER silently replace user CJK text with VELOOM");

  // 3. End-to-end UI workbench & tool watermark + CJK form fill
  const dir = mkdtempSync(join(tmpdir(), "veloom-b2-cjk-wm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdfPath = join(dir, "report.pdf");
  writeFileSync(pdfPath, await createPlainPdf(["Quarterly Report Body"], true));

  const uiCtx = {
    safeSourcePath: pdfPath,
    safeProjectRoot: dir,
    resolveOutputPath: async (rel: string) => join(dir, rel),
    resolveMergeSourcePath: async (raw: string) => join(dir, raw),
  };

  const uiRes = await editPdfFromUi(
    {
      action: "watermark_header_footer",
      filePath: pdfPath,
      projectRoot: dir,
      watermark: "机密文件",
      header: "季度复盘",
      footer: "仅供内部",
      pageNumbers: true,
      saveAsCopy: true,
    },
    uiCtx
  );
  assert.equal(uiRes.ok, true, uiRes.error);
  assert.ok(uiRes.savedPath);
  const uiText = await extractTextWithPdfJs(readFileSync(uiRes.savedPath));
  assert.match(uiText, /机密文件/);
  assert.doesNotMatch(uiText, /VELOOM/);

  const cjkFormRes = await editPdfFromUi(
    {
      action: "fill_form",
      filePath: pdfPath,
      projectRoot: dir,
      fields: { signer: "张伟" },
      saveAsCopy: true,
    },
    uiCtx
  );
  assert.equal(cjkFormRes.ok, true, cjkFormRes.error);
  assert.ok(cjkFormRes.savedPath);
  const cjkFormInspect = await inspectPdfDocument(cjkFormRes.savedPath);
  assert.equal(cjkFormInspect.formFields.find((f) => f.name === "signer")?.value, "张伟");
});

test("R5-P1-17: Vite UI build emits pdfjs cmaps and standard_fonts into dist/ui/pdfjs when built", () => {
  const distUiPdfjsCmaps = join(REPO_ROOT, "dist", "ui", "pdfjs", "cmaps");
  const distUiPdfjsFonts = join(REPO_ROOT, "dist", "ui", "pdfjs", "standard_fonts");
  if (!existsSync(join(REPO_ROOT, "dist", "ui", "index.html"))) {
    // Allow running unit tests standalone before build; full verification runs build first.
    return;
  }
  assert.ok(existsSync(distUiPdfjsCmaps), "dist/ui/pdfjs/cmaps must be emitted by ViteConfig.ts");
  assert.ok(existsSync(distUiPdfjsFonts), "dist/ui/pdfjs/standard_fonts must be emitted by ViteConfig.ts");
  const cmaps = readdirSync(distUiPdfjsCmaps).filter((f) => f.endsWith(".bcmap"));
  const fonts = readdirSync(distUiPdfjsFonts).filter((f) => /\.(?:pfb|ttf|otf)$/i.test(f));
  assert.ok(cmaps.length >= 100, `Expected >= 100 emitted .bcmap files, got ${cmaps.length}`);
  assert.ok(fonts.length >= 10, `Expected >= 10 emitted standard font files, got ${fonts.length}`);
});
