import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Document, Packer, Paragraph } from "docx";
import ExcelJS from "exceljs";
import { listSearchFiles } from "../apps/desktop/src/DocumentSearch.js";
import { searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import { getGitDiff, getGitStatus, searchProjectContent } from "../apps/desktop/src/ProjectDevtools.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";

const run = promisify(execFile);

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-audit-search-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Git uses paths relative to the open workspace and reads NUL-delimited Unicode stats", async (t) => {
  const root = await workspace(t);
  const sub = join(root, "项目");
  await mkdir(sub);
  const git = (...args: string[]) => run("git", args, { cwd: root });
  await git("init", "--quiet");
  for (const path of ["outside.txt", "项目/中文.txt", "项目/ascii.txt", "项目/旧名.txt"]) {
    await writeFile(join(root, path), "base\n");
  }
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture"
  );
  await git("mv", "项目/旧名.txt", "项目/新名.txt");
  await appendFile(join(sub, "中文.txt"), "index\n");
  await git("add", "项目/中文.txt");
  await appendFile(join(sub, "中文.txt"), "working\n");
  await appendFile(join(sub, "ascii.txt"), "working\n");
  await appendFile(join(root, "outside.txt"), "outside\n");

  const result = await getGitStatus(sub);
  assert.equal(result.isRepo, true);
  assert.equal(result.files.length, 3);
  assert.ok(result.files.every((f) => f.path === join(sub, f.relativePath)));
  assert.equal(result.files.find((f) => f.relativePath === "ascii.txt")?.additions, 1);
  assert.equal(result.files.find((f) => f.relativePath === "中文.txt")?.additions, 2);
  assert.equal(result.files.find((f) => f.relativePath === "新名.txt")?.oldPath, "旧名.txt");
  const working = await getGitDiff(sub, "中文.txt");
  assert.equal(working.oldContent, "base\nindex\n");
  assert.equal(working.newContent, "base\nindex\nworking\n");
  assert.match(working.patch, /\+working/);
  const staged = await getGitDiff(sub, "中文.txt", true);
  assert.equal(staged.oldContent, "base\n");
  assert.equal(staged.newContent, "base\nindex\n");
  const atRoot = await getGitStatus(root);
  assert.ok(atRoot.files.some((f) => f.relativePath === "项目/中文.txt" && f.additions === 2));
});

test("both text engines return each occurrence, preserve UTF-16 positions and handle empty regex matches", async (t) => {
  const root = await workspace(t);
  const line = "甲🎵".repeat(130) + "标✨标";
  await writeFile(join(root, "记录.txt"), line + "\n标\n");
  const plain = await searchProjectContent(root, "标");
  assert.equal(plain.totalMatches, 3);
  const hits = plain.files[0].matches;
  assert.deepEqual(
    hits.map((h) => h.column),
    [391, 393, 1]
  );
  assert.ok(hits.every((h) => h.text.slice(h.matchStart, h.matchEnd) === "标"));
  const fallback = await searchProjectContent(root, "(?=标)", { regex: true, glob: "*.txt" });
  assert.equal(fallback.totalMatches, 3);
  assert.ok(fallback.files[0].matches.every((h) => h.matchStart === h.matchEnd));
  assert.deepEqual(
    fallback.files[0].matches.map((h) => h.column),
    [391, 393, 1]
  );
});

test("Office literal, regex, filename filters and project budgets share occurrence counts", async (t) => {
  const root = await workspace(t);
  const paragraphs = ["TOKEN token", ...Array<string>(8).fill("token"), "a".repeat(163000) + "TAILMARK"];
  const document = new Document({ sections: [{ children: paragraphs.map((text) => new Paragraph(text)) }] });
  await writeFile(join(root, "报告.docx"), await Packer.toBuffer(document));
  for (const options of [{}, { regex: true, glob: "*.docx" }, { glob: "报告.docx" }]) {
    const result = await searchProjectContent(root, "token", { ...options, maxMatches: 10 });
    assert.equal(result.totalMatches, 10);
    assert.equal(result.truncated, false);
  }
  assert.equal(
    (await searchProjectContent(root, "t.ke[n]", { regex: true, glob: "**/*.docx" })).totalMatches,
    10
  );
  assert.equal((await searchProjectContent(root, "token", { caseSensitive: true })).totalMatches, 9);
  assert.equal((await searchProjectContent(root, "token", { glob: "*.md" })).totalMatches, 0);
  assert.ok((await searchProjectContent(root, "TAILMARK")).files[0].matches[0].location?.kind === "word");
  await writeFile(join(root, "plain.md"), "token ".repeat(9));
  const mixed = await searchProjectContent(root, "token", { maxMatches: 10 });
  assert.equal(mixed.totalMatches, 10);
  assert.equal(mixed.truncated, true);
  assert.equal(mixed.files.find((f) => f.relativePath === "报告.docx")?.matches.length, 1);
  assert.equal((await searchProjectContent(root, "token", { maxMatches: 1 })).totalMatches, 1);
});

