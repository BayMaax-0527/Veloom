import { lstat, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { degrees, PDFDocument, PDFHexString, PDFName } from "pdf-lib";
import type { PdfInspectResult, PdfWorkbenchEditInput, PdfWorkbenchEditResult } from "@veloom/shared";
import { computeBufferSha256, computeFileRevisionSha256 } from "./FileSnapshotStore.js";
import { parsePdfPageSelection } from "./PdfDocumentToolDefs.js";
import { applyPdfFreeTextItems, applyPdfRedactedPages, applyPdfStampItems } from "./PdfOverlayDrawHelpers.js";
import {
  appendStandardPdfAnnotation,
  applyPdfFormFields,
  applyPdfWatermarkHeaderFooter,
  extractPdfAnnotations,
  extractPdfFormFields,
  loadEditablePdfDocument,
  MAX_PDF_READ_BYTES,
  normalizedRectToPdfRect,
  readValidatedPdfBytes,
  validateDeletablePdfAnnotation,
  withPdfWriteLock,
  writePdfBytesAtomicallyWithTrash,
} from "./PdfLibHelpers.js";

export async function inspectPdfDocument(absPath: string): Promise<PdfInspectResult> {
  if (extname(absPath).toLowerCase() !== ".pdf") {
    return {
      ok: false,
      pageCount: 0,
      metadata: { title: null, author: null, subject: null },
      formFields: [],
      annotations: [],
      error: "Not a .pdf file.",
    };
  }
  try {
    const info = await stat(absPath);
    if (info.size > MAX_PDF_READ_BYTES) {
      return {
        ok: false,
        pageCount: 0,
        metadata: { title: null, author: null, subject: null },
        formFields: [],
        annotations: [],
        error: `PDF exceeds 120 MB limit (${Math.round(info.size / (1024 * 1024))} MB).`,
      };
    }
    const rawBuf = await readFile(absPath);
    const revision = computeBufferSha256(rawBuf);
    const libDoc = await PDFDocument.load(rawBuf, { ignoreEncryption: true });
    return {
      ok: true,
      pageCount: libDoc.getPageCount(),
      revision,
      metadata: {
        title: libDoc.getTitle() ?? null,
        author: libDoc.getAuthor() ?? null,
        subject: libDoc.getSubject() ?? null,
      },
      formFields: extractPdfFormFields(libDoc),
      annotations: extractPdfAnnotations(libDoc),
    };
  } catch (err) {
    return {
      ok: false,
      pageCount: 0,
      metadata: { title: null, author: null, subject: null },
      formFields: [],
      annotations: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function pickNonCollidingCopyPath(sourcePath: string, suffix: string): Promise<string> {
  const dir = dirname(sourcePath);
  const stem = basename(sourcePath, extname(sourcePath));
  let candidate = join(dir, `${stem}-${suffix}.pdf`);
  let seq = 2;
  while (
    await lstat(candidate)
      .then(() => true)
      .catch(() => false)
  ) {
    candidate = join(dir, `${stem}-${suffix}-${seq}.pdf`);
    seq += 1;
    if (seq > 200) break;
  }
  return candidate;
}

export interface EditPdfFromUiContext {
  safeSourcePath: string;
  safeProjectRoot: string;
  resolveOutputPath: (relPath: string) => Promise<string>;
  resolveMergeSourcePath: (rawPath: string) => Promise<string>;
  onBeforeWrite?: (targetPath: string) => Promise<void>;
  onSaved?: (savedPath: string) => void;
}

const MAX_PDF_MERGE_BYTES = 200 * 1024 * 1024;
const MAX_PDF_MERGE_PAGES = 1_000;

function getActionCopyDefaults(action: PdfWorkbenchEditInput["action"]): {
  suffix: string;
  forceCopy: boolean;
} {
  switch (action) {
    case "annotate":
      return { suffix: "annotated", forceCopy: false };
    case "update_annotation":
    case "delete_annotation":
      return { suffix: "edited", forceCopy: false };
    case "fill_form":
      return { suffix: "filled", forceCopy: false };
    case "reorder_rotate_delete":
      return { suffix: "reordered", forceCopy: false };
    case "extract_pages":
      return { suffix: "pages", forceCopy: true };
    case "merge":
      return { suffix: "merged", forceCopy: false };
    case "watermark_header_footer":
      return { suffix: "watermarked", forceCopy: false };
    case "add_text":
      return { suffix: "text", forceCopy: false };
    case "add_stamp":
      return { suffix: "signed", forceCopy: false };
    case "redact":
      return { suffix: "redacted", forceCopy: false };
    case "undo_last":
      return { suffix: "restored", forceCopy: false };
  }
}

export async function editPdfFromUi(
  input: PdfWorkbenchEditInput,
  ctx: EditPdfFromUiContext
): Promise<PdfWorkbenchEditResult> {
  if (extname(ctx.safeSourcePath).toLowerCase() !== ".pdf") {
    return { ok: false, error: "Source file must be a .pdf document." };
  }
  try {
    const info = await stat(ctx.safeSourcePath);
    if (!info.isFile()) {
      return { ok: false, error: "Source PDF is not a regular file." };
    }
    if (info.size > MAX_PDF_READ_BYTES) {
      return { ok: false, error: "PDF file exceeds the 120 MB edit limit." };
    }

    const { suffix, forceCopy } = getActionCopyDefaults(input.action);
    let explicitTargetPath: string | null = null;
    if (input.outputRelativePath?.trim()) {
      const out = await ctx.resolveOutputPath(input.outputRelativePath.trim());
      if (extname(out).toLowerCase() !== ".pdf") {
        throw new Error("Output path must end with .pdf.");
      }
      explicitTargetPath = out;
    }

    const useAutoCopy = !explicitTargetPath && (forceCopy || Boolean(input.saveAsCopy));
    const lockTargetPath = explicitTargetPath ?? ctx.safeSourcePath;

    return await withPdfWriteLock(
      lockTargetPath,
      async () => {
        const targetPath = useAutoCopy
          ? await pickNonCollidingCopyPath(ctx.safeSourcePath, suffix)
          : lockTargetPath;
        const writeOptions = {
          projectRoot: ctx.safeProjectRoot,
          lockHeld: !useAutoCopy,
        };
        const srcBytes = await readValidatedPdfBytes(ctx.safeSourcePath, basename(ctx.safeSourcePath));
        const currentRevision = computeBufferSha256(srcBytes);
        if (
          targetPath === ctx.safeSourcePath &&
          input.expectedRevision &&
          input.expectedRevision !== currentRevision
        ) {
          return {
            ok: false,
            conflict: true,
            revision: currentRevision,
            error: "PDF 文件已被外部修改，请先刷新后再保存（已保留您的当前操作）",
          };
        }
        await ctx.onBeforeWrite?.(targetPath);

        if (input.action === "annotate") {
          const ann = input.annotation;
          if (!ann) return { ok: false, error: "Missing annotation payload." };
          const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const pages = doc.getPages();
          if (ann.page < 1 || ann.page > pages.length) {
            return { ok: false, error: `Page ${ann.page} is out of range (1..${pages.length}).` };
          }
          const page = pages[ann.page - 1]!;
          const pdfRect = normalizedRectToPdfRect(page, ann.rect);
          const quadRects =
            ann.rects && ann.rects.length > 0
              ? ann.rects.map((r) => normalizedRectToPdfRect(page, r))
              : undefined;
          appendStandardPdfAnnotation(doc, page, {
            kind: ann.kind,
            color: ann.color,
            rect: pdfRect,
            quadRects,
            contents: (ann.note ?? "").trim(),
            author: (ann.author ?? "").trim() || "User",
          });
          const outBytes = await doc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: pages.length,
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "delete_annotation" || input.action === "update_annotation") {
          const update = input.action === "update_annotation" ? input.updateAnnotation : undefined;
          const target = input.action === "update_annotation" ? update : input.deleteAnnotation;
          if (!target) return { ok: false, error: "Missing annotation target." };
          if (update && (typeof update.note !== "string" || update.note.length > 20_000)) {
            return { ok: false, error: "Invalid annotation contents." };
          }
          const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const pages = doc.getPages();
          const page = pages[target.page - 1];
          if (!page) return { ok: false, error: `Page ${target.page} is out of range.` };
          const targetAnnot = validateDeletablePdfAnnotation(page, target.indexOnPage);
          if (!targetAnnot.ok) return { ok: false, error: targetAnnot.error };
          if (update) {
            targetAnnot.entry.set(PDFName.of("Contents"), PDFHexString.fromText(update.note));
          } else {
            targetAnnot.annots.remove(target.indexOnPage);
          }
          const outBytes = await doc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, {
            ...writeOptions,
            recheck: async () => {
              if ((await computeFileRevisionSha256(ctx.safeSourcePath)) !== currentRevision) {
                throw new Error("PDF 文件已被外部修改，请先刷新后再保存（已保留您的当前操作）");
              }
            },
          });
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: pages.length,
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "fill_form") {
          const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          await applyPdfFormFields(doc, input.fields ?? {}, Boolean(input.flatten));
          const outBytes = await doc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: doc.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "reorder_rotate_delete") {
          const loaded = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const total = loaded.getPageCount();
          const deleteSet = new Set(parsePdfPageSelection(input.deletePages, total));
          const baseOrder =
            Array.isArray(input.order) && input.order.length > 0
              ? parsePdfPageSelection(input.order, total)
              : Array.from({ length: total }, (_, i) => i + 1);
          const finalOrder = baseOrder.filter((p) => !deleteSet.has(p));
          if (finalOrder.length === 0) {
            return { ok: false, error: "Cannot delete all pages from PDF." };
          }
          const rotations = input.rotations ?? {};
          const nextDoc = await PDFDocument.create();
          const copied = await nextDoc.copyPages(
            loaded,
            finalOrder.map((p) => p - 1)
          );
          copied.forEach((page, i) => {
            const origPageNum = finalOrder[i]!;
            const degVal = Number(rotations[String(origPageNum)] ?? 0);
            if (Number.isFinite(degVal) && degVal % 90 === 0 && degVal !== 0) {
              const nextAngle = (((page.getRotation().angle + degVal) % 360) + 360) % 360;
              page.setRotation(degrees(nextAngle));
            }
            nextDoc.addPage(page);
          });
          const outBytes = await nextDoc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: finalOrder.length,
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "extract_pages") {
          const loaded = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const selected = parsePdfPageSelection(input.pages, loaded.getPageCount());
          if (selected.length === 0) {
            return { ok: false, error: "Select at least one valid page to extract." };
          }
          const nextDoc = await PDFDocument.create();
          const copied = await nextDoc.copyPages(
            loaded,
            selected.map((p) => p - 1)
          );
          for (const page of copied) nextDoc.addPage(page);
          const outBytes = await nextDoc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: nextDoc.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "merge") {
          const extraRaw = input.mergePaths ?? [];
          if (extraRaw.length === 0) {
            return { ok: false, error: "Provide at least one PDF file to merge." };
          }
          const merged = await PDFDocument.create();
          const baseDoc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          let totalMergeBytes = srcBytes.byteLength;
          let totalMergePages = baseDoc.getPageCount();
          if (totalMergePages > MAX_PDF_MERGE_PAGES || totalMergeBytes > MAX_PDF_MERGE_BYTES) {
            return { ok: false, error: "合并 PDF 超出安全上限（200 MB / 1,000 页）" };
          }
          const basePages = await merged.copyPages(baseDoc, baseDoc.getPageIndices());
          for (const page of basePages) merged.addPage(page);

          for (const rawOther of extraRaw) {
            const safeOther = await ctx.resolveMergeSourcePath(rawOther);
            const otherBytes = await readValidatedPdfBytes(safeOther, basename(safeOther));
            totalMergeBytes += otherBytes.byteLength;
            if (totalMergeBytes > MAX_PDF_MERGE_BYTES) {
              return { ok: false, error: "合并 PDF 总大小超出 200 MB 安全上限" };
            }
            const otherDoc = await loadEditablePdfDocument(otherBytes, basename(safeOther));
            totalMergePages += otherDoc.getPageCount();
            if (totalMergePages > MAX_PDF_MERGE_PAGES) {
              return { ok: false, error: "合并 PDF 总页数超出 1,000 页安全上限" };
            }
            const copied = await merged.copyPages(otherDoc, otherDoc.getPageIndices());
            for (const page of copied) merged.addPage(page);
          }
          const outBytes = await merged.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: merged.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "add_text") {
          const items = input.textItems ?? [];
          if (items.length === 0) return { ok: false, error: "请至少添加一处文本内容" };
          const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const count = await applyPdfFreeTextItems(doc, items);
          if (count === 0) return { ok: false, error: "未写入任何有效文本" };
          const outBytes = await doc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: doc.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "add_stamp") {
          const items = input.stampItems ?? [];
          if (items.length === 0) return { ok: false, error: "请至少放置一处签名或印章" };
          const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const count = await applyPdfStampItems(doc, items);
          if (count === 0) return { ok: false, error: "未写入任何有效签名或印章" };
          const outBytes = await doc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: doc.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "redact") {
          const redactedPages = input.redactedPages ?? [];
          const loaded = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
          const nextDoc = await applyPdfRedactedPages(loaded, redactedPages);
          const outBytes = await nextDoc.save();
          await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
          ctx.onSaved?.(targetPath);
          return {
            ok: true,
            savedPath: targetPath,
            relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
            pageCount: nextDoc.getPageCount(),
            revision: computeBufferSha256(outBytes),
          };
        }

        if (input.action === "undo_last") {
          return { ok: false, error: "Undo must be invoked through PdfWorkbenchIpc." };
        }

        // action === "watermark_header_footer"
        const doc = await loadEditablePdfDocument(srcBytes, basename(ctx.safeSourcePath));
        const { pageCount } = await applyPdfWatermarkHeaderFooter(doc, {
          watermark: input.watermark,
          header: input.header,
          footer: input.footer,
          pageNumbers: input.pageNumbers,
          opacity: input.opacity,
        });
        const outBytes = await doc.save();
        await writePdfBytesAtomicallyWithTrash(targetPath, outBytes, writeOptions);
        ctx.onSaved?.(targetPath);
        return {
          ok: true,
          savedPath: targetPath,
          relativePath: relative(ctx.safeProjectRoot, targetPath).replaceAll("\\", "/"),
          pageCount,
          revision: computeBufferSha256(outBytes),
        };
      },
      { projectRoot: ctx.safeProjectRoot }
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
