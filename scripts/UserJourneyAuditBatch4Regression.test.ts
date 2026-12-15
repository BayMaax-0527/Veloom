import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMindMapDocument, generateMindMapJson } from "../packages/shared/src/MindmapGenerator.js";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
} from "../packages/shared/src/OfficeDeliverables.js";
import {
  editDocxInPlace,
  editPptxInPlace,
  editXlsxInPlace,
} from "../packages/shared/src/OfficeInPlaceEditor.js";
import { OFFICE_TOOL_NAMES } from "../packages/workspace-mcp/src/OfficeWriteApproval.js";
import { readPptxSlides, readWordBlocks } from "../apps/desktop/src/OfficePreview.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import {
  stopAllPooledFileWatchers,
  unwatchPooledProjectFile,
  watchPooledProjectFile,
  type FileWatcherHost,
} from "../apps/desktop/src/FileWatcherPool.js";

test("P0-4: editXlsxInPlace supports insert_rows with formula shift, optional default sheet, add_sheet name alias, and rename_sheet from/to aliases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-b4-xlsx-"));
  try {
    const file = join(dir, "budget.xlsx");
    const buf = await generateXlsxBuffer({
      title: "Budget",
      sheets: [
        {
          name: "预算明细",
          headers: ["项目", "金额"],
          rows: [
            ["服务器", 100],
            ["带宽", 200],
            ["合计", "=SUM(B2:B3)"],
          ],
        },
      ],
    });
    await writeFile(file, buf);

    const res = await editXlsxInPlace(file, [
      { op: "insert_rows", beforeRow: 3, rows: [["存储", 50]] },
      { op: "set_cell", cell: "A2", value: "云服务器" },
      { op: "add_sheet", name: "附录", headers: ["说明"], rows: [["V2"]] },
      { op: "rename_sheet", from: "预算明细", to: "年度预算" },
    ]);

    assert.equal(res.ok, true);
    assert.equal(res.appliedOps, 4);
    const preview = await readSpreadsheetPreview(file);
    assert.deepEqual(
      preview.sheets.map((s) => s.name),
      ["年度预算", "附录"]
    );
    assert.equal(preview.sheets[0]?.rows[1]?.[0], "云服务器");
    assert.equal(preview.sheets[0]?.rows[2]?.[0], "存储");
    assert.equal(preview.sheets[0]?.rows[3]?.[0], "带宽");

    // Verify formula in shifted total row updated B2:B3 -> B2:B4
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(await readFile(file));
    const sheetXml = await zip.file("xl/worksheets/sheet1.xml")?.async("text");
    assert.ok(sheetXml?.includes("SUM(B2:B4)"), `Expected shifted formula SUM(B2:B4), got: ${sheetXml}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P0-4: editDocxInPlace supports append_paragraph heading alias (h1..h3 / Heading2)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-b4-docx-"));
  try {
    const file = join(dir, "plan.docx");
    await writeFile(
      file,
      await generateDocxBuffer({
        title: "项目方案",
        includeCover: false,
        markdown: "初始正文段落",
      })
    );
    const res = await editDocxInPlace(file, [
      { op: "append_paragraph", text: "新增二级章节", heading: "h2" },
      { op: "append_paragraph", text: "章节说明内容" },
    ]);
    assert.equal(res.appendedParagraphs, 2);
    const parsed = await readWordBlocks(file);
    assert.ok(parsed.blocks.some((b) => b.text.includes("新增二级章节")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-3: editPptxInPlace supports cross-run replace_text, update_slide, add_slide, and delete_slide", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-b4-pptx-"));
  try {
    const file = join(dir, "deck.pptx");
    await writeFile(
      file,
      await generatePptxBuffer({
        title: "季度汇报",
        slides: [
          { title: "第一页：旧版目标", bullets: ["完成 Alpha 交付", "指标达成 80%"], notes: "备注旧词" },
          { title: "第二页：待删除页", bullets: ["临时占位"] },
        ],
      })
    );

    const res = await editPptxInPlace(file, [
      { op: "replace_text", find: "旧版目标", replace: "新版战略" },
      { op: "replace_text", find: "备注旧词", replace: "备注新词", includeNotes: true },
      { op: "update_slide", slideNumber: 2, bullets: ["完成 Beta 正式版", "指标达成 98%"] },
      {
        op: "add_slide",
        afterSlideNumber: 2,
        title: "新增里程碑页",
        bullets: ["Q3 全面上线"],
        notes: "新增页备注",
      },
      { op: "delete_slide", slideNumber: 4 },
    ]);

    assert.equal(res.ok, true);
    assert.ok(res.appliedOps >= 4);
    const preview = await readPptxSlides(file);
    assert.equal(preview.slides.length, 3);
    assert.equal(preview.slides[1]?.title, "第一页：新版战略");
    assert.ok(preview.slides[1]?.blocks.some((b) => b.text.includes("完成 Beta 正式版")));
    assert.ok(preview.slides[1]?.notes.includes("备注新词"));
    assert.equal(preview.slides[2]?.title, "新增里程碑页");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-6: veloom_generate_mindmap & Office generators emit deliverable locations and register in OFFICE_TOOL_NAMES", async () => {
  assert.ok(OFFICE_TOOL_NAMES.includes("veloom_edit_pptx"));
  assert.ok(OFFICE_TOOL_NAMES.includes("veloom_generate_mindmap"));

  const doc = buildMindMapDocument({
    title: "产品架构",
    markdown: "- 核心引擎\n  - 多模型网关\n  - 原位办公编辑\n- 用户体验",
  });
  assert.equal(doc.nodes[doc.rootId]?.label, "产品架构");
  assert.ok(Object.keys(doc.nodes).length >= 5);
  const rawJson = generateMindMapJson({
    title: "导图测试",
    branches: [{ label: "分支A", children: [{ label: "子节点1" }] }],
  });
  assert.ok(rawJson.json.includes("分支A"));

  const dir = await realpath(await mkdtemp(join(tmpdir(), "vl-b4-tools-")));
  try {
    const written: string[] = [];
    const toolset = await buildApiWorkspaceToolset({
      projectRoot: dir,
      projectName: "TestProj",
      draftsDir: join(dir, ".drafts"),
      listMcpServers: async () => [],
      authorize: async () => true,
      onDraft: async () => {},
      onWrite: (p) => written.push(p),
    });
    try {
      const vmapRes = await toolset.executeTool("veloom_generate_mindmap", {
        path: "maps/roadmap",
        title: "2027 路线图",
        markdown: "- 阶段一\n- 阶段二",
      });
      assert.ok(!vmapRes.isError, vmapRes.outputText);
      assert.equal(vmapRes.locations?.length, 1);
      assert.ok(vmapRes.locations?.[0]?.path.endsWith("roadmap.vmap"));

      const docxRes = await toolset.executeTool("veloom_generate_docx", {
        path: "docs/report.docx",
        title: "测试报告",
        markdown: "# 摘要\n\n正文内容。",
      });
      assert.ok(!docxRes.isError, docxRes.outputText);
      assert.equal(docxRes.locations?.length, 1);
      assert.ok(docxRes.locations?.[0]?.path.endsWith("report.docx"));
      assert.equal(written.length, 2);
    } finally {
      await toolset.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-4: watchProjectFile & unwatchProjectFile maintain ref-counted multi-watcher pool without premature teardown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vl-b4-watch-"));
  const rt: FileWatcherHost & { fileWatchers: NonNullable<FileWatcherHost["fileWatchers"]> } = {
    activeFileWatcher: null,
    fileWatchers: new Map(),
  };
  try {
    const fileA = join(dir, "a.md");
    const fileB = join(dir, "b.md");
    await writeFile(fileA, "A");
    await writeFile(fileB, "B");

    // SpaceView watches A, RightPane also watches A and B
    watchPooledProjectFile(rt, fileA, () => {});
    watchPooledProjectFile(rt, fileA, () => {});
    watchPooledProjectFile(rt, fileB, () => {});
    assert.equal(rt.fileWatchers.size, 2);
    assert.equal(rt.fileWatchers.get(fileA)?.refCount, 2);
    assert.equal(rt.fileWatchers.get(fileB)?.refCount, 1);

    // RightPane closes A -> SpaceView's watcher on A stays alive (refCount = 1), B stays alive
    unwatchPooledProjectFile(rt, fileA);
    assert.equal(rt.fileWatchers.has(fileA), true);
    assert.equal(rt.fileWatchers.get(fileA)?.refCount, 1);
    assert.equal(rt.fileWatchers.has(fileB), true);

    // RightPane closes B -> B watcher closes, A remains watched
    unwatchPooledProjectFile(rt, fileB);
    assert.equal(rt.fileWatchers.has(fileB), false);
    assert.equal(rt.fileWatchers.has(fileA), true);

    stopAllPooledFileWatchers(rt);
    assert.equal(rt.fileWatchers.size, 0);
  } finally {
    stopAllPooledFileWatchers(rt);
    await rm(dir, { recursive: true, force: true });
  }
});
