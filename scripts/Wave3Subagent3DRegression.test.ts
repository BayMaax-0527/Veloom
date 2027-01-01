import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DOMParser } from "@xmldom/xmldom";
import JSZip from "jszip";
import { validateAndRenderDispatchArgv } from "../apps/desktop/src/CoreDeliveryPlugin.js";
import { makeCanvasDraft } from "../packages/shared/src/CanvasState.js";
import { rasterizeVeloomChartToPng } from "../packages/shared/src/ChartRasterizer.js";
import { parseScaledBigInt } from "../packages/shared/src/charts/ChartFormat.js";
import { prepareVeloomChartBlock } from "../packages/shared/src/charts/ChartSchema.js";
import { renderVeloomChartScene } from "../packages/shared/src/charts/ChartSvgRender.js";
import { editDelimitedBuffer } from "../packages/shared/src/DelimitedInPlaceEditor.js";
import { createTextRuns } from "../packages/shared/src/DocxBlockOps.js";
import { registerI18nMessages, translateKey } from "../packages/shared/src/I18nRuntime.js";
import {
  createDefaultMindMap,
  parseMindMapJson,
  serializeMindMapToPlaybook,
} from "../packages/shared/src/MindmapCore.js";
import {
  applySelectedMindMapDiffs,
  diffMindMapDocuments,
  parseMindMapDraftItems,
} from "../packages/shared/src/MindmapDiff.js";
import { buildMindMapDocument } from "../packages/shared/src/MindmapGenerator.js";
import { officeEditPreview } from "../packages/shared/src/OfficeEditPreview.js";
import { clearDependentCaches } from "../packages/shared/src/OfficeFormulaCaches.js";
import { OfficeWorkbookPackage } from "../packages/shared/src/OfficeWorkbookPackage.js";
import { deleteCols } from "../packages/shared/src/OfficeWorksheetColOps.js";
import { deleteRows, updateStructuralFormulas } from "../packages/shared/src/OfficeWorksheetStructure.js";
import { editPptxInPlace } from "../packages/shared/src/PptxInPlaceEditor.js";
import { updatePptxTableCell } from "../packages/shared/src/PptxTableAndMediaOps.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  buildDocScopeKey,
  normalizeDocScope,
  validPageRanges,
} from "../packages/shared/src/ScopedAttachmentHelpers.js";
import { surfaceProgress } from "../packages/shared/src/surface/SurfaceStream.js";
import { sanitizeBlocksForPersistence } from "../packages/shared/src/Timeline.js";
import {
  loadRowsFromWorkspaceFile,
  validateAndPrepareChart,
  // @ts-expect-error -- ESM helper without .d.ts
} from "../plugins/templates/charts/mcp/ChartsMcpValidator.mjs";

test("P2-R1-E-P1-4 & P3-1: ChartsMcpValidator validates normRows after f.name->f.id resolution and extends >16 colors", () => {
  assert.throws(
    () =>
      validateAndPrepareChart({
        title: "Neg pie",
        definition: { type: "pie", xField: "类别", yFields: [{ field: "数值" }] },
        fields: [
          { id: "c", name: "类别", type: "text" },
          { id: "v", name: "数值", type: "number" },
        ],
        rows: [
          { 类别: "A", 数值: 10 },
          { 类别: "B", 数值: -5 },
        ],
      }),
    /负值/
  );

  const heat = validateAndPrepareChart({
    title: "Valid heat",
    definition: { type: "heatmap", xField: "X", seriesField: "S", yFields: [{ field: "V" }] },
    fields: [
      { id: "x", name: "X", type: "text" },
      { id: "s", name: "S", type: "text" },
      { id: "v", name: "V", type: "number" },
    ],
    rows: [
      { X: "Q1", S: "A", V: 1 },
      { X: "Q2", S: "A", V: 2 },
    ],
  });
  assert.equal(heat.data.rows.length, 2);

  const manyRows = Array.from({ length: 18 }, (_, i) => ({ cat: `C${i}`, val: i + 1 }));
  const manyChart = validateAndPrepareChart({
    title: "18 categories",
    definition: { type: "column", xField: "cat", yFields: [{ field: "val" }] },
    rows: manyRows,
  });
  assert.equal(new Set(Object.values(manyChart.categoryColors)).size, 18);
});

