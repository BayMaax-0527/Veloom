import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import JSZip from "jszip";
import {
  generateDocxBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
} from "../packages/shared/src/OfficeDeliverables.js";
import { createDefaultMindMap } from "../packages/shared/src/Mindmap.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { writeStateJson } from "../packages/shared/src/StateFiles.js";
import { prepareMessagesForModelVision } from "../packages/acp-gateway/src/ApiClientProviders.js";
import {
  formatFileAttachmentPromptRef,
  inspectHostPathsForChat,
} from "../apps/desktop/src/ChatAttachments.js";
import { compileFileAttachmentForPrompt } from "../apps/desktop/src/DocumentPromptCompiler.js";
import { fetchPublicImageDataUrl } from "../apps/desktop/src/RemoteImagePrefetch.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { attachmentMetaText } from "../packages/ui/src/components/ChatAttachments.js";
import {
  buildDocumentDocxBase64,
  buildStandaloneDocumentHtml,
  inlineLocalImagesForExport,
} from "../packages/ui/src/components/markdown/Export.js";
import { exportMindMapToFile } from "../packages/ui/src/components/mindmap/Export.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_WEBP_DATA_URL = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

function buildTwoPageAsciiTextPdf(page1Text: string, page2Text: string): Buffer {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const stream1 = `BT /F1 14 Tf 50 720 Td (${esc(page1Text)}) Tj ET`;
  const stream2 = `BT /F1 14 Tf 50 720 Td (${esc(page2Text)}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream1)} >>\nstream\n${stream1}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>",
    `<< /Length ${Buffer.byteLength(stream2)} >>\nstream\n${stream2}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

test("P0-3: compileFileAttachmentForPrompt injects embedded PDF text and Word/Excel/PPT content", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-batch3-p03-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pdfPath = join(root, "spec.pdf");
  const docxPath = join(root, "proposal.docx");
  const xlsxPath = join(root, "budget.xlsx");
  const pptxPath = join(root, "deck.pptx");

  await writeFile(
    pdfPath,
    buildTwoPageAsciiTextPdf(
      "Veloom Architecture Specification Section Alpha 2026 Revenue Target 980000 USD with detailed milestones.",
      "Page Two Implementation Roadmap Phase Beta automated regression verification."
    )
  );
  await writeFile(
    docxPath,
    await generateDocxBuffer({
      title: "季度技术方案",
      sections: [{ heading: "核心结论", paragraphs: ["Word附件正文提取验证通过-MARKER-DOCX-77"] }],
    })
  );
  await writeFile(
    xlsxPath,
    await generateXlsxBuffer({
      sheets: [{ name: "预算明细", headers: ["科目", "金额"], rows: [["算力集群", "128000"]] }],
    })
  );
  await writeFile(
    pptxPath,
    await generatePptxBuffer({
      title: "产品路线图",
      slides: [
        {
          title: "关键里程碑",
          bullets: ["PPT附件幻灯片提取验证-MARKER-PPTX-99"],
          notes: "演讲者备注核验",
        },
      ],
    })
  );

  const authorized = new Set<string>();
  const assertInside = (target: string, proj: string) => resolveProjectPath(proj, target);

  const pdfCompiled = await compileFileAttachmentForPrompt({
    attachment: { id: "f-pdf", kind: "file", name: "spec.pdf", path: pdfPath },
    projectRoot: root,
    authorizedLocalPaths: authorized,
    assertInsideProject: assertInside,
  });
  assert.ok(pdfCompiled.textRef.includes("980000 USD"), `expected PDF text layer in: ${pdfCompiled.textRef}`);
  assert.ok(pdfCompiled.textRef.includes("Phase Beta"));

  const docxCompiled = await compileFileAttachmentForPrompt({
    attachment: { id: "f-docx", kind: "file", name: "proposal.docx", path: docxPath },
    projectRoot: root,
    authorizedLocalPaths: authorized,
    assertInsideProject: assertInside,
  });
  assert.ok(
    docxCompiled.textRef.includes("MARKER-DOCX-77"),
    `expected DOCX text in: ${docxCompiled.textRef}`
  );

  const xlsxCompiled = await compileFileAttachmentForPrompt({
    attachment: { id: "f-xlsx", kind: "file", name: "budget.xlsx", path: xlsxPath },
    projectRoot: root,
    authorizedLocalPaths: authorized,
    assertInsideProject: assertInside,
  });
  assert.ok(xlsxCompiled.textRef.includes("预算明细") && xlsxCompiled.textRef.includes("128000"));

  const pptxCompiled = await compileFileAttachmentForPrompt({
    attachment: { id: "f-pptx", kind: "file", name: "deck.pptx", path: pptxPath },
    projectRoot: root,
    authorizedLocalPaths: authorized,
    assertInsideProject: assertInside,
  });
  assert.ok(
    pptxCompiled.textRef.includes("MARKER-PPTX-99") && pptxCompiled.textRef.includes("演讲者备注核验")
  );
});

