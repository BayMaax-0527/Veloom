import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import fontkit from "@pdf-lib/fontkit";
import {
  degrees,
  PDFArray,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFTextField,
  rgb,
  StandardFonts,
  type PDFFont,
} from "pdf-lib";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import {
  buildDefaultEditedPdfPath,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  parsePdfPageSelection,
  type PdfEditAction,
} from "./PdfDocumentToolDefs.js";
import {
  assessPdfTextLayer,
  extractScannedPdfFallback,
  type PdfTextPageSample,
} from "./ScannedPdfFallback.js";

export {
  isPdfDocumentTool,
  PDF_DOCUMENT_TOOL_DEFINITIONS,
  PDF_DOCUMENT_TOOL_NAMES,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  parsePdfPageSelection,
} from "./PdfDocumentToolDefs.js";

export interface PdfDocumentToolContext {
  projectRoot: string;
  authorizedLocalPaths?: ReadonlySet<string>;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite: (path: string) => void;
}

const MAX_READ_PAGES_PER_CALL = 30;
const MAX_PDF_READ_BYTES = 120 * 1024 * 1024;
const CJK_FONT_CANDIDATES = [
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/Library/Fonts/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/STSong.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
  "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
  "/usr/share/fonts/truetype/wqy/wqy-microhei.ttf",
  "/usr/share/fonts/truetype/arphic/uming.ttf",
  "C:\\Windows\\Fonts\\simhei.ttf",
  "C:\\Windows\\Fonts\\simkai.ttf",
  "C:\\Windows\\Fonts\\simfang.ttf",
  "C:\\Windows\\Fonts\\msyh.ttf",
];

let cachedCjkFontPath: string | null | undefined;

async function findSystemCjkFontPath(): Promise<string | null> {
  if (cachedCjkFontPath !== undefined) return cachedCjkFontPath;
  for (const candidate of CJK_FONT_CANDIDATES) {
    if (candidate.toLowerCase().endsWith(".ttc")) continue;
    try {
      await access(candidate);
      cachedCjkFontPath = candidate;
      return candidate;
    } catch {
      // try next
    }
  }
  cachedCjkFontPath = null;
  return null;
}

async function embedFontForText(
  doc: PDFDocument,
  text: string
): Promise<{ font: PDFFont; isStandardFont: boolean; unicodeFallbackUsed: boolean }> {
  const needsUnicode = /[^\x20-\x7e\r\n\t]/.test(text);
  if (needsUnicode) {
    const fontPath = await findSystemCjkFontPath();
    if (fontPath) {
      try {
        doc.registerFontkit(fontkit);
        const fontBytes = await readFile(fontPath);
        const font = await doc.embedFont(fontBytes, { subset: true });
        return { font, isStandardFont: false, unicodeFallbackUsed: false };
      } catch {
        // fallback below
      }
    }
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  return { font, isStandardFont: true, unicodeFallbackUsed: needsUnicode };
}

function parseCheckboxValue(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const clean = val.trim().toLowerCase();
    return clean !== "" && clean !== "false" && clean !== "0" && clean !== "no" && clean !== "off";
  }
  return Boolean(val);
}

function sanitizeAsciiFallback(text: string, isStandardFont: boolean): string {
  if (!isStandardFont) return text;
  // Standard Helvetica only encodes WinAnsi characters; replace unsupported chars safely instead of throwing.
  return text.replace(/[^\x20-\x7e]/g, " ").trim() || "VELOOM";
}

type PdfJsDocHandle = {
  numPages: number;
  getOutline: () => Promise<Array<{ title?: string }> | null>;
  getPage: (n: number) => Promise<{
    getViewport: (opts: { scale: number }) => { width: number; height: number };
    getTextContent: () => Promise<{
      items: Array<{ str?: string; transform?: number[]; width?: number; height?: number }>;
    }>;
  }>;
  cleanup?: () => Promise<void>;
  destroy?: () => Promise<void>;
};

