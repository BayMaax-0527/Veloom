import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import {
  compileFileAttachmentForPrompt,
  compileLoomNoteForPrompt,
  saveImageAssetToProject,
} from "../apps/desktop/src/document-prompt-compiler.js";
import { parseMindMapJson, type MindMapDocument } from "../packages/shared/src/mindmap.js";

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

    const mapPath = join(projectDir, "launch.mindmap.json");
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
        name: "launch.mindmap.json",
        path: mapPath,
        relativePath: "launch.mindmap.json",
        promptIntent: "create",
      },
      projectRoot: projectDir,
      authorizedLocalPaths,
      assertInsideProject: mockAssertInsideProject,
      imageIndexOffset: 1, // simulate 1 direct image already attached before this doc
    });

    assert.equal(whole.images.length, 2, "should extract workspace asset + legacy base64 and block unauthorized external image");
    assert.equal(whole.images[0].mimeType, "image/png");
    assert.equal(whole.images[0].data, TINY_PNG.toString("base64"));
    assert.equal(whole.images[1].data, RED_PNG.toString("base64"));
    assert.ok(!whole.textRef.includes("data:image/png;base64"), "must strip raw base64 from compiled text");
    assert.ok(whole.textRef.includes("[视觉图片 #2: 主视觉封面.png]"), "numbering respects imageIndexOffset");
    assert.ok(whole.textRef.includes("[视觉图片 #3: legacy-slide.png]"));
    assert.ok(whole.textRef.includes("创作模式说明"));
    assert.ok(whole.textRef.includes("<linked_files>"));
    assert.ok(whole.textRef.includes("[空间文件] budget.csv"));
    assert.ok(whole.textRef.includes("[已授权本地文件] client-deck.pdf"));
    assert.ok(whole.textRef.includes("[外部路径提示]"));
    assert.ok(whole.textRef.includes("<linked_loom_notes>"));
    assert.ok(whole.textRef.includes("品牌语气规范"));
    assert.ok(whole.textRef.includes("<linked_urls>"));
    assert.ok(whole.textRef.includes("https://veloom.example/launch"));

    // 2) Branch-scoped mode: only includes branch-a + leaf-a1, excludes branch-b!
    const scoped = await compileFileAttachmentForPrompt({
      attachment: {
        id: `file:${mapPath}`,
        kind: "file",
        name: "launch.mindmap.json",
        path: mapPath,
        relativePath: "launch.mindmap.json",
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
    assert.ok(!scoped.textRef.includes("- 外部未授权路径隔离测试"), "sibling branch nodes must not be serialized in scoped outline");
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
      `完整数据见 [Q3 财报](./q3-report.pdf)、[Q3 报价表.xlsx](file://${encodeURI(authorizedExtXlsx)})、[未授权合同](file://${encodeURI(unauthorizedExtDoc)}) 与 [官网资料](https://veloom.example/docs)。`,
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

    assert.equal(compiled.images.length, 2, "must extract workspace relative image + inline base64, and reject both outside traversal images");
    assert.equal(compiled.images[0].data, TINY_PNG.toString("base64"));
    assert.equal(compiled.images[1].data, RED_PNG.toString("base64"));
    assert.ok(!compiled.textRef.includes("data:image/png;base64"), "inline base64 must be stripped from compiled text");
    assert.ok(compiled.textRef.includes("[视觉图片 #1]"));
    assert.ok(compiled.textRef.includes("[文内图片 #2: 内嵌原型]"));
    assert.ok(compiled.textRef.includes("TAIL_SENTINEL_MUST_SURVIVE_COMPILATION"));
    assert.ok(compiled.textRef.includes("创作模式说明"));
    assert.ok(compiled.textRef.includes("[空间文件] Q3 财报"));
    assert.ok(compiled.textRef.includes("[已授权本地文件] Q3 报价表.xlsx"), "authorized file:// link with spaces & CJK must compile cleanly");
    assert.ok(compiled.textRef.includes("[外部路径提示] 未授权合同"), "unauthorized file:// link must remain safely isolated");
    const urlsBlock = /<linked_urls>([\s\S]*?)<\/linked_urls>/.exec(compiled.textRef)?.[1] ?? "";
    assert.ok(urlsBlock.includes("https://veloom.example/docs"));
    assert.ok(!urlsBlock.includes("https://ignored.example/in-code"), "URLs inside fenced code blocks must not enter linked_urls");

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