test("P2-R1-E-P1-5 & P2-11: Mindmap sanitizes URLs, blocks prototype keys, remaps colliding IDs, and parses H1 without fences", () => {
  const base = createDefaultMindMap("Root");
  const ops = parseMindMapDraftItems(
    base,
    JSON.stringify({
      ops: [
        {
          op: "add_node",
          id: base.rootId,
          parentId: "toString",
          label: "Child",
          url: "javascript:alert(1)",
        },
        {
          op: "add_node",
          id: "sub-1",
          parentId: base.rootId,
          label: "Grandchild",
        },
      ],
    })
  );
  assert.equal(ops[0]?.url, undefined);
  const next = applySelectedMindMapDiffs(base, ops, new Set(ops.map((o) => o.id)));
  const childId = Object.keys(next.nodes).find((id) => next.nodes[id]?.label === "Child")!;
  const grandId = Object.keys(next.nodes).find((id) => next.nodes[id]?.label === "Grandchild")!;
  assert.notEqual(childId, base.rootId);
  assert.equal(next.nodes[grandId]?.parentId, childId);

  const gen = buildMindMapDocument({
    title: "Spec",
    markdown: "# Top\n```\n# Not a heading\n```\n## Sub\n- Leaf",
    branches: undefined,
    links: [{ from: "toString", to: "constructor" }],
  });
  assert.equal(gen.links.length, 0);
  const labels = Object.values(gen.nodes).map((n) => n.label);
  assert.ok(labels.includes("Top"));
  assert.ok(!labels.includes("Not a heading"));

  const urlDiff = diffMindMapDocuments(base, {
    ...base,
    nodes: {
      ...base.nodes,
      [base.rootId]: { ...base.nodes[base.rootId]!, url: "https://example.com" },
    },
  });
  assert.equal(urlDiff.length, 1);
  assert.equal(urlDiff[0]?.kind, "update_node");

  const withBadImg = parseMindMapJson(
    JSON.stringify({
      version: 1,
      title: "Img",
      rootId: "r",
      nodes: {
        r: { id: "r", label: "Img", parentId: null, children: [], image: "javascript:alert(1)" },
      },
    })
  );
  assert.equal(withBadImg.nodes.r?.image, undefined);
  assert.ok(!serializeMindMapToPlaybook(withBadImg, Object.keys(withBadImg.nodes)).includes("javascript:"));
});

test("P2-R1-E-P1-6: Excel delete_rows invalidates SUM(A:A) cache and preserves merged master value", async () => {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  );
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C4"/><sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>SUM(A:A)</f><v>30</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>MergedTitle</t></is></c><c r="A3" t="inlineStr"/></row><row r="3"><c r="A3"/></row><row r="4"><c r="A4"><v>20</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A2:C3"/></mergeCells></worksheet>`
  );
  const pkg = await OfficeWorkbookPackage.load(await zip.generateAsync({ type: "nodebuffer" }));
  const sheet = pkg.sheets[0]!;
  await deleteRows(pkg, sheet, { startRow: 2, count: 1 });
  await updateStructuralFormulas(pkg, sheet, { startRow: 2, count: 1 });
  await clearDependentCaches(pkg);
  const saved = await pkg.buffer();
  const savedZip = await JSZip.loadAsync(saved);
  const wsXml = await savedZip.file(sheet.path)!.async("text");
  assert.ok(!wsXml.includes("<v>30</v>"), "SUM(A:A) stale cached value must be cleared");
  assert.ok(wsXml.includes("MergedTitle"), "Merged master cell value must survive top-row delete");

  // Also test horizontal merge master survival on deleteCols
  const zip2 = new JSZip();
  zip2.file("[Content_Types].xml", await zip.file("[Content_Types].xml")!.async("text"));
  zip2.file("_rels/.rels", await zip.file("_rels/.rels")!.async("text"));
  zip2.file("xl/workbook.xml", await zip.file("xl/workbook.xml")!.async("text"));
  zip2.file("xl/_rels/workbook.xml.rels", await zip.file("xl/_rels/workbook.xml.rels")!.async("text"));
  zip2.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C1"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>HorizMerge</t></is></c><c r="B1"/></row></sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>`
  );
  const pkg2 = await OfficeWorkbookPackage.load(await zip2.generateAsync({ type: "nodebuffer" }));
  await deleteCols(pkg2, pkg2.sheets[0]!, { startCol: 1, count: 1 });
  const saved2 = await pkg2.buffer();
  const savedZip2 = await JSZip.loadAsync(saved2);
  const wsXml2 = await savedZip2.file(pkg2.sheets[0]!.path)!.async("text");
  assert.ok(wsXml2.includes("HorizMerge"), "Merged master cell value must survive left-col delete");
});