test("P0-3 & P1-5: veloom_read_document and read_project_file support authorized external >5000-char files across API and workspace-mcp", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "veloom-batch3-p15-")));
  const projectRoot = join(base, "project");
  const externalDir = join(base, "external");
  const draftsDir = join(base, "drafts");
  const runtimeDir = join(base, "runtime");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(externalDir, { recursive: true });
  await mkdir(draftsDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));

  const externalLongFile = join(externalDir, "long-contract.txt");
  const unauthorizedExternalFile = join(externalDir, "secret-other.txt");
  const externalPdf = join(externalDir, "external-manual.pdf");
  const longText = `${"第一章 背景条款。".repeat(1100)}TAIL_MARKER_AT_END_8848`;
  await writeFile(externalLongFile, longText, "utf8");
  await writeFile(unauthorizedExternalFile, "DO_NOT_READ_UNAUTHORIZED", "utf8");
  await writeFile(
    externalPdf,
    buildTwoPageAsciiTextPdf(
      "External Page One summary content for verification of page range extraction.",
      "External Page Two exclusive token EXT_PDF_PAGE2_OK."
    )
  );

  const authorizedLocalPaths = new Set<string>();
  const intake = await inspectHostPathsForChat({
    rawPaths: [externalLongFile, externalPdf],
    projectRoot,
    authorizedLocalPaths,
  });
  assert.equal(intake.attachments.length, 2);

  // A file size alone cannot predict what the model will receive.
  const metaLabel = attachmentMetaText(intake.attachments[0]!);
  assert.ok(metaLabel.length > 0 && !metaLabel.includes("自动节选"), `unexpected badge: ${metaLabel}`);

  // Complete text and an explicit route to re-read the original.
  const refSnippet = await formatFileAttachmentPromptRef({
    attachment: intake.attachments[0]!,
    projectRoot,
    authorizedLocalPaths,
    assertInsideProject: (target, proj) => resolveProjectPath(proj, target),
  });
  assert.ok(refSnippet.includes("veloom_read_document"));
  assert.ok(refSnippet.includes("TAIL_MARKER_AT_END_8848"));

  // Direct API toolset can read second half via both read_project_file and veloom_read_document
  const toolset = await buildApiWorkspaceToolset({
    projectRoot,
    projectName: "TestProj",
    authorizedLocalPaths,
    draftsDir,
    authorize: async () => true,
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  try {
    const tailViaReadFile = await toolset.executeTool("read_project_file", {
      path: externalLongFile,
      offset: 5000,
    });
    assert.notEqual(tailViaReadFile.isError, true);
    assert.ok(tailViaReadFile.outputText.includes("TAIL_MARKER_AT_END_8848"));

    const page2ViaReadDoc = await toolset.executeTool("veloom_read_document", {
      path: externalPdf,
      startPage: 2,
      endPage: 2,
    });
    assert.notEqual(page2ViaReadDoc.isError, true);
    const parsedPdf = JSON.parse(page2ViaReadDoc.outputText) as { text: string; totalPages: number };
    assert.equal(parsedPdf.totalPages, 2);
    assert.ok(parsedPdf.text.includes("EXT_PDF_PAGE2_OK"));

    const deniedRes = await toolset.executeTool("veloom_read_document", {
      path: unauthorizedExternalFile,
    });
    assert.equal(deniedRes.isError, true);
  } finally {
    await toolset.dispose();
  }

  // Stdio workspace-mcp reads live authorized-chat-paths.json updated mid-session
  const authStateFile = join(runtimeDir, "authorized-chat-paths.json");
  const client = new Client({ name: "batch3-mcp-test", version: "1.0.0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", "packages/workspace-mcp/src/Server.ts"],
        env: {
          ...(process.env as Record<string, string>),
          VELOOM_PROJECT_ROOT: projectRoot,
          VELOOM_AUTHORIZED_PATHS_FILE: authStateFile,
        },
      })
    );
    const beforeAuth = await client.callTool({
      name: "veloom_read_document",
      arguments: { path: externalLongFile, offset: 5000 },
    });
    assert.equal(beforeAuth.isError, true);

    await writeStateJson(authStateFile, { paths: [...authorizedLocalPaths] });
    const afterAuth = await client.callTool({
      name: "veloom_read_document",
      arguments: { path: externalLongFile, offset: 5000 },
    });
    assert.notEqual(afterAuth.isError, true);
    const payload = JSON.parse((afterAuth.content as Array<{ text: string }>)[0]!.text) as { text: string };
    assert.ok(payload.text.includes("TAIL_MARKER_AT_END_8848"));
  } finally {
    await client.close();
  }
});