async function loadPdfJs() {
  const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as {
    getDocument: (src: { data: Uint8Array; useSystemFonts?: boolean; disableFontFace?: boolean }) => {
      promise: Promise<PdfJsDocHandle>;
      destroy?: () => Promise<void>;
    };
  };
  return pdfjs;
}

async function locateQuoteRectOnLoadedDoc(
  doc: PdfJsDocHandle,
  pageNumber: number,
  quote: string
): Promise<[number, number, number, number] | null> {
  const target = quote.replace(/\s+/g, "").toLowerCase();
  if (!target || pageNumber < 1 || pageNumber > doc.numPages) return null;
  const page = await doc.getPage(pageNumber);
  const tc = await page.getTextContent();
  let compact = "";
  const spans: Array<{ start: number; end: number; x1: number; y1: number; x2: number; y2: number }> = [];
  for (const item of tc.items) {
    if (!item.str || !item.transform) continue;
    const stripped = item.str.replace(/\s+/g, "").toLowerCase();
    if (!stripped) continue;
    const start = compact.length;
    compact += stripped;
    const end = compact.length;
    const x = item.transform[4] ?? 0;
    const y = item.transform[5] ?? 0;
    const h = Math.max(8, Math.abs(item.transform[3] ?? item.height ?? 11));
    const w = Math.max(6, item.width ?? stripped.length * h * 0.55);
    spans.push({ start, end, x1: x, y1: y - h * 0.2, x2: x + w, y2: y + h * 0.95 });
  }
  const idx = compact.indexOf(target);
  if (idx === -1) return null;
  const matchEnd = idx + target.length;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of spans) {
    if (s.end <= idx || s.start >= matchEnd) continue;
    minX = Math.min(minX, s.x1);
    minY = Math.min(minY, s.y1);
    maxX = Math.max(maxX, s.x2);
    maxY = Math.max(maxY, s.y2);
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, maxX, maxY];
}

