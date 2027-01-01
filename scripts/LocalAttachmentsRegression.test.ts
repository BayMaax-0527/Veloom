import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import {
  formatFileAttachmentPromptRef,
  inspectHostPathsForChat,
  MAX_CHAT_IMAGE_BYTES,
} from "../apps/desktop/src/ChatAttachments.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

async function mockAssertInsideProject(targetPath: string, projectRoot: string): Promise<string> {
  const realRoot = realpathSync(projectRoot);
  const realTarget = realpathSync(targetPath);
  const rel = relative(realRoot, realTarget);
  if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
    return realTarget;
  }
  throw new Error("outside project");
}

test("inspectHostPathsForChat handles external files, folders, workspace files, and images", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-att-test-")));
  const projectDir = join(root, "workspace");
  const externalDir = join(root, "outside-desktop");
  const nestedFolder = join(externalDir, "client-brief");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(nestedFolder, { recursive: true });

  const wsDoc = join(projectDir, "spec.md");
  const extPdf = join(externalDir, "budget.pdf");
  const extTxt = join(externalDir, "notes.txt");
  const extPng = join(externalDir, "diagram.png");
  const nestedFile = join(nestedFolder, "readme.md");

  writeFileSync(wsDoc, "# Workspace Spec\nHello workspace", "utf8");
  writeFileSync(extPdf, Buffer.from("%PDF-1.4\n%fake-pdf\n"));
  writeFileSync(extTxt, "External note secret-free content", "utf8");
  writeFileSync(extPng, TINY_PNG);
  writeFileSync(nestedFile, "Inside folder", "utf8");

  try {
    const authorized = new Set<string>();
    const res = await inspectHostPathsForChat({
      rawPaths: [wsDoc, extPdf, extTxt, extPng, nestedFolder, extPdf, join(externalDir, "missing.docx")],
      projectRoot: projectDir,
      authorizedLocalPaths: authorized,
    });

    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /无法读取本地路径/);
    // Deduplicates duplicate extPdf -> 5 unique attachments
    assert.equal(res.attachments.length, 5);

    const byName = new Map(res.attachments.map((a) => [a.name, a]));
    const specAtt = byName.get("spec.md")!;
    assert.equal(specAtt.kind, "file");
    assert.equal(specAtt.isExternal, false);
    assert.equal(specAtt.relativePath, "spec.md");
    assert.equal(specAtt.isDirectory, false);
    assert.ok((specAtt.size ?? 0) > 0);

    const pdfAtt = byName.get("budget.pdf")!;
    assert.equal(pdfAtt.kind, "file");
    assert.equal(pdfAtt.isExternal, true);
    assert.equal(pdfAtt.path, (realpathSync.native ?? realpathSync)(extPdf));

    const pngAtt = byName.get("diagram.png")!;
    assert.equal(pngAtt.kind, "image");
    assert.equal(pngAtt.mimeType, "image/png");
    assert.equal(pngAtt.isExternal, true);
    assert.equal(pngAtt.dataBase64, TINY_PNG.toString("base64"));

    const folderAtt = byName.get("client-brief")!;
    assert.equal(folderAtt.kind, "file");
    assert.equal(folderAtt.isDirectory, true);
    assert.equal(folderAtt.isExternal, true);

    // Authorized external text file includes snippet; authorized external folder includes listing
    const extTxtAtt = byName.get("notes.txt")!;
    const txtRef = await formatFileAttachmentPromptRef({
      attachment: extTxtAtt,
      projectRoot: projectDir,
      authorizedLocalPaths: authorized,
      assertInsideProject: mockAssertInsideProject,
    });
    assert.match(txtRef, /\[引用本地文件:/);
    assert.match(txtRef, /External note secret-free content/);

    const folderRef = await formatFileAttachmentPromptRef({
      attachment: folderAtt,
      projectRoot: projectDir,
      authorizedLocalPaths: authorized,
      assertInsideProject: mockAssertInsideProject,
    });
    assert.match(folderRef, /\[引用本地目录:/);
    assert.match(folderRef, /readme\.md/);

    // Security boundary: unauthorized external file NEVER leaks file contents
    const unauthPath = join(externalDir, "private.txt");
    writeFileSync(unauthPath, "TOP_SECRET_SHOULD_NOT_BE_READ", "utf8");
    const unauthRef = await formatFileAttachmentPromptRef({
      attachment: {
        id: "forged",
        kind: "file",
        name: "private.txt",
        path: unauthPath,
        isExternal: true,
      },
      projectRoot: projectDir,
      authorizedLocalPaths: authorized,
      assertInsideProject: mockAssertInsideProject,
    });
    assert.doesNotMatch(unauthRef, /TOP_SECRET_SHOULD_NOT_BE_READ/);
    assert.match(unauthRef, /\[引用本地文件:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectHostPathsForChat falls back oversized images (>15MB) to file references with warning", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-att-big-")));
  const bigImg = join(root, "huge.png");
  writeFileSync(bigImg, Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1024, 0x41));
  try {
    const authorized = new Set<string>();
    const res = await inspectHostPathsForChat({
      rawPaths: [bigImg],
      projectRoot: null,
      authorizedLocalPaths: authorized,
    });
    assert.equal(res.attachments.length, 1);
    assert.equal(res.attachments[0].kind, "file");
    assert.equal(res.attachments[0].dataBase64, undefined);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /超过 15 MB/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