test("workbook search indexes actual cells on all sheets with stable one-based coordinates", async (t) => {
  const root = await workspace(t);
  const file = join(root, "数据.xlsx");
  const workbook = new ExcelJS.Workbook();
  const first = workbook.addWorksheet("首页");
  first.getCell("A1").value = "FIRST";
  first.getCell("A26").value = "LATESTROW";
  first.getCell("O2").value = "LATESTCOL";
  workbook.addWorksheet("交付表").getCell("B3").value = "LOCATE_ME";
  workbook.addWorksheet("空表");
  const fourth = workbook.addWorksheet("末表");
  fourth.getCell("A1").value = "FOURTH";
  fourth.getCell("BA402").value = "FAR_CELL";
  await workbook.xlsx.writeFile(file);
  for (const [query, sheet, row, column] of [
    ["FIRST", "首页", 1, 1],
    ["LATESTROW", "首页", 26, 1],
    ["LATESTCOL", "首页", 2, 15],
    ["LOCATE_ME", "交付表", 3, 2],
    ["FOURTH", "末表", 1, 1],
    ["FAR_CELL", "末表", 402, 53],
  ] as const) {
    const target = { kind: "spreadsheet" as const, sheet, row, column };
    const global = await searchWorkspaceRichDocs(root, query);
    const right = await searchProjectContent(root, query);
    assert.deepEqual(global[0]?.location, target);
    assert.deepEqual(right.files[0]?.matches[0]?.location, target);
    const focused = (await readSpreadsheetPreview(file, target)).sheets.find((s) => s.name === sheet)!;
    assert.equal(
      focused.rows[row - 1 - (focused.rowOffset ?? 0)]?.[column - 1 - (focused.columnOffset ?? 0)],
      query
    );
    assert.ok(focused.rows.length <= 200 && focused.rows[0].length <= 40);
  }
  assert.equal((await searchWorkspaceRichDocs(root, "行省略")).length, 0);
  assert.equal((await searchProjectContent(root, "行省略")).totalMatches, 0);
});

test("both searches find an Office document beyond six directories and 600 entries", async (t) => {
  const root = await workspace(t);
  const nested = join(root, "zz", "b", "c", "d", "e", "f");
  await mkdir(nested, { recursive: true });
  for (let i = 0; i < 600; i++) await writeFile(join(root, "a" + i + ".bin"), "");
  const document = new Document({ sections: [{ children: [new Paragraph("DEEP_NEEDLE")] }] });
  await writeFile(join(nested, "深层.docx"), await Packer.toBuffer(document));
  const files = await listSearchFiles(root);
  assert.equal(files.length, 601);
  assert.equal((await searchWorkspaceRichDocs(root, "DEEP_NEEDLE", { files }))[0]?.name, "深层.docx");
  assert.equal((await searchProjectContent(root, "DEEP_NEEDLE")).totalMatches, 1);
});

test("PDF text search retains the actual page number after page 20", async (t) => {
  const root = await workspace(t);
  const pageCount = 21;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 21 /Kids [" +
      Array.from({ length: pageCount }, (_, i) => 4 + 2 * i + " 0 R").join(" ") +
      "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < pageCount; i++) {
    const body = "BT /F1 11 Tf 30 80 Td (auditpage" + (i + 1) + "token) Tj ET";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        (5 + 2 * i) +
        " 0 R >>"
    );
    objects.push("<< /Length " + body.length + " >>\nstream\n" + body + "\nendstream");
  }
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  objects.forEach((object, i) => {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  });
  const xref = pdf.length;
  pdf +=
    "xref\n0 " +
    offsets.length +
    "\n" +
    offsets.join("\n") +
    "\ntrailer\n<< /Size " +
    offsets.length +
    " /Root 1 0 R >>\nstartxref\n" +
    xref +
    "\n%%EOF";
  await writeFile(join(root, "pages.pdf"), pdf, "ascii");
  for (const page of [1, 21]) {
    const query = "auditpage" + page + "token";
    assert.deepEqual((await searchWorkspaceRichDocs(root, query))[0]?.location, { kind: "pdf", page });
    assert.deepEqual((await searchProjectContent(root, query)).files[0]?.matches[0]?.location, {
      kind: "pdf",
      page,
    });
  }
});

test("regex search handles escaped literals in Office docs and preserves ripgrep hits for Rust-only flags", async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, "notes.txt"), "alpha-beta\nAlphaBeta\n");
  const document = new Document({ sections: [{ children: [new Paragraph("alpha-beta in docx")] }] });
  await writeFile(join(root, "spec.docx"), await Packer.toBuffer(document));
  const escaped = await searchProjectContent(root, "alpha\\-beta", { regex: true });
  assert.equal(escaped.totalMatches, 2);
  assert.ok(escaped.files.some((f) => f.relativePath === "spec.docx"));
  if (escaped.engine === "rg") {
    const rustFlag = await searchProjectContent(root, "(?i)alphabeta", { regex: true, caseSensitive: true });
    assert.equal(rustFlag.engine, "rg");
    assert.equal(rustFlag.totalMatches, 1);
    assert.equal(rustFlag.files[0]?.relativePath, "notes.txt");
  }
});