async function readPdfTool(
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  const rawPath = typeof args.path === "string" ? args.path : "";
  let resolved: { path: string; relativePath: string; insideProject: boolean };
  try {
    resolved = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath,
      mode: "read",
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    });
  } catch (err) {
    return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
  }
  if (extname(resolved.path).toLowerCase() !== ".pdf") {
    return { isError: true, outputText: `Expected a .pdf file, received "${resolved.relativePath}".` };
  }

  const fileInfo = await stat(resolved.path);
  if (fileInfo.size > MAX_PDF_READ_BYTES) {
    return {
      isError: true,
      outputText: `PDF file exceeds the 120 MB read limit (${Math.round(fileInfo.size / (1024 * 1024))} MB).`,
    };
  }
  const rawBuf = await readFile(resolved.path);
  const libDoc = await PDFDocument.load(rawBuf, { ignoreEncryption: true });
  const totalPages = libDoc.getPageCount();
  if (totalPages === 0) {
    return {
      outputText: JSON.stringify(
        {
          path: resolved.relativePath,
          pageCount: 0,
          range: { startPage: 0, endPage: 0 },
          metadata: {
            title: libDoc.getTitle() ?? null,
            author: libDoc.getAuthor() ?? null,
            subject: libDoc.getSubject() ?? null,
          },
          outline: [],
          formFields: [],
          likelyScanned: false,
          pages: [],
        },
        null,
        2
      ),
    };
  }
  const startPage = Math.max(1, Math.min(totalPages, Math.floor(Number(args.startPage) || 1)));
  const reqEnd = Number(args.endPage);
  const endPage = Math.max(
    startPage,
    Math.min(
      totalPages,
      Number.isFinite(reqEnd) && reqEnd >= startPage
        ? Math.min(startPage + MAX_READ_PAGES_PER_CALL - 1, Math.floor(reqEnd))
        : Math.min(totalPages, startPage + 19)
    )
  );

  // AcroForm fields
  const fields: Array<{ name: string; type: string; value: unknown; options?: string[] }> = [];
  if (args.includeFields !== false) {
    try {
      const form = libDoc.getForm();
      for (const f of form.getFields()) {
        const name = f.getName();
        if (f instanceof PDFTextField) {
          fields.push({ name, type: "text", value: f.getText() ?? "" });
        } else if (f instanceof PDFCheckBox) {
          fields.push({ name, type: "checkbox", value: f.isChecked() });
        } else if (f instanceof PDFDropdown) {
          fields.push({ name, type: "dropdown", value: f.getSelected(), options: f.getOptions() });
        } else if (f instanceof PDFOptionList) {
          fields.push({ name, type: "optionList", value: f.getSelected(), options: f.getOptions() });
        } else if (f instanceof PDFRadioGroup) {
          fields.push({ name, type: "radio", value: f.getSelected() ?? null, options: f.getOptions() });
        } else {
          fields.push({ name, type: "other", value: null });
        }
      }
    } catch {
      // PDF has no AcroForm
    }
  }

  // Extract page text & outline via pdfjs-dist
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(rawBuf),
    disableFontFace: true,
    useSystemFonts: true,
  });
  let jsDoc: PdfJsDocHandle | null = null;
  let outlineTitles: string[] = [];
  const pages: Array<{ page: number; text: string }> = [];
  const samples: PdfTextPageSample[] = [];
  try {
    jsDoc = await loadingTask.promise;
    if (args.includeOutline !== false) {
      const rawOutline = await jsDoc.getOutline().catch(() => null);
      if (Array.isArray(rawOutline)) {
        outlineTitles = rawOutline
          .map((item) => (typeof item?.title === "string" ? item.title.trim() : ""))
          .filter(Boolean)
          .slice(0, 60);
      }
    }
    for (let p = startPage; p <= endPage; p += 1) {
      const page = await jsDoc.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items
        .map((it) => (typeof it.str === "string" ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      pages.push({ page: p, text });
      samples.push({ number: p, text, totalPages });
    }
  } finally {
    await jsDoc?.cleanup?.().catch(() => {});
    await (loadingTask.destroy?.() ?? jsDoc?.destroy?.() ?? Promise.resolve()).catch(() => {});
  }

  const assessment = assessPdfTextLayer(samples);
  let scannedFallback: { method: string; ocrText: string | null; note?: string } | undefined;
  if (assessment.isLikelyScanned) {
    try {
      const fb = await extractScannedPdfFallback(resolved.path, {
        maxPages: Math.min(6, endPage - startPage + 1),
      });
      if (fb.method !== "none") {
        scannedFallback = {
          method: fb.method,
          ocrText: fb.ocrText,
          ...(startPage > 1 ? { note: "OCR fallback currently inspects leading pages from page 1." } : {}),
        };
      }
    } catch {
      // ignore fallback error
    }
  }

  return {
    outputText: JSON.stringify(
      {
        path: resolved.relativePath,
        pageCount: totalPages,
        range: { startPage, endPage },
        metadata: {
          title: libDoc.getTitle() ?? null,
          author: libDoc.getAuthor() ?? null,
          subject: libDoc.getSubject() ?? null,
        },
        outline: outlineTitles,
        formFields: fields,
        likelyScanned: assessment.isLikelyScanned,
        scannedFallback,
        pages,
      },
      null,
      2
    ),
  };
}

async function writePdfSafely(
  targetPath: string,
  bytes: Uint8Array,
  ctx: PdfDocumentToolContext,
  summary: string
): Promise<ApiToolExecResult | null> {
  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "PDF operation aborted." };
  }
  if (extname(targetPath).toLowerCase() !== ".pdf") {
    return { isError: true, outputText: `Output path must end with .pdf: ${targetPath}` };
  }
  let exists = false;
  try {
    await lstat(targetPath);
    exists = true;
  } catch {
    exists = false;
  }
  const approved = await ctx.permit({
    title: exists ? `覆盖 PDF 文件：${targetPath}` : `生成 PDF 文件：${targetPath}`,
    kind: "edit",
    summary: exists ? `${summary}（覆盖前旧文件将移入系统废纸篓）` : summary,
    permKey: `pdf:write:${targetPath}`,
    file: { path: targetPath, create: !exists },
  });
  if (!approved) return ctx.denied();
  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "PDF operation aborted." };
  }

  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = join(dirname(targetPath), `.veloom-pdf-${randomUUID()}.tmp.pdf`);
  try {
    await writeFile(tempPath, bytes);
    // Re-check right before rename so a concurrent file creation is trashed instead of permanently overwritten.
    const existsNow = await lstat(targetPath)
      .then(() => true)
      .catch(() => false);
    if (existsNow) {
      await moveToSystemTrash(targetPath);
    }
    await rename(tempPath, targetPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    throw err;
  }
  ctx.onWrite(targetPath);
  return null;
}

