import assert from "node:assert/strict";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  assertMindMapBranches,
  compileFileAttachmentForPrompt,
  compileLoomNoteForPrompt,
  saveImageAssetToProject,
} from "../apps/desktop/src/DocumentPromptCompiler.js";
import {
  classifyAttachmentKind,
  classifyAttachmentPickerCategory,
  formatAttachmentKindLabel,
  isPreviewableAttachment,
} from "../packages/shared/src/AttachmentTypes.js";
import { saveEditableText, readEditableText } from "../packages/shared/src/ProjectFiles.js";
import {
  createDefaultMindMap,
  parseMindMapJson,
  type MindMapDocument,
} from "../packages/shared/src/Mindmap.js";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { Document, Packer, Paragraph } from "docx";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

// Distinct second PNG (1x1 red pixel) so dedupe treats it as a separate image
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mockAssertInsideProject(
  targetPath: string,
  projectRoot: string,
  allowMissing = false
): Promise<string> {
  const realRoot = realpathSync(projectRoot);
  const absTarget = resolve(realRoot, targetPath);
  const realTarget = existsSync(absTarget) ? realpathSync(absTarget) : absTarget;
  const rel = relative(realRoot, realTarget);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
    if (!allowMissing && !existsSync(realTarget)) {
      throw new Error("missing file");
    }
    return realTarget;
  }
  throw new Error("outside project");
}

