import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { snapshotPages } from "../apps/desktop/src/OfficeSnapshotPages.js";
import { snapshotWord } from "../apps/desktop/src/OfficeSnapshotWord.js";
import { parseStyledPptxSlides } from "../apps/desktop/src/PptxPreviewParser.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pml = "http://schemas.openxmlformats.org/presentationml/2006/main";
const dml = "http://schemas.openxmlformats.org/drawingml/2006/main";
const wml = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const ns = `xmlns:p="${pml}" xmlns:a="${dml}" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${rel}"`;
const wordNs = `xmlns:w="${wml}" xmlns:r="${rel}"`;
const link = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/>`;

async function fixture(name: string, zip: JSZip, check: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "veloom-page-preview-"));
  const path = join(dir, name);
  try {
    const original = await zip.generateAsync({ type: "nodebuffer" });
    await writeFile(path, original);
    await check(path);
    assert.deepEqual(await readFile(path), original);
  } finally {
    await moveToSystemTrash(dir);
  }
}

function deck(values: number[]) {
  const zip = new JSZip();
  zip.file(
    "ppt/presentation.xml",
    `<p:presentation ${ns}><p:sldIdLst>
    <p:sldId id="90" r:id="first"/><p:sldId id="91" r:id="second"/>
    </p:sldIdLst><p:sldSz cx="9525000" cy="5715000"/></p:presentation>`
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<Relationships>${link("first", "slide", "slides/slide4.xml")}${link("second", "slide", "slides/slide1.xml")}</Relationships>`
  );
  const frame = `<p:graphicFrame><p:xfrm><a:off x="952500" y="952500"/><a:ext cx="5715000" cy="2857500"/></p:xfrm>
    <a:graphic><a:graphicData><c:chart id="9" r:id="viz"/></a:graphicData></a:graphic></p:graphicFrame>`;
  const shape = (
    x: number,
    text: string
  ) => `<p:sp><p:spPr><a:xfrm><a:off x="${x * 9525}" y="1905000"/><a:ext cx="3000000" cy="500000"/></a:xfrm></p:spPr>
    <p:txBody><a:bodyPr anchor="ctr"/><a:p><a:r><a:rPr sz="3200"><a:latin typeface="&quot;;url(https://invalid)"/></a:rPr><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const slide = (content: string) => `<p:sld ${ns}><p:cSld><p:spTree>${content}</p:spTree></p:cSld></p:sld>`;
  zip.file("ppt/slides/slide4.xml", slide(frame));
  zip.file(
    "ppt/slides/slide1.xml",
    slide(shape(100, "Cargo A") + shape(112, "Cargo B &amp; &lt;script&gt;"))
  );
  zip.file(
    "ppt/slides/_rels/slide4.xml.rels",
    `<Relationships>${link("viz", "chart", "../charts/order.xml")}</Relationships>`
  );
  zip.file(
    "ppt/charts/order.xml",
    `<c:chartSpace ${ns}><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Units</a:t></a:r></a:p></c:rich></c:tx></c:title>
    <c:plotArea><c:lineChart><c:ser><c:val><c:numRef><c:f>Items!$E$9:$E$11</c:f>
    <c:numCache><c:ptCount val="3"/>${values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numCache>
    </c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>`
  );
  return zip;
}

test("PPT snapshots preserve the presentation order, native chart direction and overlapping boxes", async () => {
  for (const data of [
    [4, 9, 27],
    [27, 9, 4],
  ]) {
    await fixture("Trend.pptx", deck(data), async (path) => {
      const result = await snapshotPages(path, { pages: [2, 1, 99], dpi: 144 });
      assert.equal(result.pageCount, 2);
      assert.deepEqual(
        result.pages.map((p) => p.page),
        [2, 1]
      );
      const [labels, plot] = result.pages;
      assert.deepEqual([plot.width, plot.height], [1000, 600]);
      assert.match(labels.html, /left:100px;top:200px/);
      assert.match(labels.html, /left:112px;top:200px/);
      assert.match(labels.html, /Cargo B &amp; &lt;script&gt;/);
      assert.doesNotMatch(labels.html, /<script|url\(|<svg/);
      assert.doesNotMatch(plot.html, /Cargo|图表：/);
      assert.match(plot.html, /<svg[^>]*width="600"[^>]*height="300"/);
      assert.match(plot.html, />Units</);
      const points = /<polyline points="([^"]+)"/
        .exec(plot.html)?.[1]
        .trim()
        .split(/\s+/)
        .map((p) => p.split(",").map(Number));
      assert.equal(points?.length, 3);
      assert.ok(points && points[0][0] < points[1][0] && points[1][0] < points[2][0]);
      for (let i = 1; i < data.length; i++)
        assert.equal(points[i][1] < points[i - 1][1], data[i] > data[i - 1]);
      assert.ok(JSON.stringify(plot.facts).includes("Items!$E$9:$E$11"));
      const preview = await parseStyledPptxSlides(path);
      assert.ok(preview.slides[0].blocks[0].text.includes("Units"));
    });
  }
});

test("A damaged PPT chart is reported on its page and does not suppress unaffected pages", async () => {
  const zip = deck([8, 7, 6]);
  zip.file("ppt/charts/order.xml", `<c:chartSpace ${ns}><c:chart/></c:chartSpace>`);
  await fixture("Damaged.pptx", zip, async (path) => {
    const other = await snapshotPages(path, { pages: [2], dpi: 96 });
    assert.equal(other.pages.length, 1);
    assert.equal(other.pages[0].warnings?.length, 0);
    const bad = await snapshotPages(path, { pages: [1], dpi: 96 });
    assert.ok(bad.pages[0].warnings?.length);
    assert.doesNotMatch(bad.pages[0].html, /图表：/);
  });
});

function word(body: string) {
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<w:document ${wordNs}><w:body>${body}
    <w:sectPr><w:footerReference w:type="default" r:id="footer"/>
    <w:pgSz w:w="9000" w:h="6000"/><w:pgMar w:left="750" w:right="750" w:top="300" w:bottom="450"/></w:sectPr>
    </w:body></w:document>`
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships>${link("footer", "footer", "footer1.xml")}</Relationships>`
  );
  zip.file("word/footer1.xml", `<w:ftr ${wordNs}><w:p><w:fldSimple w:instr=" PAGE "/></w:p></w:ftr>`);
  zip.file(
    "word/styles.xml",
    `<w:styles ${wordNs}>
    <w:style w:styleId="Base" w:type="paragraph" w:default="1"><w:rPr><w:sz w:val="25"/></w:rPr></w:style>
    <w:style w:styleId="Chapter" w:type="paragraph"><w:basedOn w:val="Base"/><w:pPr><w:pageBreakBefore/><w:jc w:val="right"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
    </w:styles>`
  );
  return zip;
}

test("Word respects inherited styles, explicit overrides, native breaks, table cells, fields and measured page positions", async () => {
  const data = word(`<w:p><w:r><w:t>Opening</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Chapter"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="49"/><w:rFonts w:ascii="&quot;;url(https://invalid)"/></w:rPr>
      <w:t>Closing &amp; &lt;script&gt;</w:t><w:lastRenderedPageBreak/><w:br w:type="page"/><w:t>Next</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:shd w:fill="AB12CD"/></w:tcPr>
      <w:p><w:pPr><w:pStyle w:val="Chapter"/><w:pageBreakBefore w:val="0"/></w:pPr><w:r><w:t>Summary</w:t></w:r></w:p>
    </w:tc></w:tr></w:tbl>`);
  await fixture("Story.docx", data, async (path) => {
    let probes = 0;
    const result = await snapshotWord(path, { dpi: 120, pages: [3, 1, 4] }, async (html, w, h) => {
      probes++;
      assert.deepEqual([w, h], [500, 350]);
      assert.match(html, /font-size:12\.5pt/);
      assert.match(html, /font-size:24\.5pt/);
      assert.match(html, /font-weight:bold/);
      assert.match(html, /text-align:right/);
      assert.match(html, /Closing &amp; &lt;script&gt;/);
      assert.equal(html.match(/break-before:column/g)?.length, 2);
      assert.match(html, /<td colspan="2"[^>]+background:#AB12CD/);
      assert.doesNotMatch(html, /<script|url\(/);
      return 3 * w;
    });
    assert.equal(probes, 1);
    assert.equal(result.pageCount, 3);
    assert.deepEqual(
      result.pages.map((p) => p.page),
      [3, 1]
    );
    assert.deepEqual([result.pages[0].width, result.pages[0].height], [600, 400]);
    assert.match(result.pages[0].html, /left:-1000px/);
    assert.match(result.pages[0].html, /<footer>.*class="PAGE"/);
    assert.match(result.pages[0].html, /\.PAGE::after\{content:"3"/);
    assert.doesNotMatch(result.pages[1].html, /left:-1000px/);
  });
});

test("Word uses actual layout widths for continuation pages across sections and observes cancellation", async () => {
  const data =
    word(`<w:p><w:pPr><w:sectPr><w:pgSz w:w="14400" w:h="17280"/></w:sectPr></w:pPr><w:r><w:t>Start</w:t></w:r></w:p>
    <w:p><w:r><w:t>End</w:t></w:r></w:p>`);
  await fixture("Sections.docx", data, async (path) => {
    const result = await snapshotWord(path, { dpi: 96, pages: [3, 4] }, async (html, w) =>
      html.includes("Start") ? w * 3 : w
    );
    assert.equal(result.pageCount, 4);
    assert.deepEqual(
      result.pages.map((p) => p.width),
      [960, 600]
    );
    assert.match(result.pages[0].html, /Start/);
    assert.doesNotMatch(result.pages[0].html, /End/);
    assert.match(result.pages[1].html, /End/);
    const ac = new AbortController();
    await assert.rejects(
      snapshotWord(path, { dpi: 96, signal: ac.signal }, async (_html, w) => {
        ac.abort();
        return w;
      }),
      { name: "AbortError" }
    );
    await assert.rejects(snapshotPages(path, { dpi: 96, signal: ac.signal }), { name: "AbortError" });
  });
});

test("PPT resolves an embedded chart source when the native series has no cache", async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Items");
  sheet.getCell("E9").value = 50;
  sheet.getCell("E10").value = 40;
  sheet.getCell("E11").value = 15;
  const zip = deck([]);
  const part = "ppt/charts/order.xml";
  const chart = await zip.file(part)!.async("string");
  zip.file(part, chart.replace("</c:chartSpace>", '<c:externalData r:id="local"/></c:chartSpace>'));
  zip.file(
    "ppt/charts/_rels/order.xml.rels",
    `<Relationships>${link("local", "package", "../embeddings/range.xlsx")}</Relationships>`
  );
  zip.file("ppt/embeddings/range.xlsx", await book.xlsx.writeBuffer());
  await fixture("Linked.pptx", zip, async (path) => {
    const { pages } = await snapshotPages(path, { dpi: 120, pages: [1] });
    const facts = pages[0].facts?.charts as { series: Record<string, unknown>[] }[];
    const series = facts[0].series[0];
    assert.equal(series.source, "cells");
    assert.equal(series.firstValue, 50);
    assert.equal(series.lastValue, 15);
    assert.match(pages[0].html, /<polyline points=/);
  });
});