test("P2-R1-E-P1-7: DocxBlockOps and PptxTableAndMediaOps strip illegal XML 1.0 control chars", () => {
  const doc = new DOMParser().parseFromString(
    "<w:document xmlns:w='http://schemas.openxmlformats.org/wordprocessingml/2006/main'/>",
    "text/xml"
  );
  const runs = createTextRuns(
    doc,
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "a\x0bb\x0cc\x00d",
    null
  );
  assert.equal(runs[0]?.textContent, "abcd");

  const slideXml = `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>old</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`;
  const updated = updatePptxTableCell(slideXml, 0, 0, 0, "x\x0by\x0cz");
  assert.equal(updated.changed, true);
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(updated.xml));
  assert.ok(updated.xml.includes("xyz"));
});

test("P2-R1-E-P2-1, P2-2, P2-3 & P3-1: Progress >150%, ChartRasterizer validation, ChartFormat overflow, Pareto & Waterfall", async () => {
  const progressBlock = prepareVeloomChartBlock({
    title: "Overachievement",
    definition: { type: "progress", xField: "name", yFields: [{ field: "rate" }] },
    data: {
      fields: [
        { id: "name", name: "指标", type: "text" },
        { id: "rate", name: "达成率", type: "percentage" },
      ],
      rows: [{ name: "Q4", rate: "160%" }],
    },
  });
  const scene = renderVeloomChartScene(progressBlock, { scheme: "light", width: 480 });
  assert.ok(scene.fullSvg.includes("160%"));
  assert.ok(!scene.fullSvg.includes("1.6%"));

  assert.equal(parseScaledBigInt("1e300"), null);
  assert.equal(parseScaledBigInt(".5e305"), null);
  assert.equal(parseScaledBigInt("1e300%"), null);
  assert.equal(parseScaledBigInt("1e35%") !== null, true);

  await assert.rejects(() =>
    rasterizeVeloomChartToPng({
      kind: "chart",
      title: "",
      definition: { type: "column", xField: "x", yFields: [{ field: "y" }] },
      data: {
        fields: [
          { id: "x", name: "X", type: "text" },
          { id: "y", name: "Y", type: "number" },
        ],
        rows: [{ x: "a", y: 1 }],
      },
      categoryColors: { a: "#000000" },
    } as never)
  );

  const paretoBlock = prepareVeloomChartBlock({
    title: "Pareto",
    definition: { type: "pareto", xField: "k", yFields: [{ field: "v" }, { field: "cum" }] },
    data: {
      fields: [
        { id: "k", name: "K", type: "text" },
        { id: "v", name: "V", type: "number" },
        { id: "cum", name: "Cum", type: "number" },
      ],
      rows: [
        { k: "A", v: 1, cum: 0.8 },
        { k: "B", v: 9, cum: 100 },
      ],
    },
  });
  const paretoScene = renderVeloomChartScene(paretoBlock, { scheme: "light", width: 520 });
  assert.ok(!paretoScene.fullSvg.includes("80.0%") || paretoScene.fullSvg.includes("90.0%"));

  const wfBlock = prepareVeloomChartBlock({
    title: "Waterfall",
    definition: { type: "waterfall", xField: "k", yFields: [{ field: "v" }], totalRows: [1] },
    data: {
      fields: [
        { id: "k", name: "K", type: "text" },
        { id: "v", name: "V", type: "number" },
      ],
      rows: [
        { k: "Start", v: 100 },
        { k: "ExplicitZero", v: 0 },
      ],
    },
  });
  const wfScene = renderVeloomChartScene(wfBlock, { scheme: "light", width: 520 });
  assert.ok(wfScene.fullSvg.includes("ExplicitZero"));
  assert.equal(
    wfScene.hotspots[1]?.summaryText.includes(": 0") || wfScene.hotspots[1]?.summaryText.includes("：0"),
    true
  );
});

