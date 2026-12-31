import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  documentIdentity,
  readStructuredDocument as read,
  readDocumentTool,
} from "@veloom/shared/DocumentReader.js";
import { generateDocxBuffer, generatePptxBuffer } from "@veloom/shared/OfficeDeliverables.js";
import { editPptxBuffer } from "@veloom/shared/PptxInPlaceEditor.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import ExcelJS from "exceljs";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { mixedPdf } from "./DocumentReaderFixtures.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-reader-")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  return root;
}
function png(n: number) {
  const canvas = createCanvas(8, 8);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgb(" + n * 20 + ",0,0)";
  ctx.fillRect(0, 0, 8, 8);
  return canvas.toBuffer("image/png");
}

test("R03 workbook ranges, cursor traversal, aggregate and missing formula caches refer to original cells", async (t) => {
  const root = await fixture(t);
  const filePath = join(root, "sales.xlsx");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("数据");
  for (let i = 1; i <= 4001; i++)
    ws.addRow([i === 4001 ? "END_4001" : "x".repeat(130), i, i % 2 ? "open" : "closed"]);
  ws.getCell("BH1").value = "CELL_60";
  ws.getCell("BI1").value = "CELL_61";
  const extra = wb.addWorksheet("复核");
  extra.addRow(["NEXT_SHEET_END", { formula: "2-2", result: 0 }, { formula: "B1+1" }]);
  await wb.xlsx.writeFile(filePath);
  const source = new ExcelJS.Workbook();
  await source.xlsx.readFile(filePath);
  const catalog = await read({ filePath, mode: "catalog", layer: "auto" });
  assert.deepEqual(catalog.sheets, ["数据", "复核"]);
  await assert.rejects(read({ filePath, mode: "catalog", layer: "image" }), /mode=read/);
  const data = source.getWorksheet("数据")!;
  for (const cell of ["BH1", "BI1", "A4001"]) {
    const selected = await read({ filePath, range: "数据!" + cell });
    assert.ok(selected.text.includes(String(data.getCell(cell).value)));
    assert.equal(selected.complete, true);
    assert.equal(selected.text.split("\n").length, 2);
  }
  const all = await read({ filePath });
  assert.ok(all.text.indexOf("NEXT_SHEET_END") > 500_000);
  assert.deepEqual(all.sheets, ["数据", "复核"]);
  const summary = await read({
    filePath,
    mode: "aggregate",
    sheet: "数据",
    range: "B1:B4001",
    filter: { column: "C", equals: "open" },
  });
  const expected = Array.from({ length: 4001 }, (_, i) => i + 1).filter((i) => i % 2);
  assert.equal(
    JSON.parse(summary.text).sum,
    expected.reduce((a, b) => a + b, 0)
  );
  assert.equal(JSON.parse(summary.text).rows, expected.length);
  const wide = await read({ filePath, mode: "read", sheet: "数据", range: "A4001:E4010" });
  assert.match(wide.text, /END_4001/);
  assert.equal(wide.complete, true);
  assert.deepEqual(wide.unavailable, []);
  const issue = await read({ filePath, mode: "aggregate", sheet: "复核", range: "B1:C1" });
  assert.equal(issue.complete, false);
  assert.deepEqual(JSON.parse(issue.text).excluded, ["C1"]);
  assert.equal(JSON.parse(issue.text).cached, 1);
  assert.ok(issue.unavailable.some((gap) => gap.includes("复核!C1")));
  let cursor: string | undefined,
    joined = "";
  do {
    const chunk = await read({
      filePath,
      sheet: "数据",
      maxChars: 170003,
      cursor,
      revision: cursor ? all.revision : undefined,
    });
    assert.equal(chunk.offset, joined.length);
    assert.equal(chunk.complete, !chunk.nextCursor);
    assert.equal(chunk.hasMore, !!chunk.nextCursor);
    if (chunk.hasMore) assert.equal(chunk.returnedChars, 170003);
    joined += chunk.text;
    cursor = chunk.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(joined, all.text.split("\n\n### 工作表：复核")[0]);
  const cells = [...joined.matchAll(/^([A-Z]+\d+): (.+)$/gm)];
  assert.equal(cells.length, 4001 * 3 + 2);
  assert.equal(new Set(cells.map((c) => c[1])).size, cells.length);
  for (const [, address, value] of cells)
    assert.equal(JSON.parse(value), String(data.getCell(address).value));
});

test("R03 streaming CSV handles escaped newlines, filters and 100000-row sum independently of previews", async (t) => {
  const filePath = join(await fixture(t), "sales.csv");
  const lines = Array.from({ length: 100000 }, (_, index) => `${index + 1},"a\n""b"""`);
  await writeFile(filePath, lines.join("\r\n"));
  const result = await read({ filePath, mode: "aggregate", range: "A1:A100000" });
  assert.equal(JSON.parse(result.text).sum, 5000050000);
  assert.equal(JSON.parse(result.text).rows, 100000);
  const last = await read({ filePath, range: "B100000" });
  assert.equal(JSON.parse(last.text.split("B100000: ")[1]), 'a\n"b"');
});

test("R01 R05 line and character selection, scope and version-bound cursor survive exact pagination only", async (t) => {
  const root = await fixture(t);
  const filePath = join(root, "code.ts");
  const text = "😀\r\n" + "abcdef".repeat(10000) + "\nTAIL";
  await writeFile(filePath, text);
  const snapshot = await read({ filePath });
  assert.equal(snapshot.text, text);
  assert.equal(snapshot.revision, createHash("sha256").update(text).digest("hex"));
  const limited = await read({ filePath, maxChars: 1 });
  assert.equal(limited.text, "😀");
  assert.equal((await read({ filePath, cursor: limited.nextCursor! })).text, text.slice(2));
  assert.equal((await read({ filePath, startLine: 3 })).text, "TAIL");
  assert.match((await read({ filePath, mode: "search", query: "TAIL" })).text, /line:3/);
  await assert.rejects(read({ filePath, cursor: limited.nextCursor!, startLine: 2 }), /游标/);
  await rename(filePath, join(root, "old.ts"));
  await writeFile(filePath, text);
  await assert.rejects(read({ filePath, cursor: limited.nextCursor! }), /游标/);
  await writeFile(filePath, "REPLACED");
  await assert.rejects(read({ filePath, revision: snapshot.revision }), /版本/);
});

test("R05 Word heading, table and actual illustration, PowerPoint speaker notes from the last slide", async (t) => {
  const root = await fixture(t);
  const filePath = join(root, "contract.docx");
  const image = png(4);
  await writeFile(
    filePath,
    await generateDocxBuffer({
      title: "合同",
      includeToc: false,
      includeCover: false,
      sections: [
        { heading: "first", paragraphs: ["intro".repeat(8000)] },
        {
          heading: "final",
          paragraphs: ["END_CLAUSE"],
          image: { format: "png", bytes: image, width: 8, height: 8, alt: "印章" },
          table: { headers: ["费率"], rows: [["FEE_5"]] },
        },
      ],
    })
  );
  const full = await read({ filePath, layer: "auto" });
  assert.ok(full.text.indexOf("END_CLAUSE") > 32000);
  assert.equal(full.images[0]?.dataBase64, image.toString("base64"), JSON.stringify(full.unavailable));
  const target = await read({ filePath, heading: "final" });
  assert.ok(target.text.includes("END_CLAUSE") && !target.text.includes("intro"));
  const table = await read({ filePath, table: 1 });
  assert.ok(table.text.includes("FEE_5") && !table.text.includes("END_CLAUSE"));
  const deck = join(root, "slides.pptx");
  await writeFile(
    deck,
    await generatePptxBuffer({
      title: "slides",
      slides: [
        { title: "First", notes: "OMIT_THIS" },
        { title: "Last", notes: "NOTE_END" },
      ],
    })
  );
  const count = (await read({ filePath: deck, mode: "catalog" })).totalPages!;
  const end = await read({ filePath: deck, startPage: count, endPage: count });
  assert.ok(end.text.includes("NOTE_END") && !end.text.includes("OMIT_THIS"), end.text);
});

test("R04 PDF final mixed and scanned pages are rendered; text-only gaps and crops are explicit", async (t) => {
  const filePath = join(await fixture(t), "mixed.pdf");
  await writeFile(filePath, mixedPdf());
  const text = await read({ filePath });
  assert.match(text.text, /PAGE_32_TOKEN/);
  assert.equal(text.complete, false);
  assert.match(text.unavailable[0], /page:31/);
  const images = await read({ filePath, layer: "auto" });
  assert.deepEqual(
    images.images.map((i) => i.page),
    [31, 32],
    JSON.stringify(images.unavailable)
  );
  const crop = await read({
    filePath,
    imageNumbers: [32],
    region: { x: 0, y: 0.5, width: 0.5, height: 0.5 },
  });
  const loaded = await loadImage(Buffer.from(crop.images[0].dataBase64, "base64"));
  assert.equal(loaded.width, 120);
  assert.equal(loaded.height, 60);
  const canvas = createCanvas(120, 60);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(loaded, 0, 0);
  assert.deepEqual(Array.from(ctx.getImageData(5, 55, 1, 1).data), [255, 0, 0, 255]);
  await assert.rejects(read({ filePath, startPage: 33 }), /页码/);
});

test("R02 R05 API and stdio MCP return exact image bytes, selection order and revocable branch grants", async (t) => {
  const root = await fixture(t);
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  const images = Array.from({ length: 11 }, (_, i) => png(i + 1));
  const markdown = join(projectRoot, "quote.md");
  for (const [i, image] of images.entries()) await writeFile(join(projectRoot, `${i}.png`), image);
  const links = images.map((_, i) =>
    i === 9 ? `<img src="${i}.png" alt="diagram">` : `![fig${i}](${i}.png)`
  );
  const introduction = "a".repeat(17000);
  await writeFile(
    markdown,
    [introduction, "```", "![skip](0.png)", "```", ...links, "TAIL_MARKER"].join("\n")
  );
  const external = join(root, "other.md");
  await writeFile(
    external,
    "![unselected](project/0.png)\n![unauthorized](nearby.png)\n![remote](https://example.invalid/private.png)"
  );
  await writeFile(join(root, "nearby.png"), png(8));
  const note = join(root, "branch.vmap");
  await writeFile(
    note,
    JSON.stringify({
      version: 1,
      rootId: "root",
      nodes: {
        root: { id: "root", label: "PRIVATE_ROOT", parentId: null, children: ["a", "b"] },
        a: { id: "a", label: "visible", parentId: "root", children: [] },
        b: { id: "b", label: "PRIVATE_B", parentId: "root", children: [] },
      },
    })
  );
  const scope = { ...(await documentIdentity(note)), allowedNodeIds: ["a"] };
  const grants = { paths: [external, note], scopes: { [note]: scope } };
  const access = {
    projectRoot,
    authorizedLocalPaths: new Set(grants.paths),
    documentScopes: new Map(Object.entries(grants.scopes)),
  };
  const toolset = await buildApiWorkspaceToolset({
    ...access,
    projectName: "Reader",
    draftsDir: join(root, "drafts"),
    authorize: async () => true,
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(async () => {
    await toolset.dispose();
  });
  const name = "veloom_read_document";
  const selection = { path: markdown, imageNumbers: [11, 9, 10] };
  const direct = await toolset.executeTool(name, selection);
  assert.ok(!direct.isError, direct.outputText);
  assert.ok(!direct.outputText.includes("base64"));
  const expected = [10, 8, 9].map((i) => images[i].toString("base64"));
  const result = direct as { images?: Array<{ dataBase64: string }> };
  assert.deepEqual(
    result.images?.map((img) => img.dataBase64),
    expected
  );
  const full = await readDocumentTool({ path: markdown, layer: "both" }, access);
  assert.ok(JSON.parse(full.outputText).text.endsWith("TAIL_MARKER"));
  assert.deepEqual(
    full.images.map((img) => img.dataBase64),
    images.map((b) => b.toString("base64"))
  );
  const blocked = await readDocumentTool({ path: external, layer: "image" }, access);
  assert.equal(blocked.images.length, 0);
  assert.equal(JSON.parse(blocked.outputText).unavailable.length, 3);
  const localRefs: string[] = [];
  await read({ filePath: markdown, mode: "catalog", onImageReference: (p) => localRefs.push(p) });
  assert.equal(localRefs.length, 11);
  const imageRevisions = { [localRefs[10]]: (await documentIdentity(localRefs[10])).revision };
  const selectedAccess = {
    ...access,
    documentScopes: new Map([[markdown, { ...(await documentIdentity(markdown)), imageRevisions }]]),
  };
  await writeFile(localRefs[10], png(1));
  const changed = await readDocumentTool({ path: markdown, imageNumbers: [11] }, selectedAccess);
  assert.equal(changed.images.length, 0);
  assert.equal(JSON.parse(changed.outputText).complete, false);
  await writeFile(localRefs[10], images[10]);

  const grantPath = join(root, "grants.json");
  await writeFile(grantPath, JSON.stringify(grants));
  const client = new Client({ name: "document-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "packages/workspace-mcp/src/Server.ts"],
      env: {
        ...(process.env as Record<string, string>),
        VELOOM_PROJECT_ROOT: projectRoot,
        VELOOM_AUTHORIZED_PATHS_FILE: grantPath,
        VELOOM_AUTHORIZED_CHAT_PATHS: JSON.stringify([note]),
      },
    })
  );
  const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const mcp = await call(selection);
  const blocks = mcp.content as Array<{ type: string; data?: string; text?: string }>;
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["text", "image", "image", "image"]
  );
  assert.deepEqual(
    blocks.slice(1).map((b) => b.data),
    expected
  );
  assert.deepEqual(JSON.parse(blocks[0].text!), JSON.parse(direct.outputText));
  for (const args of [{ mode: "read" }, { mode: "catalog" }, { mode: "search", query: "PRIVATE_B" }]) {
    const res = await call({ path: note, ...args });
    assert.notEqual(res.isError, true);
    assert.ok(!JSON.stringify(res.content).includes("PRIVATE_"));
  }
  assert.equal((await call({ path: note, nodeIds: ["b"] })).isError, true);
  const first = JSON.parse((await readDocumentTool({ path: note, maxChars: 1 }, access)).outputText);
  await assert.rejects(
    readDocumentTool({ path: note, cursor: first.nextCursor }, { ...access, documentScopes: new Map() }),
    /游标/
  );
  await writeFile(grantPath, JSON.stringify({ paths: [] }));
  assert.equal((await call({ path: note })).isError, true);
  await writeFile(
    note,
    JSON.stringify({
      version: 1,
      rootId: "root",
      nodes: { root: { id: "root", label: "PRIVATE", parentId: null, children: [] } },
    })
  );
  await assert.rejects(readDocumentTool({ path: note }, access), /版本/);
  await assert.rejects(read({ filePath: note, allowedNodeIds: ["a"] }), /重新选择/);
});

test("PptxInPlaceEditor updates title and bullets independently on a title-less slide without overwriting", async (t) => {
  const root = await fixture(t);
  const deckPath = join(root, "titleless.pptx");
  const deck = await generatePptxBuffer({
    title: "Deck",
    slides: [{ title: "First", bullets: ["old-a", "old-b"] }],
  });
  // Strip explicit title placeholder type on content slide 2 so it falls back to index-based shape matching
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(deck);
  const s2 = await zip.file("ppt/slides/slide2.xml")!.async("string");
  zip.file("ppt/slides/slide2.xml", s2.replace(/<p:ph\b[^>]*type="(?:title|ctrTitle)"[^>]*\/>/g, ""));
  const stripped = await zip.generateAsync({ type: "nodebuffer" });
  const edited = await editPptxBuffer(stripped, [
    { op: "update_slide", slideNumber: 2, title: "UPDATED_TITLE", bullets: ["NEW_BULLET_1", "NEW_BULLET_2"] },
  ]);
  await writeFile(deckPath, edited.buffer);
  const parsed = await read({ filePath: deckPath });
  assert.match(parsed.text, /UPDATED_TITLE/);
  assert.match(parsed.text, /NEW_BULLET_1/);
  assert.match(parsed.text, /NEW_BULLET_2/);
});
