import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { OFFICE_FOUNDATIONS_IPC_SCHEMAS } from "../apps/desktop/src/IpcOfficeFoundationsSchemas.js";
import {
  mergeWorkspaceFilesToPdf,
  packWorkspaceCleanZip,
} from "../apps/desktop/src/WorkspaceBatchPackOps.js";

// Real valid 2x1 PNG (landscape aspect ratio -> landscape A4)
const LANDSCAPE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

// Real valid 1x1 JPEG (portrait/square aspect ratio -> portrait A4)
const REAL_JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64"
);

async function makeTempWorkspace(prefix: string): Promise<string> {
  const base = await realpath(tmpdir()).catch(() => tmpdir());
  return mkdtemp(join(base, prefix));
}

async function createSamplePdf(filePath: string, labels: string[]): Promise<void> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const label of labels) {
    const page = pdf.addPage([400, 600]);
    page.drawText(label, { x: 40, y: 520, size: 14, font });
  }
  await writeFile(filePath, await pdf.save());
}

test("Wave 6 Zod schemas strictly validate mergeFilesToPdf and packCleanZip payloads", () => {
  const mergeSchema = OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:mergeFilesToPdf"];
  const zipSchema = OFFICE_FOUNDATIONS_IPC_SCHEMAS["veloom:files:packCleanZip"];
  assert.ok(mergeSchema, "Missing Zod schema for veloom:files:mergeFilesToPdf");
  assert.ok(zipSchema, "Missing Zod schema for veloom:files:packCleanZip");

  assert.equal(
    mergeSchema.safeParse([{ projectRoot: "/ws", filePaths: ["/ws/a.pdf", "/ws/b.png"] }]).success,
    true
  );
  assert.equal(
    mergeSchema.safeParse([{ projectRoot: "/ws", filePaths: ["/ws/only-one.pdf"] }]).success,
    false
  );
  assert.equal(
    mergeSchema.safeParse([
      {
        projectRoot: "/ws",
        filePaths: Array.from({ length: 65 }, (_, i) => `/ws/${i}.pdf`),
      },
    ]).success,
    false
  );
  assert.equal(
    mergeSchema.safeParse([{ projectRoot: "/ws", filePaths: ["/ws/a.pdf", "/ws/b.pdf"], extra: 1 }]).success,
    false
  );

  assert.equal(zipSchema.safeParse([{ projectRoot: "/ws", paths: ["/ws/folder"] }]).success, true);
  assert.equal(zipSchema.safeParse([{ projectRoot: "/ws", paths: [] }]).success, false);
  assert.equal(
    zipSchema.safeParse([
      {
        projectRoot: "/ws",
        paths: Array.from({ length: 201 }, (_, i) => `/ws/${i}.txt`),
      },
    ]).success,
    false
  );
  assert.equal(zipSchema.safeParse([{ projectRoot: "/ws", paths: ["/ws/a"], badKey: true }]).success, false);
});