test("P2-R1-E-P2-4: ChartsMcpValidator CSV comma guard & XLSX sparse header retention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-chart-validator-"));
  try {
    const csvPath = join(dir, "sample.csv");
    await writeFile(csvPath, 'a,b\n",",10\n"1,2",20\n', "utf8");
    const csvRows = await loadRowsFromWorkspaceFile(dir, "sample.csv");
    assert.equal(csvRows[0]?.a, ",");
    assert.equal(csvRows[1]?.a, "1,2");

    const zip = new JSZip();
    zip.file(
      "xl/workbook.xml",
      `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" r:id="rId1"/></sheets></workbook>`
    );
    zip.file(
      "xl/_rels/workbook.xml.rels",
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="C1" t="inlineStr"><is><t>Val</t></is></c></row><row r="2"><c t="inlineStr"><is><t>Item</t></is></c><c><v>1</v></c><c><v>2</v></c></row></sheetData></worksheet>`
    );
    const xlsxPath = join(dir, "sparse.xlsx");
    await writeFile(xlsxPath, await zip.generateAsync({ type: "nodebuffer" }));
    const xlsxRows = await loadRowsFromWorkspaceFile(dir, "sparse.xlsx");
    assert.equal(xlsxRows[0]?.Name, "Item");
    assert.equal(xlsxRows[0]?.col_2, 1);
    assert.equal(xlsxRows[0]?.Val, 2);
  } finally {
    await moveToSystemTrash(dir);
  }
});

test("P2-R1-E-P2-5, P2-6, P2-7, P2-8, P2-9, P2-10: PPTX regex, dispatch leading '-', OfficeEditPreview col shift, ScopedAttachment, Timeline, SurfaceStream", async () => {
  // P2-R1-E-P2-6
  assert.throws(() =>
    validateAndRenderDispatchArgv(
      {
        actionName: "send",
        label: "send",
        description: "send",
        params: [
          {
            name: "chatId",
            type: "string",
            required: true,
            pattern: "^[A-Za-z0-9_][A-Za-z0-9._:+/=-]{1,127}$",
          },
          { name: "text", type: "string", required: true },
        ],
        draftParam: "text",
        argsTemplate: ["send", "--chat-id", "{{chatId}}", "--text", "{{text}}"],
        receiptPath: "id",
      },
      { chatId: "-bad", text: "ok" },
      {}
    )
  );
  const bulletArgv = validateAndRenderDispatchArgv(
    {
      actionName: "send",
      label: "send",
      description: "send",
      params: [
        {
          name: "chatId",
          type: "string",
          required: true,
          pattern: "^[A-Za-z0-9_][A-Za-z0-9._:+/=-]{1,127}$",
        },
        { name: "text", type: "string", required: true },
      ],
      draftParam: "text",
      argsTemplate: ["send", "--chat-id", "{{chatId}}", "--text", "{{text}}"],
      receiptPath: "id",
    },
    { chatId: "cid_1", text: "- item 1" },
    {}
  );
  assert.deepEqual(bulletArgv, ["send", "--chat-id", "cid_1", "--text=- item 1"]);

  // P2-R1-E-P2-7
  const dir = await mkdtemp(join(tmpdir(), "veloom-preview-"));
  try {
    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    );
    zip.file(
      "_rels/.rels",
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    );
    zip.file(
      "xl/workbook.xml",
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`
    );
    zip.file(
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>10</v></c></row></sheetData></worksheet>`
    );
    const xlsxPath = join(dir, "t.xlsx");
    await writeFile(xlsxPath, await zip.generateAsync({ type: "nodebuffer" }));
    const preview = await officeEditPreview(xlsxPath, [
      { op: "insert_cols", beforeCol: 1, count: 1 },
      { op: "set_cell", cell: "A1", value: 99 },
    ]);
    assert.ok(preview.includes("受前序行列变更影响"));
  } finally {
    await moveToSystemTrash(dir);
  }

  // P2-R1-E-P2-8
  assert.equal(validPageRanges([[0, 3]]), false);
  assert.equal(validPageRanges([[1.5, 3]]), false);
  assert.equal(validPageRanges([[1, 3]]), true);
  assert.deepEqual(
    normalizeDocScope({ kind: "spreadsheet", label: "L", selectedRows: [5, 2, 5, 0] }).selectedRows,
    [2, 5]
  );
  assert.equal(
    buildDocScopeKey({ kind: "pdf", label: "P", pageRanges: [[1, 3]] }),
    buildDocScopeKey({ kind: "pdf", label: "P", startPage: 1, endPage: 3 })
  );

  // P2-R1-E-P2-9
  const persisted = sanitizeBlocksForPersistence([
    { id: "i1", type: "image", mimeType: "image/png", dataBase64: "AAAA" },
    { id: "i2", type: "image", mimeType: "image/png", dataBase64: "AAAA", localPath: "/tmp/a.png" },
  ]);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.id, "i2");

  // P2-R1-E-P2-10
  const track = surfaceProgress();
  assert.equal(track('```js\nconst a = 1;\n```\n\n```veloom-ui\n{"root":"x"}'), "正在生成交互面板");

  // P2-R1-E-P2-5 self-closing <a:p attr="1"/>
  const pDir = await mkdtemp(join(tmpdir(), "veloom-pptx-"));
  try {
    const pZip = new JSZip();
    pZip.file(
      "[Content_Types].xml",
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`
    );
    pZip.file(
      "ppt/presentation.xml",
      `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`
    );
    pZip.file(
      "ppt/_rels/presentation.xml.rels",
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`
    );
    pZip.file(
      "ppt/slides/slide1.xml",
      `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:lstStyle/><a:p lvl="0"/><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
    const pPath = join(pDir, "d.pptx");
    await writeFile(pPath, await pZip.generateAsync({ type: "nodebuffer" }));
    const res = await editPptxInPlace(pPath, [
      { op: "update_shape_text", slideNumber: 1, matchText: "Hello", newText: "World" },
    ]);
    assert.equal(res.replacements, 1);
  } finally {
    await moveToSystemTrash(pDir);
  }
});

test("P2-R1-E-P3-2 & P3-3: Delimited encoding/bounds, I18nRuntime single-pass, CanvasState pathsEqual", async () => {
  await assert.rejects(() =>
    editDelimitedBuffer(Buffer.from('"unclosed,abc', "utf8"), ".csv", [
      { op: "set_cell", cell: "A1", value: "x" },
    ])
  );
  const noopRes = await editDelimitedBuffer(Buffer.from("a,b\n1,2\n", "utf8"), ".csv", [
    { op: "delete_rows", startRow: 99, count: 1 },
  ]);
  assert.equal(noopRes.ok, false);
  assert.equal(noopRes.appliedOps, 0);

  const utf16Res = await editDelimitedBuffer(Buffer.from("\uFEFFa,b\n1,2\n", "utf16le"), ".csv", [
    { op: "set_cell", cell: "A2", value: "9" },
  ]);
  assert.equal(utf16Res.buffer[0], 0xff);
  assert.equal(utf16Res.buffer[1], 0xfe);

  registerI18nMessages("en-US", {
    "test.singlePass": "`{path}` -> {excerpt} ({request})",
  });
  const singlePass = translateKey(
    "test.singlePass",
    {
      path: "{excerpt}",
      excerpt: "REAL",
      request: "REQ",
    },
    "en-US"
  );
  assert.equal(singlePass, "`{excerpt}` -> REAL (REQ)");

  const cDir = await mkdtemp(join(tmpdir(), "veloom-canvas-"));
  try {
    const f = join(cDir, "note.md");
    await mkdir(cDir, { recursive: true });
    await writeFile(f, "hi", "utf8");
    const draft = await makeCanvasDraft({
      projectRoot: cDir,
      canvas: { filePath: f, targetId: "note.md", selectedText: "hi", revision: "rev-1" } as never,
      replacement: "hello",
      rationale: "test",
    });
    assert.equal(draft.baseRevision, "rev-1");
  } finally {
    await moveToSystemTrash(cDir);
  }
});