test("P1-10 & P2-4: Markdown spaces/HTML-img/WebP-to-DOCX export and MindMap local/prefetched image export", async () => {
  // Invalid/non-http schemes are rejected cleanly by fetchPublicImageDataUrl
  assert.equal(await fetchPublicImageDataUrl({ url: "not-a-valid-url" }), null);

  const prevWindow = (globalThis as { window?: unknown }).window;
  const savedExports: Array<{ defaultFileName: string; textContent?: string; dataBase64?: string }> = [];
  (globalThis as { window?: unknown }).window = {
    veloom: {
      files: {
        readImageDataUrl: async () => ({
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
          size: 68,
          mimeType: "image/png",
        }),
        fetchRemoteImageDataUrl: async () => ({
          dataUrl: TINY_WEBP_DATA_URL,
          size: 38,
          mimeType: "image/webp",
        }),
        saveExportFile: async (req: {
          defaultFileName: string;
          textContent?: string;
          dataBase64?: string;
        }) => {
          savedExports.push(req);
          return { ok: true, savedPath: `/tmp/${req.defaultFileName}` };
        },
      },
    },
  };

  try {
    const rawMd = [
      "# 图文导出测试",
      "![空格路径](./assets/my chart 1.png)",
      '![尖括号路径](<./assets/second image.png> "图题")',
      '<img src="./assets/html pic.png" alt="HTML内嵌图" width="320" height="180" />',
      `![内联WebP](${TINY_WEBP_DATA_URL})`,
    ].join("\n\n");

    const inlinedForDocx = await inlineLocalImagesForExport(rawMd, "/proj/docs/report.md", "/proj", {
      forDocx: true,
      rasterizeToPng: async () => `data:image/png;base64,${TINY_PNG_BASE64}`,
    });

    assert.equal((inlinedForDocx.match(/data:image\/png;base64,/g) ?? []).length, 4);
    const html = buildStandaloneDocumentHtml("图文导出测试", inlinedForDocx);
    assert.ok(!html.includes("&lt;img"), "HTML <img> should render as real image instead of escaped text");
    assert.ok(html.includes('width="320" height="180"'));
    assert.equal((html.match(/<img src="data:image\/png;base64,/g) ?? []).length, 4);

    const docxB64 = await buildDocumentDocxBase64("图文导出测试", inlinedForDocx);
    const docxZip = await JSZip.loadAsync(Buffer.from(docxB64, "base64"));
    const mediaFiles = Object.keys(docxZip.files).filter((k) => k.startsWith("word/media/"));
    assert.ok(
      mediaFiles.length >= 1,
      `expected embedded word/media/* in docx, got: ${Object.keys(docxZip.files).join(",")}`
    );

    const mm = createDefaultMindMap("图片脑图");
    mm.nodes[mm.rootId]!.image = "./assets/node cover.png";
    const mmRes = await exportMindMapToFile(mm, "html", {
      projectRoot: "/proj",
      filePath: "/proj/maps/demo.vmap",
    });
    assert.equal(mmRes.ok, true);
    const exportedHtml = savedExports.find((x) => x.defaultFileName.endsWith(".html"))?.textContent ?? "";
    assert.ok(
      exportedHtml.includes(`href="data:image/png;base64,${TINY_PNG_BASE64}"`),
      "MindMap SVG should inline resolved node image data URL"
    );
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test("P2-2: prepareMessagesForModelVision blocks current-turn images on text-only models and degrades historical images", () => {
  assert.throws(
    () =>
      prepareMessagesForModelVision("deepseek-chat", [
        {
          role: "user",
          content: "请识别这张发票",
          images: [{ mimeType: "image/png", dataBase64: TINY_PNG_BASE64 }],
        },
      ]),
    /纯文本模型，不支持图片视觉输入/
  );

  const degraded = prepareMessagesForModelVision("deepseek-reasoner", [
    {
      role: "user",
      content: "上一轮看过的架构图",
      images: [{ mimeType: "image/png", dataBase64: TINY_PNG_BASE64 }],
    },
    { role: "assistant", content: "那是一张微服务拓扑图。" },
    { role: "user", content: "现在帮我用纯文本梳理部署检查清单" },
  ]);
  assert.equal(degraded[0]?.images, undefined);
  assert.ok(degraded[0]?.content.includes("历史附图已省略"));
  assert.equal(degraded[2]?.content, "现在帮我用纯文本梳理部署检查清单");
});
