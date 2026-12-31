import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { readDocxBlocksFromPath } from "../apps/desktop/src/OfficePreviewWord.js";
import { formatFileAttachmentPromptRef } from "../apps/desktop/src/ChatAttachments.js";
import { compileFileAttachmentForPrompt } from "../apps/desktop/src/DocumentPromptCompiler.js";
import {
  promptAttachmentDocScopeSchema,
  promptAttachmentSchema,
} from "../apps/desktop/src/IpcAttachmentSchema.js";
import { WORKBENCH_IPC_SCHEMAS } from "../apps/desktop/src/IpcWorkbenchSchemas.js";
import { liteCommand } from "../packages/context-loom/src/lite/LoomCommandSchema.js";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
} from "../packages/shared/src/OfficeDeliverables.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  buildScopedAttachmentKey,
  buildScopedFileAttachment,
  dedupeScopedAttachments,
  expandScopedPageRanges,
  MAX_SCOPED_ATTACHMENT_PAGES,
  normalizeDocScope,
  normalizeScopedPages,
} from "../packages/shared/src/ScopedAttachmentHelpers.js";
import type { PromptAttachment } from "../packages/shared/src/Types.js";

async function buildSamplePdf(pageTexts: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pageTexts) {
    const page = doc.addPage([400, 300]);
    page.drawText(text, { x: 40, y: 200, size: 14, font });
    page.drawText("OUTSIDE_BOX", { x: 267, y: 20, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

test("ScopedAttachmentHelpers: page normalization, interval folding, key generation & deduplication", () => {
  assert.deepEqual(normalizeScopedPages([12, 13, 14]), { startPage: 12, endPage: 14 });
  assert.deepEqual(normalizeScopedPages([14, 12, 13, 13]), { startPage: 12, endPage: 14 });
  assert.deepEqual(normalizeScopedPages([7]), { startPage: 7, endPage: 7 });
  assert.deepEqual(normalizeScopedPages([6, 2, 5, 2]), { pages: [2, 5, 6] });
  assert.deepEqual(normalizeScopedPages([0, -3, Number.NaN]), {});

  // Cap at MAX_SCOPED_ATTACHMENT_PAGES (64)
  const manyNonContiguous = Array.from({ length: 80 }, (_, i) => i * 2 + 1);
  const capped = normalizeScopedPages(manyNonContiguous);
  assert.equal(capped.pages?.length, MAX_SCOPED_ATTACHMENT_PAGES);

  const sparse = normalizeDocScope({ kind: "pdf", pages: manyNonContiguous, label: "all odd pages" });
  assert.equal(expandScopedPageRanges(sparse).length, manyNonContiguous.length);
  assert.equal(expandScopedPageRanges(sparse).at(-1)?.[1], manyNonContiguous.at(-1));
  const longWord = (tail: string) =>
    buildScopedFileAttachment({
      filePath: "/proj/file.docx",
      name: "file.docx",
      docScope: {
        kind: "word",
        startParagraph: 3,
        endParagraph: 3,
        label: "Word",
        excerpt: "x".repeat(850) + tail,
      },
    });
  assert.notEqual(longWord("A").id, longWord("B").id);
  assert.ok(promptAttachmentSchema.safeParse(longWord("A")).success);
  // Interval expansion for minimal contiguous reads
  assert.deepEqual(expandScopedPageRanges({ startPage: 12, endPage: 15 }), [[12, 15]]);
  assert.deepEqual(expandScopedPageRanges({ startPage: 4 }), [[4, 4]]);
  assert.deepEqual(expandScopedPageRanges({ pages: [2, 5, 6, 9, 10] }), [
    [2, 2],
    [5, 6],
    [9, 10],
  ]);

  // Swapped bounds & contiguous pages inside normalizeDocScope
  const folded = normalizeDocScope({
    kind: "pdf",
    pages: [5, 3, 4],
    label: "  Pages 3-5  ",
  });
  assert.equal(folded.startPage, 3);
  assert.equal(folded.endPage, 5);
  assert.equal(folded.pages, undefined);
  assert.equal(folded.label, "Pages 3-5");

  // Deduplication keeps distinct scopes on the same file, collapses identical scopes
  const pdfP2A = buildScopedFileAttachment({
    filePath: "/proj/spec.pdf",
    name: "spec.pdf",
    docScope: { kind: "pdf", startPage: 2, endPage: 2, label: "p.2" },
  });
  const pdfP2B = buildScopedFileAttachment({
    filePath: "/proj/spec.pdf",
    name: "spec.pdf",
    docScope: { kind: "pdf", pages: [2], label: "Page 2" },
  });
  const pdfP5 = buildScopedFileAttachment({
    filePath: "/proj/spec.pdf",
    name: "spec.pdf",
    docScope: { kind: "pdf", startPage: 5, endPage: 7, label: "p.5-7" },
  });
  const wholePdf: PromptAttachment = {
    id: "file:/proj/spec.pdf",
    kind: "file",
    name: "spec.pdf",
    path: "/proj/spec.pdf",
  };
  assert.equal(buildScopedAttachmentKey(pdfP2A), buildScopedAttachmentKey(pdfP2B));
  assert.notEqual(buildScopedAttachmentKey(pdfP2A), buildScopedAttachmentKey(pdfP5));
  assert.notEqual(buildScopedAttachmentKey(pdfP2A), buildScopedAttachmentKey(wholePdf));

  const deduped = dedupeScopedAttachments([pdfP2A, pdfP2B, pdfP5, wholePdf]);
  assert.equal(deduped.length, 3);

  // Mindmap nodeIds dedupe regardless of order
  const mmA: PromptAttachment = {
    id: "mm-1",
    kind: "file",
    name: "plan.vmap",
    path: "/proj/plan.vmap",
    nodeIds: ["n2", "n1"],
  };
  const mmB: PromptAttachment = {
    id: "mm-2",
    kind: "file",
    name: "plan.vmap",
    path: "/proj/plan.vmap",
    nodeIds: ["n1", "n2"],
  };
  assert.equal(dedupeScopedAttachments([mmA, mmB]).length, 1);
});

test("Zod schemas validate docScope strictly across chat, detached workbench forwardToMainChat, and Loomi", () => {
  const validScopes = [
    { kind: "pdf", startPage: 12, endPage: 15, label: "第 12–15 页" },
    { kind: "pdf", pages: [2, 5, 6], label: "已选 3 页" },
    {
      kind: "ppt",
      pageRanges: [
        [1, 39],
        [41, 66],
      ],
      label: "65 slides",
    },
    { kind: "spreadsheet", selectedRows: [2, 4], range: "A2:B4", label: "Selected rows" },
    {
      kind: "pdf",
      startPage: 3,
      endPage: 3,
      regionRect: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 },
      excerpt: "clause text",
      label: "第 3 页选区",
    },
    { kind: "spreadsheet", sheet: "Q4明细", range: "B4:F18", label: "Q4明细!B4:F18" },
    { kind: "word", startParagraph: 8, endParagraph: 10, excerpt: "summary", label: "第 8–10 段" },
    { kind: "ppt", pages: [1, 4, 7], label: "第 1, 4, 7 页" },
    { kind: "text", startLine: 10, endLine: 25, label: "第 10–25 行" },
  ];

  for (const scope of validScopes) {
    assert.equal(
      promptAttachmentDocScopeSchema.safeParse(scope).success,
      true,
      `Expected valid scope to pass: ${JSON.stringify(scope)}`
    );
    assert.equal(
      promptAttachmentSchema.safeParse({
        id: "att-1",
        kind: "file",
        name: "doc.pdf",
        path: "/proj/doc.pdf",
        docScope: scope,
      }).success,
      true
    );
  }

  // Invalid scopes rejected
  const invalidScopes = [
    { kind: "pdf", startPage: 0, label: "p0" },
    { kind: "pdf", startPage: 5, endPage: 2, label: "inverted" },
    { kind: "pdf", pages: [], label: "empty pages" },
    { kind: "pdf", pages: Array.from({ length: 65 }, (_, i) => i + 1), label: "too many pages" },
    { kind: "pdf", startPage: 1, regionRect: { x: 0.8, y: 0.1, w: 0.5, h: 0.2 }, label: "oob rect" },
    { kind: "pdf", startPage: 1, regionRect: { x: 0.1, y: 0.1, w: 0, h: 0.2 }, label: "zero width" },
    { kind: "word", startParagraph: 10, endParagraph: 4, label: "inverted para" },
    { kind: "text", startLine: 20, endLine: 10, label: "inverted line" },
    { kind: "pdf", startPage: 1, label: "   " },
    { kind: "archive", label: "unknown kind" },
    { kind: "pdf", startPage: 1, label: "p1", unexpectedField: true },
  ];
  for (const bad of invalidScopes) {
    assert.equal(
      promptAttachmentDocScopeSchema.safeParse(bad).success,
      false,
      `Expected invalid scope to fail: ${JSON.stringify(bad)}`
    );
  }

  // Detached workbench forwardToMainChat carries docScope cleanly
  const forwardSchema = WORKBENCH_IPC_SCHEMAS["veloom:workbench:forwardToMainChat"]!;
  assert.equal(
    forwardSchema.safeParse([
      {
        sourceWindowId: "det-1",
        projectId: "p1",
        projectRoot: "/proj",
        projectName: "Demo",
        action: {
          type: "attach_file",
          filePath: "/proj/report.xlsx",
          relativePath: "report.xlsx",
          name: "report.xlsx",
          attachment: {
            id: "file:/proj/report.xlsx::scope:spreadsheet|sheet=Q4|range=B4:F18",
            kind: "file",
            name: "report.xlsx",
            path: "/proj/report.xlsx",
            docScope: { kind: "spreadsheet", sheet: "Q4", range: "B4:F18", label: "Q4!B4:F18" },
          },
        },
      },
    ]).success,
    true
  );

  // Loomi foreground chat command accepts docScope cleanly
  assert.equal(
    liteCommand.safeParse({
      op: "chat",
      domain: "work",
      text: "Review these pages",
      attachments: [
        {
          id: "file:/proj/whitepaper.pdf::scope:pdf|pages=2,5",
          kind: "file",
          name: "whitepaper.pdf",
          path: "/proj/whitepaper.pdf",
          docScope: { kind: "pdf", pages: [2, 5], label: "p.2,5" },
        },
      ],
    }).success,
    true
  );
});

test("DocumentPromptCompiler & ChatAttachments compile PDF, Spreadsheet, Word, PPTX, and Markdown/Text docScope accurately", async () => {
  const root = await mkdtemp(join(tmpdir(), "veloom-wave3-scoped-"));
  try {
    const access = {
      projectRoot: root,
      authorizedLocalPaths: new Set<string>(),
      assertInsideProject: (targetPath: string, projectRoot: string) =>
        resolveProjectPath(projectRoot, targetPath, false),
    };

    // 1. PDF (4 pages)
    const pdfPath = join(root, "contract.pdf");
    await writeFile(
      pdfPath,
      await buildSamplePdf([
        "PDF_PAGE_ONE_ALPHA",
        "PDF_PAGE_TWO_BETA",
        "PDF_PAGE_THREE_GAMMA",
        "PDF_PAGE_FOUR_DELTA",
      ])
    );

    const pdfRangeCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pdfPath,
        name: "contract.pdf",
        relativePath: "contract.pdf",
        docScope: { kind: "pdf", startPage: 2, endPage: 3, label: "第 2–3 页" },
      }),
    });
    assert.ok(pdfRangeCompiled.textRef.includes("局部引用: 第 2–3 页"));
    assert.ok(pdfRangeCompiled.textRef.includes("PDF_PAGE_TWO_BETA"));
    assert.ok(pdfRangeCompiled.textRef.includes("PDF_PAGE_THREE_GAMMA"));
    assert.ok(!pdfRangeCompiled.textRef.includes("PDF_PAGE_ONE_ALPHA"));
    assert.ok(!pdfRangeCompiled.textRef.includes("PDF_PAGE_FOUR_DELTA"));

    // Non-contiguous PDF pages [1, 4]
    const pdfMultiCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pdfPath,
        name: "contract.pdf",
        relativePath: "contract.pdf",
        docScope: { kind: "pdf", pages: [1, 4], label: "已选 2 页 (1, 4)" },
      }),
    });
    assert.ok(pdfMultiCompiled.textRef.includes("PDF_PAGE_ONE_ALPHA"));
    assert.ok(pdfMultiCompiled.textRef.includes("PDF_PAGE_FOUR_DELTA"));
    assert.ok(!pdfMultiCompiled.textRef.includes("PDF_PAGE_TWO_BETA"));
    assert.ok(!pdfMultiCompiled.textRef.includes("PDF_PAGE_THREE_GAMMA"));

    // PDF visual regionRect + excerpt
    const pdfRegionCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pdfPath,
        name: "contract.pdf",
        relativePath: "contract.pdf",
        docScope: {
          kind: "pdf",
          startPage: 2,
          endPage: 2,
          regionRect: { x: 0.1, y: 0.15, w: 0.5, h: 0.35 },
          excerpt: "PDF_PAGE_TWO_CLAUSE",
          label: "第 2 页框选",
        },
      }),
    });
    assert.ok(pdfRegionCompiled.textRef.includes("视觉框选区域: page=2"));
    assert.ok(pdfRegionCompiled.textRef.includes("x=10.0%"));
    assert.ok(pdfRegionCompiled.textRef.includes("PDF_PAGE_TWO_CLAUSE"));
    assert.ok(pdfRegionCompiled.textRef.includes("PDF_PAGE_TWO_BETA"));
    assert.ok(!pdfRegionCompiled.textRef.includes("PDF_PAGE_ONE_ALPHA"));

    assert.ok(!pdfRegionCompiled.textRef.includes("OUTSIDE_BOX"));
    assert.equal(pdfRegionCompiled.images.length, 1);
    const pdfTextOnly = await formatFileAttachmentPromptRef({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pdfPath,
        name: "contract.pdf",
        relativePath: "contract.pdf",
        docScope: {
          kind: "pdf",
          startPage: 2,
          endPage: 2,
          regionRect: { x: 0.1, y: 0.15, w: 0.5, h: 0.35 },
          label: "Region",
        },
      }),
    });
    assert.match(pdfTextOnly, /PDF_PAGE_TWO_BETA/);
    assert.doesNotMatch(pdfTextOnly, /OUTSIDE_BOX/);
    const manyPath = join(root, "many.pdf");
    await writeFile(
      manyPath,
      await buildSamplePdf(Array.from({ length: 66 }, (_, i) => `PAGE_${i + 1}_CONTENT`))
    );
    const many = await formatFileAttachmentPromptRef({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: manyPath,
        name: "many.pdf",
        relativePath: "many.pdf",
        docScope: {
          kind: "pdf",
          pageRanges: [
            [1, 39],
            [41, 66],
          ],
          label: "65 pages",
        },
      }),
    });
    assert.match(many, /PAGE_66_CONTENT/);
    assert.doesNotMatch(many, /PAGE_40_CONTENT/);

    // 2. Spreadsheet (.xlsx with 2 sheets)
    const xlsxPath = join(root, "budget.xlsx");
    await writeFile(
      xlsxPath,
      await generateXlsxBuffer({
        title: "Budget",
        sheets: [
          {
            name: "Summary",
            headers: ["Item", "Total"],
            rows: [["SUMMARY_ONLY_ROW", "999"]],
          },
          {
            name: "Q4明细",
            headers: ["编号", "科目", "金额", "备注"],
            rows: [
              ["R1", "SCOPED_ITEM_A", "12000", "OUT_OF_COL_D"],
              ["R2", "SCOPED_ITEM_B", "25000", "OUT_OF_COL_D2"],
              ["R3", "OUT_OF_ROW_ITEM", "99999", "SKIP"],
            ],
          },
        ],
      })
    );
    const sheetCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: xlsxPath,
        name: "budget.xlsx",
        relativePath: "budget.xlsx",
        docScope: { kind: "spreadsheet", sheet: "Q4明细", range: "B2:C3", label: "Q4明细!B2:C3" },
      }),
    });
    assert.ok(sheetCompiled.textRef.includes("局部引用: Q4明细!B2:C3"));
    assert.ok(sheetCompiled.textRef.includes("SCOPED_ITEM_A"));
    assert.ok(sheetCompiled.textRef.includes("SCOPED_ITEM_B"));
    assert.ok(!sheetCompiled.textRef.includes("SUMMARY_ONLY_ROW"));
    assert.ok(!sheetCompiled.textRef.includes("OUT_OF_ROW_ITEM"));
    assert.ok(!sheetCompiled.textRef.includes("OUT_OF_COL_D"));

    // 3. Word (.docx with multiple paragraphs)
    const filtered = buildScopedFileAttachment({
      filePath: xlsxPath,
      name: "budget.xlsx",
      relativePath: "budget.xlsx",
      docScope: {
        kind: "spreadsheet",
        sheet: "Q4明细",
        range: "B2:C4",
        selectedRows: [4, 2],
        label: "Filtered",
      },
    });
    for (const text of [
      (await compileFileAttachmentForPrompt({ ...access, attachment: filtered })).textRef,
      await formatFileAttachmentPromptRef({ ...access, attachment: filtered }),
    ]) {
      assert.match(text, /SCOPED_ITEM_A/);
      assert.match(text, /OUT_OF_ROW_ITEM/);
      assert.doesNotMatch(text, /SCOPED_ITEM_B/);
    }

    const tablePath = join(root, "table.docx");
    await writeFile(
      tablePath,
      await generateDocxBuffer({
        title: "Table",
        includeCover: false,
        sections: [
          { paragraphs: ["INTRO"], table: { headers: ["H1", "H2"], rows: [["CELL_A", "CELL_B"]] } },
          { paragraphs: ["AFTER_TABLE", "AFTER_SECOND", "OUTSIDE_END"] },
        ],
      })
    );
    const { blocks } = await readDocxBlocksFromPath(tablePath);
    const first = blocks.find((block) => block.text === "AFTER_TABLE")!;
    const second = blocks.find((block) => block.text === "AFTER_SECOND")!;
    const table = blocks.find((block) => block.type === "table")!;
    assert.deepEqual(table.cellParagraphs?.[1]?.[1], [5, 5]);
    assert.equal(first.startParagraph, 7);
    assert.equal(second.endParagraph, 8);
    const selected = await formatFileAttachmentPromptRef({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: tablePath,
        name: "table.docx",
        relativePath: "table.docx",
        docScope: {
          kind: "word",
          startParagraph: first.startParagraph,
          endParagraph: second.endParagraph,
          label: "selection",
        },
      }),
    });
    assert.match(selected, /AFTER_TABLE/);
    assert.match(selected, /AFTER_SECOND/);
    assert.doesNotMatch(selected, /INTRO|CELL_|H2|OUTSIDE_END/);

    const legacySelection = await formatFileAttachmentPromptRef({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: tablePath,
        name: "table.docx",
        relativePath: "table.docx",
        docScope: { kind: "word", label: "Unlocated selection", excerpt: "AFTER_TABLE" },
      }),
    });
    assert.match(legacySelection, /AFTER_TABLE/);
    assert.doesNotMatch(legacySelection, /INTRO|OUTSIDE_END/);

    const docxPath = join(root, "proposal.docx");
    await writeFile(
      docxPath,
      await generateDocxBuffer({
        title: "DOCX_TITLE_PARA",
        includeCover: false,
        sections: [
          {
            paragraphs: [
              "WORD_PARA_ONE",
              "WORD_PARA_TWO",
              "WORD_PARA_THREE_TARGET",
              "WORD_PARA_FOUR_TARGET",
              "WORD_PARA_FIVE",
            ],
          },
        ],
      })
    );
    const wordCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: docxPath,
        name: "proposal.docx",
        relativePath: "proposal.docx",
        docScope: { kind: "word", startParagraph: 3, endParagraph: 4, label: "第 3–4 段" },
      }),
    });
    assert.ok(wordCompiled.textRef.includes("局部引用: 第 3–4 段"));
    assert.ok(wordCompiled.textRef.includes("WORD_PARA_THREE_TARGET"));
    assert.ok(wordCompiled.textRef.includes("WORD_PARA_FOUR_TARGET"));
    assert.ok(!wordCompiled.textRef.includes("WORD_PARA_ONE"));
    assert.ok(!wordCompiled.textRef.includes("WORD_PARA_FIVE"));

    // 4. PowerPoint (.pptx with 4 slides)
    const pptxPath = join(root, "roadmap.pptx");
    await writeFile(
      pptxPath,
      await generatePptxBuffer({
        title: "SLIDE_ONE_COVER",
        slides: [
          { layout: "title", title: "SLIDE_ONE_COVER" },
          { layout: "bullets", title: "SLIDE_TWO_TARGET", bullets: ["SLIDE_TWO_BULLET"] },
          { layout: "bullets", title: "SLIDE_THREE_SKIP", bullets: ["SLIDE_THREE_BULLET"] },
          { layout: "bullets", title: "SLIDE_FOUR_TARGET", bullets: ["SLIDE_FOUR_BULLET"] },
        ],
      })
    );
    const pptCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pptxPath,
        name: "roadmap.pptx",
        relativePath: "roadmap.pptx",
        docScope: { kind: "ppt", pages: [2, 4], label: "第 2, 4 页" },
      }),
    });
    assert.ok(pptCompiled.textRef.includes("局部引用: 第 2, 4 页"));
    assert.ok(pptCompiled.textRef.includes("SLIDE_TWO_TARGET"));
    assert.ok(pptCompiled.textRef.includes("SLIDE_FOUR_TARGET"));
    assert.ok(!pptCompiled.textRef.includes("SLIDE_ONE_COVER"));
    assert.ok(!pptCompiled.textRef.includes("SLIDE_THREE_SKIP"));
    const slideRanges = await formatFileAttachmentPromptRef({
      ...access,
      attachment: buildScopedFileAttachment({
        filePath: pptxPath,
        name: "roadmap.pptx",
        relativePath: "roadmap.pptx",
        docScope: {
          kind: "ppt",
          label: "Sparse",
          pageRanges: [
            [1, 2],
            [4, 4],
          ],
        },
      }),
    });
    assert.match(slideRanges, /SLIDE_TWO_TARGET/);
    assert.match(slideRanges, /SLIDE_FOUR_TARGET/);
    assert.doesNotMatch(slideRanges, /SLIDE_THREE_SKIP/);

    // 5. Markdown/Text (.md with 8 lines) — scoped ref must NOT dump entire markdown file
    const mdPath = join(root, "notes.md");
    await writeFile(
      mdPath,
      [
        "LINE_1_HEAD",
        "LINE_2_INTRO",
        "LINE_3_CTX",
        "LINE_4_TARGET_START",
        "LINE_5_TARGET_MID",
        "LINE_6_TARGET_END",
        "LINE_7_AFTER",
        "LINE_8_TAIL",
      ].join("\n"),
      "utf8"
    );
    const mdAttachment = buildScopedFileAttachment({
      filePath: mdPath,
      name: "notes.md",
      relativePath: "notes.md",
      docScope: { kind: "text", startLine: 4, endLine: 6, label: "第 4–6 行" },
    });
    const mdCompiled = await compileFileAttachmentForPrompt({
      ...access,
      attachment: mdAttachment,
    });
    assert.ok(mdCompiled.textRef.includes("局部引用: 第 4–6 行"));
    assert.ok(mdCompiled.textRef.includes("LINE_4_TARGET_START"));
    assert.ok(mdCompiled.textRef.includes("LINE_6_TARGET_END"));
    assert.ok(!mdCompiled.textRef.includes("LINE_1_HEAD"));
    assert.ok(!mdCompiled.textRef.includes("LINE_8_TAIL"));

    // Also verify ChatAttachments.formatFileAttachmentPromptRef respects docScope
    const formattedRef = await formatFileAttachmentPromptRef({
      ...access,
      attachment: mdAttachment,
    });
    assert.ok(formattedRef.includes("局部引用: 第 4–6 行"));
    assert.ok(formattedRef.includes("LINE_4_TARGET_START"));
    assert.ok(!formattedRef.includes("LINE_1_HEAD"));
  } finally {
    await moveToSystemTrash(root);
  }
});