test("mergeWorkspaceFilesToPdf merges PDFs + PNG + JPEG + HEIC in exact order on A4 pages, tracks export origin, and avoids overwriting", async () => {
  const root = await makeTempWorkspace("veloom-wave6-pdf-");
  const outside = await makeTempWorkspace("veloom-wave6-outside-");
  try {
    const pdf1 = join(root, "invoice-1.pdf");
    const pdf2 = join(root, "invoice-2.pdf");
    const pngPath = join(root, "receipt-landscape.png");
    const jpgPath = join(root, "receipt-square.jpg");
    const heicPath = join(root, "phone-shot.heic");
    const txtPath = join(root, "notes.txt");
    const outsidePdf = join(outside, "external.pdf");
    const symlinkPdf = join(root, "link.pdf");

    await createSamplePdf(pdf1, ["Invoice 1 Page A", "Invoice 1 Page B"]);
    await createSamplePdf(pdf2, ["Invoice 2 Page A"]);
    await createSamplePdf(outsidePdf, ["Outside"]);
    await writeFile(pngPath, LANDSCAPE_PNG);
    await writeFile(jpgPath, REAL_JPEG_1X1);
    await writeFile(
      heicPath,
      Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from("ftypheic", "ascii"),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from("mif1heic", "ascii"),
      ])
    );
    await writeFile(txtPath, "not a pdf", "utf8");
    let pdfSymlinkCreated = false;
    try {
      await symlink(outsidePdf, symlinkPdf);
      pdfSymlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
    }

    const originIndex = new Set<string>();
    const res1 = await mergeWorkspaceFilesToPdf(
      {
        projectRoot: root,
        filePaths: [pdf1, pngPath, pdf2, jpgPath, heicPath],
        outputFileName: "报销合件.pdf",
      },
      {
        originHooks: { originIndex },
        heicOptions: {
          platform: "darwin",
          execFileImpl: async (_cmd, args) => {
            const outIdx = args.indexOf("--out");
            await writeFile(args[outIdx + 1]!, REAL_JPEG_1X1);
            return { stdout: "", stderr: "" };
          },
        },
      }
    );

    assert.equal(res1.ok, true, res1.error);
    assert.equal(res1.relativePath, "报销合件.pdf");
    assert.equal(res1.sourceCount, 5);
    assert.equal(res1.pageCount, 6); // 2 + 1 + 1 + 1 + 1
    assert.equal(originIndex.size, 1, "Export origin must be registered");

    const mergedDoc = await PDFDocument.load(await readFile(res1.savedPath!));
    assert.equal(mergedDoc.getPageCount(), 6);
    // Page 0,1 from pdf1 (400x600)
    assert.equal(Math.round(mergedDoc.getPage(0).getWidth()), 400);
    // Page 2 from landscape PNG (landscape A4: ~842x595)
    assert.ok(mergedDoc.getPage(2).getWidth() > mergedDoc.getPage(2).getHeight());
    assert.ok(Math.abs(mergedDoc.getPage(2).getWidth() - 841.89) < 0.5);
    assert.ok(Math.abs(mergedDoc.getPage(2).getHeight() - 595.28) < 0.5);
    // Page 3 from pdf2 (400x600)
    assert.equal(Math.round(mergedDoc.getPage(3).getWidth()), 400);
    // Page 4 from square JPEG (portrait A4: ~595x842)
    assert.ok(Math.abs(mergedDoc.getPage(4).getWidth() - 595.28) < 0.5);
    assert.ok(Math.abs(mergedDoc.getPage(4).getHeight() - 841.89) < 0.5);
    // Page 5 from HEIC (portrait A4)
    assert.ok(Math.abs(mergedDoc.getPage(5).getWidth() - 595.28) < 0.5);

    // Use the bundled decoder, including on machines with no macOS image tools.
    const { createCanvas } = await import("@napi-rs/canvas");
    const canvas = createCanvas(96, 32);
    canvas.getContext("2d").fillRect(0, 0, 80, 20);
    const webp = join(root, "photo.webp");
    await writeFile(webp, await canvas.encode("webp"));
    const mergedWebp = await mergeWorkspaceFilesToPdf({ projectRoot: root, filePaths: [webp, pdf1] });
    assert.equal(mergedWebp.ok, true, mergedWebp.error);
    const webpDoc = await PDFDocument.load(await readFile(mergedWebp.savedPath!));
    assert.equal(webpDoc.getPageCount(), 1 + (await PDFDocument.load(await readFile(pdf1))).getPageCount());
    assert.ok(Math.abs(webpDoc.getPage(0).getWidth() - 841.89) < 0.5);
    assert.ok(
      webpDoc
        .getPage(0)
        .node.Resources()
        ?.has((await import("pdf-lib")).PDFName.of("XObject"))
    );

    // Non-overwriting second merge creates "报销合件 (2).pdf"
    const res2 = await mergeWorkspaceFilesToPdf({
      projectRoot: root,
      filePaths: [pdf1, pdf2],
      outputFileName: "报销合件",
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.relativePath, "报销合件 (2).pdf");
    assert.equal(res2.pageCount, 3);

    // Security & validation rejections
    if (pdfSymlinkCreated) {
      const rejSymlink = await mergeWorkspaceFilesToPdf({
        projectRoot: root,
        filePaths: [pdf1, symlinkPdf],
      });
      assert.equal(rejSymlink.ok, false);
      assert.match(rejSymlink.error ?? "", /符号链接/);
    }

    const rejOutside = await mergeWorkspaceFilesToPdf({
      projectRoot: root,
      filePaths: [pdf1, outsidePdf],
    });
    assert.equal(rejOutside.ok, false);
    assert.match(rejOutside.error ?? "", /工作区范围/);

    const rejUnsupported = await mergeWorkspaceFilesToPdf({
      projectRoot: root,
      filePaths: [pdf1, txtPath],
    });
    assert.equal(rejUnsupported.ok, false);
    assert.match(rejUnsupported.error ?? "", /格式不支持/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(outside).catch(() => {});
  }
});