function defaultPdfOutputForSource(
  src: { path: string; insideProject: boolean },
  projectRoot: string,
  action: PdfEditAction
): string {
  const defaultPath = buildDefaultEditedPdfPath(src.path, action);
  if (src.insideProject) return defaultPath;
  return join(projectRoot, SPACE_INBOX_DIR_NAME, basename(defaultPath));
}

async function editPdfTool(
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  const action = String(args.action ?? "") as PdfEditAction;
  const validActions: PdfEditAction[] = [
    "merge",
    "split",
    "extract_pages",
    "reorder_rotate_delete",
    "watermark_header_footer",
    "fill_form",
    "annotate",
  ];
  if (!validActions.includes(action)) {
    return { isError: true, outputText: `Unsupported PDF action "${action}".` };
  }

  const resolveRead = (p: string) =>
    resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath: p,
      mode: "read",
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    });
  const resolveWrite = async (p: string) => {
    const out = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath: p,
      mode: "write",
      allowMissing: true,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    });
    if (extname(out.path).toLowerCase() !== ".pdf") {
      throw new Error(`Output path must use .pdf extension, received "${out.relativePath}".`);
    }
    return out;
  };

  try {
    if (action === "merge") {
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter((x): x is string => typeof x === "string")
        : [];
      if (rawPaths.length < 2) {
        return { isError: true, outputText: "merge requires at least 2 source PDF paths in 'paths'." };
      }
      const sources = await Promise.all(rawPaths.map((p) => resolveRead(p)));
      const outSpec =
        typeof args.outputPath === "string" && args.outputPath.trim()
          ? args.outputPath.trim()
          : defaultPdfOutputForSource(sources[0]!, ctx.projectRoot, "merge");
      const outResolved = await resolveWrite(outSpec);

      const merged = await PDFDocument.create();
      for (const src of sources) {
        const bytes = await readFile(src.path);
        const loaded = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const copied = await merged.copyPages(loaded, loaded.getPageIndices());
        for (const page of copied) merged.addPage(page);
      }
      const outBytes = await merged.save();
      const denied = await writePdfSafely(
        outResolved.path,
        outBytes,
        ctx,
        `合并 ${sources.length} 份 PDF（共 ${merged.getPageCount()} 页）`
      );
      if (denied) return denied;
      return {
        outputText: JSON.stringify({
          ok: true,
          action,
          path: outResolved.relativePath,
          pageCount: merged.getPageCount(),
          bytes: outBytes.length,
        }),
      };
    }

    const rawPath = typeof args.path === "string" ? args.path : "";
    const src = await resolveRead(rawPath);
    const srcBytes = await readFile(src.path);
    const outSpec =
      typeof args.outputPath === "string" && args.outputPath.trim()
        ? args.outputPath.trim()
        : defaultPdfOutputForSource(src, ctx.projectRoot, action);
    const outResolved = await resolveWrite(outSpec);

    if (action === "split" || action === "extract_pages") {
      const loaded = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
      const selected = parsePdfPageSelection(args.pages, loaded.getPageCount());
      if (selected.length === 0) {
        return {
          isError: true,
          outputText: `No valid pages selected from total ${loaded.getPageCount()} pages.`,
        };
      }
      const nextDoc = await PDFDocument.create();
      const copied = await nextDoc.copyPages(
        loaded,
        selected.map((p) => p - 1)
      );
      for (const page of copied) nextDoc.addPage(page);
      const outBytes = await nextDoc.save();
      const denied = await writePdfSafely(
        outResolved.path,
        outBytes,
        ctx,
        `从 ${src.relativePath} 提取 ${selected.length} 页`
      );
      if (denied) return denied;
      return {
        outputText: JSON.stringify({
          ok: true,
          action,
          path: outResolved.relativePath,
          pages: selected,
          pageCount: nextDoc.getPageCount(),
          bytes: outBytes.length,
        }),
      };
    }

    if (action === "reorder_rotate_delete") {
      const loaded = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
      const total = loaded.getPageCount();
      const deleteSet = new Set(parsePdfPageSelection(args.deletePages, total));
      const baseOrder =
        Array.isArray(args.order) && args.order.length > 0
          ? parsePdfPageSelection(args.order, total)
          : Array.from({ length: total }, (_, i) => i + 1);
      const finalOrder = baseOrder.filter((p) => !deleteSet.has(p));
      if (finalOrder.length === 0) {
        return { isError: true, outputText: "Cannot delete all pages from PDF." };
      }
      const rotations =
        args.rotations && typeof args.rotations === "object"
          ? (args.rotations as Record<string, unknown>)
          : {};
      const nextDoc = await PDFDocument.create();
      const copied = await nextDoc.copyPages(
        loaded,
        finalOrder.map((p) => p - 1)
      );
      copied.forEach((page, i) => {
        const origPageNum = finalOrder[i]!;
        const degVal = Number(rotations[String(origPageNum)] ?? 0);
        if (Number.isFinite(degVal) && degVal % 90 === 0 && degVal !== 0) {
          const normalizedAngle = (((page.getRotation().angle + degVal) % 360) + 360) % 360;
          page.setRotation(degrees(normalizedAngle));
        }
        nextDoc.addPage(page);
      });
      const outBytes = await nextDoc.save();
      const denied = await writePdfSafely(
        outResolved.path,
        outBytes,
        ctx,
        `重排/旋转/删页（输出 ${finalOrder.length} 页）`
      );
      if (denied) return denied;
      return {
        outputText: JSON.stringify({
          ok: true,
          action,
          path: outResolved.relativePath,
          pageCount: finalOrder.length,
          bytes: outBytes.length,
        }),
      };
    }

    const doc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });

    if (action === "watermark_header_footer") {
      const watermark = typeof args.watermark === "string" ? args.watermark.trim() : "";
      const header = typeof args.header === "string" ? args.header.trim() : "";
      const footer = typeof args.footer === "string" ? args.footer.trim() : "";
      const pageNumbers = Boolean(args.pageNumbers);
      const opacity = Math.max(0.05, Math.min(0.8, Number(args.opacity) || 0.22));
      const allText = `${watermark} ${header} ${footer}`;
      const { font, isStandardFont: isStd, unicodeFallbackUsed } = await embedFontForText(doc, allText);
      const pages = doc.getPages();
      const total = pages.length;

      pages.forEach((page, idx) => {
        const { width, height } = page.getSize();
        if (watermark) {
          const text = sanitizeAsciiFallback(watermark, isStd);
          const fontSize = Math.max(24, Math.min(54, Math.round(width / Math.max(10, text.length * 1.4))));
          const textWidth = font.widthOfTextAtSize(text, fontSize);
          page.drawText(text, {
            x: Math.max(24, (width - textWidth * 0.72) / 2),
            y: height * 0.44,
            size: fontSize,
            font,
            color: rgb(0.45, 0.48, 0.54),
            opacity,
            rotate: degrees(35),
          });
        }
        if (header) {
          const text = sanitizeAsciiFallback(header, isStd);
          page.drawText(text, {
            x: 36,
            y: height - 28,
            size: 9,
            font,
            color: rgb(0.42, 0.45, 0.5),
          });
        }
        if (footer || pageNumbers) {
          const parts = [
            footer ? sanitizeAsciiFallback(footer, isStd) : "",
            pageNumbers ? `${idx + 1} / ${total}` : "",
          ].filter(Boolean);
          const line = parts.join(" · ");
          page.drawText(line, {
            x: 36,
            y: 20,
            size: 9,
            font,
            color: rgb(0.42, 0.45, 0.5),
          });
        }
      });

      const outBytes = await doc.save();
      const denied = await writePdfSafely(
        outResolved.path,
        outBytes,
        ctx,
        `添加水印/页眉页脚（${total} 页）`
      );
      if (denied) return denied;
      return {
        outputText: JSON.stringify({
          ok: true,
          action,
          path: outResolved.relativePath,
          pageCount: total,
          bytes: outBytes.length,
          ...(unicodeFallbackUsed
            ? {
                warning:
                  "System CJK TrueType font unavailable; non-ASCII characters were replaced with ASCII fallback.",
              }
            : {}),
        }),
      };
    }

    if (action === "fill_form") {
      const fieldsArg =
        args.fields && typeof args.fields === "object" ? (args.fields as Record<string, unknown>) : {};
      const form = doc.getForm();
      const filled: string[] = [];
      const missing: string[] = [];
      let allTextValues = "";

      for (const [name, val] of Object.entries(fieldsArg)) {
        let field: ReturnType<typeof form.getField>;
        try {
          field = form.getField(name);
        } catch {
          missing.push(name);
          continue;
        }
        if (field instanceof PDFTextField) {
          const textVal = String(val ?? "");
          allTextValues += textVal;
          field.setText(textVal);
          filled.push(name);
        } else if (field instanceof PDFCheckBox) {
          if (parseCheckboxValue(val)) field.check();
          else field.uncheck();
          filled.push(name);
        } else if (field instanceof PDFDropdown) {
          const sel = Array.isArray(val) ? val.map(String) : String(val ?? "");
          allTextValues += Array.isArray(sel) ? sel.join(" ") : sel;
          field.select(sel);
          filled.push(name);
        } else if (field instanceof PDFOptionList) {
          const sel = Array.isArray(val) ? val.map(String) : String(val ?? "");
          allTextValues += Array.isArray(sel) ? sel.join(" ") : sel;
          field.select(sel);
          filled.push(name);
        } else if (field instanceof PDFRadioGroup) {
          const sel = String(val ?? "");
          allTextValues += sel;
          field.select(sel);
          filled.push(name);
        }
      }
      if (/[^\x20-\x7e\r\n\t]/.test(allTextValues)) {
        const { font, unicodeFallbackUsed } = await embedFontForText(doc, allTextValues);
        if (!unicodeFallbackUsed) {
          form.updateFieldAppearances(font);
        }
      }
      if (args.flatten) form.flatten();
      const outBytes = await doc.save();
      const denied = await writePdfSafely(
        outResolved.path,
        outBytes,
        ctx,
        `填写 PDF 表单（已填 ${filled.length} 项）`
      );
      if (denied) return denied;
      return {
        outputText: JSON.stringify({
          ok: true,
          action,
          path: outResolved.relativePath,
          filled,
          missing,
          flattened: Boolean(args.flatten),
          bytes: outBytes.length,
        }),
      };
    }

    // action === "annotate"
    const rawAnnots = Array.isArray(args.annotations) ? args.annotations : [];
    if (rawAnnots.length === 0) {
      return { isError: true, outputText: "annotate requires at least one entry in 'annotations'." };
    }
    const pages = doc.getPages();
    let addedCount = 0;
    const skippedQuotes: Array<{ page: number; quote: string }> = [];

    const needsQuoteSearch = rawAnnots.some((raw) => {
      if (!raw || typeof raw !== "object") return false;
      const item = raw as { rect?: unknown; quote?: unknown };
      return !Array.isArray(item.rect) && typeof item.quote === "string" && item.quote.trim().length > 0;
    });
    let quoteLoadingTask: { promise: Promise<PdfJsDocHandle>; destroy?: () => Promise<void> } | null = null;
    let quoteJsDoc: PdfJsDocHandle | null = null;
    try {
      if (needsQuoteSearch) {
        const pdfjs = await loadPdfJs();
        quoteLoadingTask = pdfjs.getDocument({
          data: new Uint8Array(srcBytes),
          disableFontFace: true,
          useSystemFonts: true,
        });
        quoteJsDoc = await quoteLoadingTask.promise;
      }

      for (const raw of rawAnnots) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as {
          page?: number;
          kind?: "highlight" | "note";
          quote?: string;
          note?: string;
          rect?: number[];
          author?: string;
        };
        const pageNum = Math.floor(Number(item.page) || 0);
        if (pageNum < 1 || pageNum > pages.length) continue;
        const page = pages[pageNum - 1]!;
        const { width, height } = page.getSize();
        const kind = item.kind === "note" ? "note" : "highlight";
        let rect: [number, number, number, number] | null = null;
        const trimmedQuote = typeof item.quote === "string" ? item.quote.trim() : "";
        if (
          Array.isArray(item.rect) &&
          item.rect.length === 4 &&
          item.rect.every((n) => Number.isFinite(n))
        ) {
          rect = [item.rect[0]!, item.rect[1]!, item.rect[2]!, item.rect[3]!];
        } else if (quoteJsDoc && trimmedQuote) {
          rect = await locateQuoteRectOnLoadedDoc(quoteJsDoc, pageNum, trimmedQuote);
          if (!rect && kind === "highlight") {
            skippedQuotes.push({ page: pageNum, quote: trimmedQuote });
            continue;
          }
        }
        if (!rect) {
          rect =
            kind === "note"
              ? [width - 56, height - 56, width - 32, height - 32]
              : [48, height - 72, Math.min(width - 48, 320), height - 52];
        }
        const [x1, y1, x2, y2] = rect;
        const contents =
          typeof item.note === "string" ? item.note : typeof item.quote === "string" ? item.quote : "";
        const author = typeof item.author === "string" && item.author.trim() ? item.author.trim() : "Veloom";

        const annotDict = doc.context.obj({
          Type: PDFName.of("Annot"),
          Subtype: PDFName.of(kind === "note" ? "Text" : "Highlight"),
          Rect: [x1, y1, x2, y2],
          Contents: PDFHexString.fromText(contents),
          T: PDFHexString.fromText(author),
          C: kind === "note" ? [1, 0.85, 0.3] : [1, 0.92, 0.35],
          F: PDFNumber.of(4),
          ...(kind === "highlight"
            ? { QuadPoints: [x1, y2, x2, y2, x1, y1, x2, y1] }
            : { Name: PDFName.of("Comment") }),
        });
        const annotRef = doc.context.register(annotDict);
        let annots = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
        if (!annots) {
          annots = doc.context.obj([]);
          page.node.set(PDFName.of("Annots"), annots);
        }
        annots.push(annotRef);
        addedCount += 1;
      }
    } finally {
      await quoteJsDoc?.cleanup?.().catch(() => {});
      await (quoteLoadingTask?.destroy?.() ?? quoteJsDoc?.destroy?.() ?? Promise.resolve()).catch(() => {});
    }

    if (addedCount === 0) {
      return {
        isError: true,
        outputText: `No valid annotations could be applied (document has ${pages.length} pages).`,
      };
    }

    const outBytes = await doc.save();
    const denied = await writePdfSafely(
      outResolved.path,
      outBytes,
      ctx,
      `写入 ${addedCount} 条标准 PDF 审阅批注`
    );
    if (denied) return denied;
    return {
      outputText: JSON.stringify({
        ok: true,
        action,
        path: outResolved.relativePath,
        addedAnnotations: addedCount,
        ...(skippedQuotes.length > 0 ? { skippedQuotes } : {}),
        bytes: outBytes.length,
      }),
    };
  } catch (err) {
    return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
  }
}

export async function executePdfDocumentTool(
  name: string,
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  if (name === PDF_READ_TOOL_NAME) return readPdfTool(args, ctx);
  if (name === PDF_EDIT_TOOL_NAME) return editPdfTool(args, ctx);
  return { isError: true, outputText: `Unknown PDF tool "${name}".` };
}