test("saveImageAssetToProject persists content-addressed images and computes relative markdown paths", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-asset-test-")));
  try {
    mkdirSync(join(root, "docs", "nested"), { recursive: true });
    const rootDoc = join(root, "brief.md");
    const nestedDoc = join(root, "docs", "nested", "spec.md");
    writeFileSync(rootDoc, "# Brief\n");
    writeFileSync(nestedDoc, "# Nested\n");

    const first = await saveImageAssetToProject({
      projectRoot: root,
      fileName: "产品架构图 v1.png",
      mimeType: "image/png",
      dataBase64: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
      documentPath: rootDoc,
      assertInsideProject: mockAssertInsideProject,
    });
    assert.ok(first.relativePath.startsWith("assets/"));
    assert.ok(first.relativePath.endsWith(".png"));
    assert.equal(first.markdownPath, `./${first.relativePath}`);
    assert.equal(existsSync(first.path), true);

    // Same bytes from nested document -> deduplicates to exact same disk file with ../../assets/... path
    const second = await saveImageAssetToProject({
      projectRoot: root,
      fileName: "产品架构图 v1.png",
      mimeType: "image/png",
      dataBase64: TINY_PNG.toString("base64"),
      documentPath: nestedDoc,
      assertInsideProject: mockAssertInsideProject,
    });
    assert.equal(second.path, first.path);
    assert.equal(second.markdownPath, `../../${first.relativePath}`);

    // Reject unsupported MIME
    await assert.rejects(
      () =>
        saveImageAssetToProject({
          projectRoot: root,
          fileName: "doc.pdf",
          mimeType: "application/pdf",
          dataBase64: TINY_PNG.toString("base64"),
          assertInsideProject: mockAssertInsideProject,
        }),
      /仅支持保存/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileFileAttachmentForPrompt compiles MindMap with local + base64 images, multi-refs, and branch scoping", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-mm-compile-")));
  const projectDir = join(root, "workspace");
  const outsideDir = join(root, "outside");
  try {
    mkdirSync(join(projectDir, "assets"), { recursive: true });
    mkdirSync(join(projectDir, "docs"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const assetImgPath = join(projectDir, "assets", "hero-11223344.png");
    writeFileSync(assetImgPath, TINY_PNG);
    const budgetCsv = join(projectDir, "docs", "budget.csv");
    writeFileSync(budgetCsv, "item,cost\ninfra,1000\n");
    const authorizedExt = join(outsideDir, "client-deck.pdf");
    writeFileSync(authorizedExt, "pdf-stub");
    const unauthorizedExt = join(outsideDir, "secret.png");
    writeFileSync(unauthorizedExt, RED_PNG);

    const mapDoc: MindMapDocument = {
      version: 1,
      title: "Q3 产品发布规划",
      rootId: "root",
      layout: "mind",
      edgeStyle: "curve",
      rainbow: true,
      nodes: {
        root: {
          id: "root",
          label: "Q3 产品发布规划",
          parentId: null,
          children: ["branch-a", "branch-b"],
          note: "面向投资人与客户的核心发布蓝本",
        },
        "branch-a": {
          id: "branch-a",
          label: "产品视觉与核心卖点",
          parentId: "root",
          children: ["leaf-a1"],
          image: "assets/hero-11223344.png",
          imageName: "主视觉封面.png",
          filePath: "docs/budget.csv",
          refs: [
            { kind: "file", label: "budget.csv", target: "docs/budget.csv" },
            { kind: "file", label: "client-deck.pdf", target: authorizedExt },
            { kind: "loom_note", label: "品牌语气规范", target: "loom2:brand-tone" },
          ],
          url: "https://veloom.example/launch",
        },
        "leaf-a1": {
          id: "leaf-a1",
          label: "旧版内嵌配图节点",
          parentId: "branch-a",
          children: [],
          image: `data:image/png;base64,${RED_PNG.toString("base64")}`,
          imageName: "legacy-slide.png",
        },
        "branch-b": {
          id: "branch-b",
          label: "外部未授权路径隔离测试",
          parentId: "root",
          children: [],
          image: unauthorizedExt,
          imageName: "secret.png",
          filePath: unauthorizedExt,
        },
      },
      links: [{ id: "l-1", from: "branch-a", to: "branch-b", label: "联动" }],
      frames: [{ id: "f-1", name: "视觉组", ids: ["branch-a", "leaf-a1"] }],
      updatedAt: new Date().toISOString(),
    };

    const mapPath = join(projectDir, "launch.vmap");
    writeFileSync(mapPath, JSON.stringify(mapDoc, null, 2));

    // Verify parseMindMapJson preserves all 3 ref kinds including loom_note
    const reparsed = parseMindMapJson(JSON.stringify(mapDoc));
    assert.equal(reparsed.nodes["branch-a"].refs?.length, 3);
    assert.equal(reparsed.nodes["branch-a"].refs?.[2].kind, "loom_note");

    const authorizedLocalPaths = new Set<string>([realpathSync(authorizedExt)]);

    // 1) Whole-map create mode: extracts both valid images, blocks unauthorized external image
    const whole = await compileFileAttachmentForPrompt({
      attachment: {
        id: `file:${mapPath}`,
        kind: "file",
        name: "launch.vmap",
        path: mapPath,
        relativePath: "launch.vmap",
        promptIntent: "create",
      },
      projectRoot: projectDir,
      authorizedLocalPaths,
      assertInsideProject: mockAssertInsideProject,
      imageIndexOffset: 1, // simulate 1 direct image already attached before this doc
    });

    assert.equal(
      whole.images.length,
      2,
      "should extract workspace asset + legacy base64 and block unauthorized external image"
    );
    assert.equal(whole.images[0].mimeType, "image/png");
    assert.equal(whole.images[0].data, TINY_PNG.toString("base64"));
    assert.equal(whole.images[1].data, RED_PNG.toString("base64"));
    assert.ok(!whole.textRef.includes("data:image/png;base64"), "must strip raw base64 from compiled text");
    assert.ok(whole.textRef.includes("[视觉图片 #2: 主视觉封面.png]"), "numbering respects imageIndexOffset");
    assert.ok(whole.textRef.includes("[视觉图片 #3: legacy-slide.png]"));
    assert.ok(whole.textRef.includes("创作模式说明"));
    assert.ok(whole.textRef.includes("<linked_files>"));
    assert.ok(whole.textRef.includes("[空间文件 · CSV] budget.csv"));
    assert.ok(
      whole.textRef.includes('A2: "infra"\nB2: "1000"'),
      "CSV linked attachment should preserve source coordinates and values"
    );
    assert.ok(whole.textRef.includes("[已授权本地文件 · PDF] client-deck.pdf"));
    assert.ok(whole.textRef.includes("[外部路径提示 · 图片]"));
    assert.ok(whole.textRef.includes("<linked_loom_notes>"));
    assert.ok(whole.textRef.includes("品牌语气规范"));
    assert.ok(whole.textRef.includes("<linked_urls>"));
    assert.ok(whole.textRef.includes("https://veloom.example/launch"));

    // 2) Branch-scoped mode: only includes branch-a + leaf-a1, excludes branch-b!
    const scoped = await compileFileAttachmentForPrompt({
      attachment: {
        id: `file:${mapPath}`,
        kind: "file",
        name: "launch.vmap",
        path: mapPath,
        relativePath: "launch.vmap",
        nodeIds: ["branch-a"],
        promptIntent: "create",
      },
      projectRoot: projectDir,
      authorizedLocalPaths,
      assertInsideProject: mockAssertInsideProject,
    });

    assert.equal(scoped.images.length, 2);
    assert.ok(scoped.textRef.includes("所选分支"));
    assert.ok(scoped.textRef.includes("产品视觉与核心卖点"));
    assert.ok(scoped.textRef.includes("旧版内嵌配图节点"));
    assert.ok(
      !scoped.textRef.includes("- 外部未授权路径隔离测试"),
      "sibling branch nodes must not be serialized in scoped outline"
    );
    assert.doesNotMatch(scoped.textRef, /外部未授权路径隔离测试|联动|面向投资人/);

    const access = {
      projectRoot: projectDir,
      authorizedLocalPaths,
      assertInsideProject: mockAssertInsideProject,
    };
    const ref = {
      id: "branch",
      kind: "file" as const,
      name: "launch.vmap",
      path: mapPath,
      nodeIds: ["branch-a"],
    };
    await assertMindMapBranches([ref], access);
    const replacement = createDefaultMindMap("已更新的导图");
    replacement.nodes["n-1"].label = mapDoc.nodes["branch-a"].label;
    replacement.nodes["n-2"].note = "仅内部 Q732-181";
    replacement.frames = [{ id: "f2", name: "跨范围外框", ids: ["n-1", "n-2"] }];
    await saveEditableText(
      projectDir,
      mapPath,
      JSON.stringify(replacement),
      (await readEditableText(mapPath)).revision
    );
    for (const nodeIds of [["branch-a"], ["branch-a", "n-1"], [], ["root"], ["toString"]]) {
      const attachment = { ...ref, nodeIds };
      await assert.rejects(assertMindMapBranches([attachment], access), /重新选择/);
      await assert.rejects(compileFileAttachmentForPrompt({ ...access, attachment }), /重新选择/);
    }
    const selected = await compileFileAttachmentForPrompt({
      ...access,
      attachment: { ...ref, nodeIds: ["n-1"] },
    });
    assert.doesNotMatch(selected.textRef, /Q732-181|跨范围外框/);
    const full = await compileFileAttachmentForPrompt({
      ...access,
      attachment: { ...ref, nodeIds: undefined },
    });
    assert.match(full.textRef, /Q732-181/);
    const valid = JSON.stringify(replacement);
    const bad = [
      '{"note":"K107",',
      JSON.stringify({ ...replacement, version: 2 }),
      "{}",
      "",
      '{"rootId":"r","nodes":{"r":{"label":"x","children":["missing"]}}}',
    ];
    for (const [index, raw] of bad.entries()) {
      const path = join(projectDir, `broken${index}.vmap`);
      writeFileSync(path, raw);
      const before = await readEditableText(path);
      assert.throws(() => parseMindMapJson(raw), /原文件已保留/);
      await assert.rejects(saveEditableText(projectDir, path, valid, before.revision), /原文件已保留/);
      await assert.rejects(
        compileFileAttachmentForPrompt({ ...access, attachment: { ...ref, path } }),
        /原文件已保留/
      );
      assert.deepEqual(readFileSync(path), Buffer.from(raw));
    }
    await assert.rejects(
      saveEditableText(projectDir, mapPath, bad[0], (await readEditableText(mapPath)).revision),
      /原文件已保留/
    );
    assert.equal(readFileSync(mapPath, "utf8"), valid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileFileAttachmentForPrompt compiles Markdown with relative + base64 images, code-fence isolation, and security boundary", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-md-compile-")));
  const projectDir = join(root, "workspace");
  const outsideDir = join(root, "outside");
  try {
    mkdirSync(join(projectDir, "assets"), { recursive: true });
    mkdirSync(join(projectDir, "docs"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const assetImg = join(projectDir, "assets", "chart-aabbccdd.png");
    writeFileSync(assetImg, TINY_PNG);
    const reportPdf = join(projectDir, "docs", "q3-report.pdf");
    writeFileSync(reportPdf, "pdf-bytes");
    const secretOutsideImg = join(outsideDir, "private.png");
    writeFileSync(secretOutsideImg, RED_PNG);
    const authorizedExtXlsx = join(outsideDir, "Q3 报价表.xlsx");
    writeFileSync(authorizedExtXlsx, "xlsx-stub");
    const unauthorizedExtDoc = join(outsideDir, "secret-contract.pdf");
    writeFileSync(unauthorizedExtDoc, "secret-pdf");

    // Build a huge inline base64-like padding scenario to verify body prose after base64 is NEVER truncated!
    const mdContent = [
      "# 年度发布会方案",
      "",
      "## 1. 封面视觉",
      "![本地图表](../assets/chart-aabbccdd.png)",
      "",
      "## 2. 旧版内嵌图片",
      `![内嵌原型](data:image/png;base64,${RED_PNG.toString("base64")})`,
      "",
      "## 3. 代码块内的示例图片不应被提取",
      "```markdown",
      "![示例图](../assets/chart-aabbccdd.png)",
      "[假链接](https://ignored.example/in-code)",
      "```",
      "",
      "## 4. 安全边界测试（越界相对路径与外部绝对路径）",
      "![越界图](../../outside/private.png)",
      `![绝对越界图](${secretOutsideImg})`,
      "",
      "## 5. 参考附件与结尾结论",
      `完整数据见 [Q3 财报](./q3-report.pdf)、[Q3 报价表.xlsx](${pathToFileURL(authorizedExtXlsx).href})、[未授权合同](${pathToFileURL(unauthorizedExtDoc).href}) 与 [官网资料](https://veloom.example/docs)。`,
      "TAIL_SENTINEL_MUST_SURVIVE_COMPILATION",
    ].join("\n");

    const mdPath = join(projectDir, "docs", "launch-brief.md");
    writeFileSync(mdPath, mdContent);

    const compiled = await compileFileAttachmentForPrompt({
      attachment: {
        id: `file:${mdPath}`,
        kind: "file",
        name: "launch-brief.md",
        path: mdPath,
        relativePath: "docs/launch-brief.md",
        promptIntent: "create",
      },
      projectRoot: projectDir,
      authorizedLocalPaths: new Set([realpathSync(authorizedExtXlsx)]),
      assertInsideProject: mockAssertInsideProject,
    });

    assert.equal(
      compiled.images.length,
      2,
      "must extract workspace relative image + inline base64, and reject both outside traversal images"
    );
    assert.equal(compiled.images[0].data, TINY_PNG.toString("base64"));
    assert.equal(compiled.images[1].data, RED_PNG.toString("base64"));
    assert.ok(
      !compiled.textRef.includes("data:image/png;base64"),
      "inline base64 must be stripped from compiled text"
    );
    assert.ok(compiled.textRef.includes("[视觉图片 #1]"));
    assert.ok(compiled.textRef.includes("[文内图片 #2: 内嵌原型]"));
    assert.ok(compiled.textRef.includes("TAIL_SENTINEL_MUST_SURVIVE_COMPILATION"));
    assert.ok(compiled.textRef.includes("创作模式说明"));
    assert.ok(compiled.textRef.includes("[空间文件 · PDF] Q3 财报"));
    assert.ok(
      compiled.textRef.includes("[已授权本地文件 · Excel] Q3 报价表.xlsx"),
      "authorized file:// link with spaces & CJK must compile cleanly"
    );
    assert.ok(
      compiled.textRef.includes("[外部路径提示 · PDF] 未授权合同"),
      "unauthorized file:// link must remain safely isolated"
    );
    const urlsBlock = /<linked_urls>([\s\S]*?)<\/linked_urls>/.exec(compiled.textRef)?.[1] ?? "";
    assert.ok(urlsBlock.includes("https://veloom.example/docs"));
    assert.ok(
      !urlsBlock.includes("https://ignored.example/in-code"),
      "URLs inside fenced code blocks must not enter linked_urls"
    );

    // Also verify compileLoomNoteForPrompt extracts embedded images cleanly
    const loomCompiled = await compileLoomNoteForPrompt({
      attachment: {
        id: "loom2:note-1",
        kind: "loom_note",
        name: "设计灵感",
        relativePath: "docs/design.md",
        promptIntent: "create",
      },
      content: `# 灵感\n\n<img src="data:image/png;base64,${TINY_PNG.toString("base64")}" alt="草图" />\n`,
      projectRoot: projectDir,
      authorizedLocalPaths: new Set(),
      assertInsideProject: mockAssertInsideProject,
    });
    assert.equal(loomCompiled.images.length, 1);
    assert.ok(loomCompiled.textRef.includes("[文内图片 #1: 草图]"));
    assert.ok(!loomCompiled.textRef.includes("data:image/png;base64"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unified attachment registry and prompt compiler support Word, PPT, Excel, TSV, HTML, Code, and MindMap image refs", async () => {
  // 1) Verify canonical classification & previewability across all key formats
  const cases: Array<[string, string, string, string]> = [
    ["spec.pdf", "pdf", "office", "PDF"],
    ["proposal.docx", "word", "office", "Word"],
    ["pitch.pptx", "ppt", "office", "PPT"],
    ["budget.xlsx", "spreadsheet", "spreadsheet", "Excel"],
    ["metrics.csv", "spreadsheet", "spreadsheet", "CSV"],
    ["metrics.tsv", "spreadsheet", "spreadsheet", "TSV"],
    ["landing.html", "html", "code", "HTML"],
    ["engine.ts", "code", "code", "TS"],
    ["script.py", "code", "code", "PY"],
    ["brief.markdown", "markdown", "markdown", "Markdown"],
    ["plan.vmap", "mindmap", "mindmap", "思维导图"],
    ["legacy.mindmap.json", "code", "code", "JSON"],
    ["hero.png", "image", "media", "图片"],
    ["demo.mp4", "video", "media", "视频"],
  ];
  for (const [name, kind, cat, label] of cases) {
    assert.equal(classifyAttachmentKind(name), kind, `${name} kind`);
    assert.equal(classifyAttachmentPickerCategory(name), cat, `${name} picker category`);
    assert.equal(formatAttachmentKindLabel(name), label, `${name} badge label`);
    assert.equal(isPreviewableAttachment(name), true, `${name} previewable`);
  }

  // 2) Build real Word (.docx), PPT (.pptx), Excel (.xlsx), TSV, HTML, Code (.ts), and ref-attached Image
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-allfmt-compile-")));
  try {
    mkdirSync(join(root, "assets"), { recursive: true });
    mkdirSync(join(root, "files"), { recursive: true });

    // Real DOCX
    const docxDoc = new Document({
      sections: [{ children: [new Paragraph("WORD_SENTINEL_架构综述：多端协同引擎")] }],
    });
    const docxPath = join(root, "files", "spec.docx");
    writeFileSync(docxPath, await Packer.toBuffer(docxDoc));

    // Real PPTX (minimal valid OOXML slide + notes)
    const pptZip = new JSZip();
    pptZip.file(
      "ppt/slides/slide1.xml",
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>PPT_SENTINEL_发布节奏</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q3 完成全格式附件统一</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    );
    const pptxPath = join(root, "files", "deck.pptx");
    writeFileSync(pptxPath, await pptZip.generateAsync({ type: "nodebuffer" }));

    // Real XLSX
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("预算汇总");
    ws.addRow(["科目", "金额"]);
    ws.addRow(["XLSX_SENTINEL_算力", 88000]);
    const xlsxPath = join(root, "files", "budget.xlsx");
    await wb.xlsx.writeFile(xlsxPath);

    // Real TSV, HTML, Code (.ts), and Image ref
    writeFileSync(join(root, "files", "kpi.tsv"), "metric\tvalue\nTSV_SENTINEL_留存\t94%\n", "utf8");
    writeFileSync(
      join(root, "files", "landing.html"),
      "<!doctype html><html><body><h1>HTML_SENTINEL_落地页原型</h1></body></html>",
      "utf8"
    );
    writeFileSync(
      join(root, "files", "service.ts"),
      "export function calcTotal() { return 'CODE_SENTINEL_OK'; }\n",
      "utf8"
    );
    writeFileSync(join(root, "assets", "ref-only-visual.png"), RED_PNG);

    const mapDoc: MindMapDocument = {
      version: 1,
      title: "全格式附件统一验证",
      rootId: "root",
      layout: "mind",
      edgeStyle: "curve",
      rainbow: true,
      nodes: {
        root: {
          id: "root",
          label: "全格式附件统一验证",
          parentId: null,
          children: ["n1"],
        },
        n1: {
          id: "n1",
          label: "所有已支持预览格式附件",
          parentId: "root",
          children: [],
          refs: [
            { kind: "file", label: "spec.docx", target: "files/spec.docx" },
            { kind: "file", label: "deck.pptx", target: "files/deck.pptx" },
            { kind: "file", label: "budget.xlsx", target: "files/budget.xlsx" },
            { kind: "file", label: "kpi.tsv", target: "files/kpi.tsv" },
            { kind: "file", label: "landing.html", target: "files/landing.html" },
            { kind: "file", label: "service.ts", target: "files/service.ts" },
            { kind: "file", label: "ref-only-visual.png", target: "assets/ref-only-visual.png" },
          ],
        },
      },
      links: [],
      frames: [],
      updatedAt: new Date().toISOString(),
    };
    const mapPath = join(root, "all-formats.vmap");
    writeFileSync(mapPath, JSON.stringify(mapDoc, null, 2));

    const compiled = await compileFileAttachmentForPrompt({
      attachment: {
        id: `file:${mapPath}`,
        kind: "file",
        name: "all-formats.vmap",
        path: mapPath,
        relativePath: "all-formats.vmap",
        promptIntent: "create",
      },
      projectRoot: root,
      authorizedLocalPaths: new Set(),
      assertInsideProject: mockAssertInsideProject,
    });

    assert.equal(
      compiled.images.length,
      1,
      "image attached via MindMap node.refs must be extracted as multimodal visual block"
    );
    assert.equal(compiled.images[0].data, RED_PNG.toString("base64"));
    assert.ok(compiled.textRef.includes("[空间文件 · Word] spec.docx"));
    assert.ok(compiled.textRef.includes("WORD_SENTINEL_架构综述"));
    assert.ok(compiled.textRef.includes("[空间文件 · PPT] deck.pptx"));
    assert.ok(compiled.textRef.includes("PPT_SENTINEL_发布节奏"));
    assert.ok(compiled.textRef.includes("[空间文件 · Excel] budget.xlsx"));
    assert.ok(compiled.textRef.includes("XLSX_SENTINEL_算力"));
    assert.ok(compiled.textRef.includes("[空间文件 · TSV] kpi.tsv"));
    assert.ok(compiled.textRef.includes("TSV_SENTINEL_留存"));
    assert.ok(compiled.textRef.includes("[空间文件 · HTML] landing.html"));
    assert.ok(compiled.textRef.includes("HTML_SENTINEL_落地页原型"));
    assert.ok(compiled.textRef.includes("[空间文件 · TS] service.ts"));
    assert.ok(compiled.textRef.includes("CODE_SENTINEL_OK"));
    assert.ok(compiled.textRef.includes("已附带视觉图片 #1"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