test("packWorkspaceCleanZip streams clean zip omitting OS/VCS junk and symlinks, tracks export origin, and avoids overwriting or self-inclusion", async () => {
  const root = await makeTempWorkspace("veloom-wave6-zip-");
  const outside = await makeTempWorkspace("veloom-wave6-ext-");
  try {
    const folder = join(root, "deliverable");
    await mkdir(join(folder, "sub"), { recursive: true });
    await mkdir(join(folder, ".git"), { recursive: true });
    await mkdir(join(folder, ".assets"), { recursive: true });
    await mkdir(join(folder, "__MACOSX"), { recursive: true });

    await writeFile(join(folder, "report.md"), "# 交付报告\n核心结论", "utf8");
    await writeFile(join(folder, "sub", "quote.csv"), "项目,金额\nA,100\n", "utf8");
    // Junk files & directories that must be omitted
    await writeFile(join(folder, ".DS_Store"), "junk", "utf8");
    await writeFile(join(folder, "Thumbs.db"), "junk", "utf8");
    await writeFile(join(folder, "desktop.ini"), "junk", "utf8");
    await writeFile(join(folder, "._report.md"), "appledouble", "utf8");
    await writeFile(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(folder, ".assets", "audio.wav"), "fakewav", "utf8");
    await writeFile(join(folder, "__MACOSX", "ghost"), "ghost", "utf8");
    // Nested sensitive file must not leak
    await writeFile(join(folder, ".env"), "SECRET=123\n", "utf8");

    // Out-of-root symlink inside folder
    const outsideSecret = join(outside, "secret.txt");
    await writeFile(outsideSecret, "OUTSIDE_SECRET", "utf8");
    let zipSymlinkCreated = false;
    try {
      await symlink(outsideSecret, join(folder, "escape-link.txt"));
      zipSymlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
    }

    const originIndex = new Set<string>();
    const pack1 = await packWorkspaceCleanZip(
      {
        projectRoot: root,
        paths: [folder],
      },
      { originHooks: { originIndex } }
    );

    assert.equal(pack1.ok, true, pack1.error);
    assert.equal(pack1.skippedProtectedCount, 1);
    assert.equal(pack1.relativePath, "deliverable.zip");
    assert.equal(pack1.entryCount, 3);
    assert.ok((pack1.skippedJunkCount ?? 0) >= 6, `Expected >=6 junk skipped, got ${pack1.skippedJunkCount}`);
    if (zipSymlinkCreated) {
      assert.equal(pack1.skippedSymlinks?.length, 1);
    }
    assert.ok((pack1.totalBytes ?? 0) > 0);
    assert.equal(originIndex.size, 1);

    const zipLoaded = await JSZip.loadAsync(await readFile(pack1.savedPath!));
    const names = Object.keys(zipLoaded.files).sort();
    assert.deepEqual(names, [
      "deliverable/.assets/audio.wav",
      "deliverable/report.md",
      "deliverable/sub/quote.csv",
    ]);
    assert.equal(await zipLoaded.file("deliverable/report.md")?.async("string"), "# 交付报告\n核心结论");

    // Non-overwriting second pack creates "deliverable (2).zip"
    const pack2 = await packWorkspaceCleanZip({
      projectRoot: root,
      paths: [folder],
    });
    assert.equal(pack2.ok, true);
    assert.equal(pack2.relativePath, "deliverable (2).zip");

    // Explicitly selecting a protected sensitive file is blocked
    const explicitEnv = join(root, ".env");
    await writeFile(explicitEnv, "TOKEN=abc", "utf8");
    const blockedEnv = await packWorkspaceCleanZip({
      projectRoot: root,
      paths: [explicitEnv],
    });
    assert.equal(blockedEnv.ok, false);
    assert.match(blockedEnv.error ?? "", /安全拦截|受保护敏感/);
  } finally {
    await moveToSystemTrash(root).catch(() => {});
    await moveToSystemTrash(outside).catch(() => {});
  }
});
