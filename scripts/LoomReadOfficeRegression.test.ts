import { strict as assert } from "node:assert";
import { link, mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { generateDocxBuffer, generatePptxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import {
  projectBinding,
  projectSignals,
  readProject,
  verifyWorkspaceVersion,
} from "../apps/desktop/src/CoreSources.js";
import { maxOfficeBytes, readOfficeText } from "../apps/desktop/src/CoreOffice.js";
import type { ReadIndex, ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";

const signal = new AbortController().signal;
const stamp = (days: number) => new Date(Date.parse(noon) - days * dayMs);

function makePdf() {
  const content = "BT /F1 12 Tf 20 60 Td (PDF-PLAN) Tj ET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objs.map((obj, index) => {
    const n = body.length;
    body += index + 1 + " 0 obj\n" + obj + "\nendobj\n";
    return String(n).padStart(10, "0") + " 00000 n \n";
  });
  return Buffer.from(
    body +
      "xref\n0 6\n0000000000 65535 f \n" +
      offsets.join("") +
      "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      body.length +
      "\n%%EOF\n"
  );
}
async function makeSheet() {
  const book = new ExcelJS.Workbook();
  const tab = book.addWorksheet("本周");
  tab.addRow(["轴承", 5800, "不公开客户", { formula: "B1*2", result: 11600 }]);
  tab.addRow(["不公开个人信息"]).hidden = true;
  tab.getColumn(3).hidden = true;
  book.addWorksheet("不公开工作表", { state: "veryHidden" }).addRow(["不公开报价"]);
  return Buffer.from(await book.xlsx.writeBuffer());
}
function fixture(t: TestContext) {
  const project = { id: "sheet", name: "合成项目", path: isolatedRoot(t) };
  const put = async (object: string, data: Buffer | string, age = 1) => {
    const target = join(project.path, object);
    await writeFile(target, data);
    await utimes(target, stamp(age), stamp(age));
    return target;
  };
  return { project, put };
}
async function list(stream: AsyncGenerator<ReadPage>) {
  const pages: ReadPage[] = [];
  for await (const page of stream) pages.push(page);
  return {
    pages,
    items: pages.flatMap((p) => p.items),
    gaps: pages.flatMap((p) => p.gaps),
    known: pages.flatMap((p) => p.unchanged ?? []),
  };
}

test("C Office needs a new workspace grant. Real DOCX, XLSX, PPTX and PDF bytes remain untouched and only text is patchable", async (t) => {
  const { project, put } = fixture(t);
  const basic = await projectBinding(project);
  const full = await projectBinding(project, "work", "", true);
  assert.notEqual(basic.source, full.source);
  const files = new Map([
    [
      "文稿.docx",
      await generateDocxBuffer({ title: "新品试点", markdown: "# 结论\n\n首期 **三城** 内测。" }),
    ],
    ["清单.xlsx", await makeSheet()],
    [
      "方案.pptx",
      await generatePptxBuffer({
        title: "发布会",
        slides: [{ title: "议题", bullets: ["备选时间", "会议记录"], notes: "不公开讲稿" }],
      }),
    ],
    ["报告.pdf", makePdf()],
    ["会前.md", Buffer.from("普通文本")],
  ]);
  for (const [name, data] of files) await put(name, data);
  await assert.rejects(list(readProject(basic, project, noon, signal, [], "", true)), /授权/);
  await assert.rejects(list(readProject(full, project, noon, signal)), /授权/);
  const first = await list(readProject(basic, project, noon, signal));
  assert.deepEqual(
    first.items.map((i) => i.object),
    ["会前.md"]
  );
  assert.equal(first.gaps.length, 4);
  const read = (known: ReadIndex = []) => list(readProject(full, project, noon, signal, known, "", true));
  const { items, gaps, pages } = await read();
  assert.equal(items.length, files.size, JSON.stringify(gaps));
  assert.match(items.find((i) => i.object === "文稿.docx")!.text, /首期 三城 内测/);
  assert.match(
    items.find((i) => i.object === "清单.xlsx")!.text,
    /本周\nA1=轴承\tB1=5800\tD1=11600（公式缓存，未复算）/
  );
  assert.match(items.find((i) => i.object === "方案.pptx")!.text, /备选时间/);
  assert.match(items.find((i) => i.object === "报告.pdf")!.text, /第 1 页\nPDF-PLAN/);
  assert.doesNotMatch(JSON.stringify(items), /不公开|B1\*2/);
  assert.equal(pages.at(-1)?.complete, false);
  // Clean single-page text PDFs are no longer falsely marked partial, while formula-cached Excel keeps its gap notice.
  assert.ok(!gaps.some((s) => s.includes("报告.pdf")) && gaps.some((s) => s.includes("清单.xlsx")));
  for (const item of items) {
    assert.deepEqual(await readFile(join(project.path, item.object)), files.get(item.object));
    assert.equal(
      await verifyWorkspaceVersion(project, full.source, item.locator, item.version, "work", "", true),
      item.object === "会前.md"
    );
  }
  const index = items.map(({ object, version, stamp }) => ({ object, version, stamp, id: "id-" + object }));
  const second = await read(index);
  assert.equal(second.items.length, 0);
  assert.deepEqual(
    second.known,
    index.map((i) => i.id)
  );
  assert.deepEqual(second.gaps, gaps, "no-op must retain incomplete status");
  await put("文稿.docx", await generateDocxBuffer({ title: "调整", markdown: "首期五城" }));
  const third = await read(index);
  assert.deepEqual(
    third.items.map((i) => i.object),
    ["文稿.docx"]
  );
  assert.match(third.items[0].text, /首期五城/);
  assert.notEqual(third.items[0].version, items.find((i) => i.object === "文稿.docx")!.version);
});

test("C workspace signals are grant-bound seven-day metadata only, ignore unsupported and old folders and suppress paths", async (t) => {
  const { project, put } = fixture(t);
  const old = join(project.path, "custom");
  await mkdir(old);
  await mkdir(join(project.path, "backups"));
  await put("backups/a.docx", "private");
  await put("custom/b.md", "private");
  await put("~$lock.docx", "private");
  await put("unknown.zip", "private");
  await put("old.md", "old", 7.1);
  await put("future.md", "future", -1);
  await put("secret-customer.md", "private", 7);
  await put("office.pdf", "not a PDF", 2);
  const basic = await projectBinding(project, "personal", old);
  const full = await projectBinding(project, "personal", old, true);
  const plain = await projectSignals(basic, project, noon, signal, old);
  assert.equal(plain.status, "complete");
  assert.deepEqual(
    plain.changes.map((c) => c.when),
    [stamp(7).toISOString()]
  );
  const before = await projectSignals(full, project, noon, signal, old, true);
  assert.equal(before.status, "complete");
  assert.deepEqual(
    before.changes.map((c) => c.when),
    [stamp(2).toISOString(), stamp(7).toISOString()]
  );
  assert.doesNotMatch(JSON.stringify(before), /secret|customer|office|private|PDF|\.md|\.pdf/);
  assert.deepEqual(await projectSignals(full, project, noon, signal, old, true), before);
  await assert.rejects(projectSignals(basic, project, noon, signal, old, true), /授权/);
  await assert.rejects(projectSignals(full, project, noon, signal, "", true), /授权/);
  await put("office.pdf", "still bad!", 2);
  const next = await projectSignals(full, project, noon, signal, old, true);
  assert.equal(next.changes[0].object, before.changes[0].object);
  assert.notEqual(next.changes[0].version, before.changes[0].version);
  assert.deepEqual(next.changes[1], before.changes[1]);
  await assert.rejects(projectSignals(full, project, noon, AbortSignal.abort(), old, true), /abort/i);
});

test("C document gaps remain visible for damaged, hidden and oversized originals. Links, DTDs and external content never resolve", async (t) => {
  const { project, put } = fixture(t);
  const root = project.path;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  const pack = async (data: string) => {
    zip.file("word/document.xml", data);
    return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  };
  const source = await put("private.bin", "不公开文件");
  let symlinkCreated = false;
  try {
    await symlink(source, join(root, "linked.docx"));
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  await link(source, join(root, "hard.pdf"));
  await put("bad.pdf", "not a PDF");
  await put("size.docx", Buffer.alloc(maxOfficeBytes + 1));
  await put(
    "xml.docx",
    await pack(
      '<!DOCTYPE document [<!ENTITY x SYSTEM "file:///private">]><document><body><p>&x;</p></body></document>'
    )
  );
  await put("huge.docx", await pack("x".repeat(3 * 1024 * 1024 + 1)));
  const damaged = await pack("<document><body><p><t>不公开</t></p></body></document>");
  damaged.writeUInt32LE(1, damaged.lastIndexOf(Buffer.from("PK\x01\x02", "binary")) + 24);
  await put("damaged.docx", damaged);
  const body =
    "<document><body><p><r><rPr><vanish/></rPr><t>不公开</t></r><r><t>承诺</t></r></p>" +
    "<p><r><t>" +
    "字".repeat(129000) +
    "</t></r></p></body></document>";
  await put("partial.docx", await pack(body));
  const binding = await projectBinding(project, "work", "", true);
  const result = await list(readProject(binding, project, noon, signal, [], "", true));
  assert.deepEqual(
    result.items.map((i) => i.object),
    ["partial.docx"]
  );
  assert.match(result.items[0].text, /^承诺/);
  assert.equal(result.items[0].text.length, 128000);
  assert.doesNotMatch(JSON.stringify(result), /不公开/);
  const expectedGaps = symlinkCreated
    ? ["linked", "hard", "bad", "size", "xml", "huge", "damaged", "partial"]
    : ["hard", "bad", "size", "xml", "huge", "damaged", "partial"];
  for (const name of expectedGaps)
    assert.ok(
      result.gaps.some((g) => g.startsWith(name + ".")),
      name
    );
  assert.equal(result.pages[0].complete, false);
  const stop = new AbortController();
  const reading = readOfficeText("cancel.pdf", makePdf(), stop.signal);
  stop.abort();
  await assert.rejects(reading, /abort/i);
});
