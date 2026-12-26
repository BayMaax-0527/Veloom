import { randomUUID } from "node:crypto";
import { access, constants, copyFile, lstat, mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import {
  degrees,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFString,
  PDFTextField,
  rgb,
  StandardFonts,
  type PDFFont,
  type PDFPage,
} from "pdf-lib";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PdfAnnotationItem, PdfFormFieldItem, PdfRegionRect } from "@veloom/shared";
import { pathsEqual, renameWithWinRetry, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import { isContainedPath } from "./SecurityRules.js";

export const MAX_PDF_READ_BYTES = 120 * 1024 * 1024;
export const ENCRYPTED_PDF_EDIT_ERROR =
  "Encrypted or permission-restricted PDFs cannot be safely edited or saved because pdf-lib cannot decrypt content streams. Unlock/decrypt the PDF first.";
export const CJK_FONT_EMBED_UNAVAILABLE_ERROR =
  "Unable to embed a system Unicode/CJK font for non-ASCII PDF text. Refusing to overwrite your text with an ASCII fallback; install a CJK font (e.g. PingFang, STHeiti, Songti, Noto Sans CJK, or Microsoft YaHei) or use ASCII text.";

export async function readValidatedPdfBytes(absPath: string, displayLabel?: string): Promise<Buffer> {
  const label = displayLabel || basename(absPath);
  if (extname(absPath).toLowerCase() !== ".pdf") {
    throw new Error(`Expected a .pdf file, received "${label}".`);
  }
  const info = await stat(absPath);
  if (!info.isFile()) {
    throw new Error(`Target is not a regular file: "${label}".`);
  }
  if (info.size > MAX_PDF_READ_BYTES) {
    throw new Error(
      `PDF file "${label}" exceeds the 120 MB limit (${Math.round(info.size / (1024 * 1024))} MB).`
    );
  }
  return readFile(absPath);
}

/**
 * Loads a PDF for editing/copying and rejects encrypted or permission-restricted
 * PDFs immediately so `ignoreEncryption: true` never writes blank or corrupted pages.
 */
export async function loadEditablePdfDocument(
  bytes: Uint8Array | Buffer,
  displayLabel?: string
): Promise<PDFDocument> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  if (doc.isEncrypted) {
    const prefix = displayLabel ? `${displayLabel}: ` : "";
    throw new Error(`${prefix}${ENCRYPTED_PDF_EDIT_ERROR}`);
  }
  return doc;
}

function buildDefaultCjkFontCandidates(): string[] {
  const winFontsDir = join(process.env.WINDIR || "C:\\Windows", "Fonts");
  if (process.platform === "darwin") {
    return [
      "/System/Library/Fonts/PingFang.ttc",
      "/System/Library/Fonts/STHeiti Light.ttc",
      "/System/Library/Fonts/STHeiti Medium.ttc",
      "/System/Library/Fonts/Supplemental/Songti.ttc",
      "/System/Library/Fonts/Hiragino Sans GB.ttc",
      "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
      "/Library/Fonts/Arial Unicode.ttf",
    ];
  }
  if (process.platform === "win32") {
    return [
      join(winFontsDir, "msyh.ttc"),
      join(winFontsDir, "msyh.ttf"),
      join(winFontsDir, "simsun.ttc"),
      join(winFontsDir, "Deng.ttf"),
      join(winFontsDir, "simhei.ttf"),
      join(winFontsDir, "simkai.ttf"),
      join(winFontsDir, "simfang.ttf"),
      join(winFontsDir, "YuGothR.ttc"),
      join(winFontsDir, "malgun.ttf"),
    ];
  }
  return [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
    "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttf",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
    "/usr/share/fonts/truetype/arphic/uming.ttf",
    "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
  ];
}

interface FontkitFaceLike {
  postscriptName?: string;
  hasGlyphForCodePoint?: (cp: number) => boolean;
}

interface FontkitCollectionLike {
  fonts?: FontkitFaceLike[];
}

function collectNonAsciiCodePoints(text: string): number[] {
  const seen = new Set<number>();
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp > 0x7e) seen.add(cp);
  }
  return [...seen];
}

function countSupportedCodePoints(face: FontkitFaceLike, codePoints: number[]): number {
  if (typeof face.hasGlyphForCodePoint !== "function") return codePoints.length;
  let count = 0;
  for (const cp of codePoints) {
    if (face.hasGlyphForCodePoint(cp)) count += 1;
  }
  return count;
}

function scoreTtcFacePreference(postscriptName: string | undefined): number {
  const name = postscriptName ?? "";
  let score = 0;
  if (name.startsWith(".")) score -= 20;
  if (/(?:^|[-_])(SC|GB|CHS|CN)(?:$|[-_])/i.test(name) || /YaHei|SimSun|Songti-SC|HeitiSC/i.test(name)) {
    score += 10;
  }
  if (/(?:Regular|Light|W3|Medium|Normal)$/i.test(name)) score += 5;
  if (/Black|Heavy|Bold/i.test(name)) score -= 3;
  return score;
}

function selectBestFontFace(parsed: unknown, nonAsciiCodePoints: number[]): FontkitFaceLike {
  const collection = parsed as FontkitCollectionLike | null;
  if (!collection || !Array.isArray(collection.fonts) || collection.fonts.length === 0) {
    return parsed as FontkitFaceLike;
  }
  let best = collection.fonts[0]!;
  let bestCoverage = countSupportedCodePoints(best, nonAsciiCodePoints);
  let bestPref = scoreTtcFacePreference(best.postscriptName);
  for (let i = 1; i < collection.fonts.length; i += 1) {
    const face = collection.fonts[i]!;
    const coverage = countSupportedCodePoints(face, nonAsciiCodePoints);
    const pref = scoreTtcFacePreference(face.postscriptName);
    if (coverage > bestCoverage || (coverage === bestCoverage && pref > bestPref)) {
      best = face;
      bestCoverage = coverage;
      bestPref = pref;
    }
  }
  return best;
}

function createCollectionAwareFontkit(nonAsciiCodePoints: number[]) {
  return {
    create(buffer: Buffer | Uint8Array, postscriptName?: string) {
      const parsed = (
        fontkit as unknown as {
          create: (buf: Buffer | Uint8Array, psName?: string) => unknown;
        }
      ).create(buffer, postscriptName);
      return selectBestFontFace(parsed, nonAsciiCodePoints);
    },
  };
}

let cachedExistingCjkFonts: string[] | undefined;

async function findExistingSystemCjkFontPaths(customCandidates?: readonly string[]): Promise<string[]> {
  if (customCandidates !== undefined) {
    const found: string[] = [];
    for (const candidate of customCandidates) {
      try {
        await access(candidate);
        found.push(candidate);
      } catch {
        // candidate unavailable
      }
    }
    return found;
  }
  if (cachedExistingCjkFonts !== undefined) return cachedExistingCjkFonts;
  const found: string[] = [];
  for (const candidate of buildDefaultCjkFontCandidates()) {
    try {
      await access(candidate);
      found.push(candidate);
    } catch {
      // try next candidate
    }
  }
  cachedExistingCjkFonts = found;
  return found;
}

export interface EmbedFontOptions {
  fontCandidates?: readonly string[];
}

export async function embedFontForText(
  doc: PDFDocument,
  text: string,
  options?: EmbedFontOptions
): Promise<{ font: PDFFont; isStandardFont: boolean; unicodeFallbackUsed: boolean; fontPath?: string }> {
  const nonAsciiCodePoints = collectNonAsciiCodePoints(text);
  const needsUnicode = nonAsciiCodePoints.length > 0;
  if (needsUnicode) {
    const candidates = await findExistingSystemCjkFontPaths(options?.fontCandidates);
    const wrapper = createCollectionAwareFontkit(nonAsciiCodePoints);
    let partialCandidate: { path: string; bytes: Buffer; coverage: number } | null = null;

    for (const fontPath of candidates) {
      try {
        const fontBytes = await readFile(fontPath);
        const face = wrapper.create(fontBytes);
        const coverage = countSupportedCodePoints(face, nonAsciiCodePoints);
        if (coverage === 0) continue;
        if (coverage < nonAsciiCodePoints.length) {
          if (!partialCandidate || coverage > partialCandidate.coverage) {
            partialCandidate = { path: fontPath, bytes: fontBytes, coverage };
          }
          continue;
        }
        doc.registerFontkit(wrapper as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
        const font = await doc.embedFont(fontBytes, { subset: true });
        return { font, isStandardFont: false, unicodeFallbackUsed: false, fontPath };
      } catch {
        // try next candidate
      }
    }

    if (partialCandidate) {
      try {
        doc.registerFontkit(wrapper as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
        const font = await doc.embedFont(partialCandidate.bytes, { subset: true });
        return {
          font,
          isStandardFont: false,
          unicodeFallbackUsed: false,
          fontPath: partialCandidate.path,
        };
      } catch {
        // fall through to standard font report
      }
    }
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  return { font, isStandardFont: true, unicodeFallbackUsed: needsUnicode };
}

export function parseCheckboxValue(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const clean = val.trim().toLowerCase();
    return clean !== "" && clean !== "false" && clean !== "0" && clean !== "no" && clean !== "off";
  }
  return Boolean(val);
}

export function sanitizeAsciiFallback(text: string, isStandardFont: boolean): string {
  if (!isStandardFont) return text;
  if (/[^\x20-\x7e\r\n\t]/.test(text)) {
    throw new Error(CJK_FONT_EMBED_UNAVAILABLE_ERROR);
  }
  return text;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function normalizedAngle(page: PDFPage): 0 | 90 | 180 | 270 {
  const raw = ((page.getRotation().angle % 360) + 360) % 360;
  if (raw === 90 || raw === 180 || raw === 270) return raw;
  return 0;
}

function pdfPointToScreenNormalized(
  px: number,
  py: number,
  box: { x: number; y: number; width: number; height: number },
  rot: 0 | 90 | 180 | 270
): { sx: number; sy: number } {
  const u = box.width > 0 ? (px - box.x) / box.width : 0;
  const v = box.height > 0 ? (py - box.y) / box.height : 0;
  if (rot === 90) return { sx: v, sy: u };
  if (rot === 180) return { sx: 1 - u, sy: v };
  if (rot === 270) return { sx: 1 - v, sy: 1 - u };
  return { sx: u, sy: 1 - v };
}

function screenNormalizedToPdfPoint(
  sx: number,
  sy: number,
  box: { x: number; y: number; width: number; height: number },
  rot: 0 | 90 | 180 | 270
): { px: number; py: number } {
  let u = sx;
  let v = 1 - sy;
  if (rot === 90) {
    u = sy;
    v = sx;
  } else if (rot === 180) {
    u = 1 - sx;
    v = sy;
  } else if (rot === 270) {
    u = 1 - sy;
    v = 1 - sx;
  }
  return {
    px: box.x + u * box.width,
    py: box.y + v * box.height,
  };
}

export function pdfRectToNormalizedRect(
  page: PDFPage,
  rect: [number, number, number, number]
): PdfRegionRect {
  const box = page.getCropBox();
  const rot = normalizedAngle(page);
  const p1 = pdfPointToScreenNormalized(rect[0], rect[1], box, rot);
  const p2 = pdfPointToScreenNormalized(rect[2], rect[3], box, rot);
  const x1 = clamp01(Math.min(p1.sx, p2.sx));
  const y1 = clamp01(Math.min(p1.sy, p2.sy));
  const x2 = clamp01(Math.max(p1.sx, p2.sx));
  const y2 = clamp01(Math.max(p1.sy, p2.sy));
  return {
    x: Number(x1.toFixed(5)),
    y: Number(y1.toFixed(5)),
    w: Number(Math.max(0.012, x2 - x1).toFixed(5)),
    h: Number(Math.max(0.012, y2 - y1).toFixed(5)),
  };
}

export function normalizedRectToPdfRect(
  page: PDFPage,
  rect: PdfRegionRect
): [number, number, number, number] {
  const box = page.getCropBox();
  const rot = normalizedAngle(page);
  const sx1 = clamp01(rect.x);
  const sy1 = clamp01(rect.y);
  const sx2 = clamp01(rect.x + Math.max(0.008, rect.w));
  const sy2 = clamp01(rect.y + Math.max(0.008, rect.h));
  const p1 = screenNormalizedToPdfPoint(sx1, sy1, box, rot);
  const p2 = screenNormalizedToPdfPoint(sx2, sy2, box, rot);
  return [Math.min(p1.px, p2.px), Math.min(p1.py, p2.py), Math.max(p1.px, p2.px), Math.max(p1.py, p2.py)];
}

function decodePdfTextValue(dict: PDFDict, key: string): string {
  const val = dict.lookup(PDFName.of(key));
  if (val instanceof PDFHexString || val instanceof PDFString) {
    try {
      return val.decodeText().trim();
    } catch {
      return "";
    }
  }
  return "";
}

function readPdfRectArray(dict: PDFDict): [number, number, number, number] | null {
  const rectArr = dict.lookupMaybe(PDFName.of("Rect"), PDFArray);
  if (!rectArr || rectArr.size() < 4) return null;
  const nums: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const item = rectArr.lookup(i);
    if (!(item instanceof PDFNumber)) return null;
    nums.push(item.asNumber());
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function extractPdfFormFields(doc: PDFDocument): PdfFormFieldItem[] {
  const fields: PdfFormFieldItem[] = [];
  try {
    const form = doc.getForm();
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
  return fields;
}

export function extractPdfAnnotations(doc: PDFDocument): PdfAnnotationItem[] {
  const items: PdfAnnotationItem[] = [];
  const pages = doc.getPages();
  pages.forEach((page, pIdx) => {
    const annots = page.node.Annots();
    if (!annots) return;
    const pageNumber = pIdx + 1;
    for (let idx = 0; idx < annots.size(); idx += 1) {
      const entry = annots.lookup(idx);
      if (!(entry instanceof PDFDict)) continue;
      const subtypeObj = entry.lookup(PDFName.of("Subtype"));
      const subtype = subtypeObj instanceof PDFName ? subtypeObj.decodeText() : "";
      // Skip form widgets and hyperlinks — only surface markup/review annotations
      if (subtype === "Widget" || subtype === "Link" || subtype === "Popup") continue;
      const kind: PdfAnnotationItem["kind"] =
        subtype === "Highlight" ||
        subtype === "Underline" ||
        subtype === "Squiggly" ||
        subtype === "StrikeOut"
          ? "highlight"
          : subtype === "Text" || subtype === "FreeText"
            ? "note"
            : "other";
      const rawRect = readPdfRectArray(entry);
      if (!rawRect) continue;
      const rect = pdfRectToNormalizedRect(page, rawRect);
      const contents = decodePdfTextValue(entry, "Contents");
      const author = decodePdfTextValue(entry, "T");
      items.push({
        id: `p${pageNumber}-a${idx}`,
        page: pageNumber,
        indexOnPage: idx,
        kind,
        contents,
        author,
        rect,
      });
    }
  });
  return items;
}

export const DELETABLE_PDF_ANNOTATION_SUBTYPES: ReadonlySet<string> = new Set([
  "Text",
  "FreeText",
  "Highlight",
  "Underline",
  "Squiggly",
  "StrikeOut",
  "Line",
  "Square",
  "Circle",
  "Polygon",
  "PolyLine",
  "Stamp",
  "Caret",
  "Ink",
  "Redact",
]);

/**
 * Validates that the annotation at `indexOnPage` exists and is a user markup/review
 * annotation (never a form `Widget`, hyperlink `Link`, `Popup`, or non-markup entry).
 */
export function validateDeletablePdfAnnotation(
  page: PDFPage,
  indexOnPage: number
): { ok: true; annots: PDFArray; entry: PDFDict; subtype: string } | { ok: false; error: string } {
  const annots = page.node.Annots();
  if (!annots || !Number.isInteger(indexOnPage) || indexOnPage < 0 || indexOnPage >= annots.size()) {
    return { ok: false, error: "Annotation index not found on page." };
  }
  const entry = annots.lookup(indexOnPage);
  if (!(entry instanceof PDFDict)) {
    return { ok: false, error: "Target PDF annotation entry is invalid or missing." };
  }
  const subtypeObj = entry.lookup(PDFName.of("Subtype"));
  const subtype = subtypeObj instanceof PDFName ? subtypeObj.decodeText() : "";
  if (!DELETABLE_PDF_ANNOTATION_SUBTYPES.has(subtype)) {
    return {
      ok: false,
      error: `Refusing to delete protected or non-markup PDF annotation subtype "${subtype || "unknown"}".`,
    };
  }
  return { ok: true, annots, entry, subtype };
}

export function appendStandardPdfAnnotation(
  doc: PDFDocument,
  page: PDFPage,
  opts: {
    kind: "highlight" | "note";
    rect: [number, number, number, number];
    contents: string;
    author: string;
  }
): void {
  const [x1, y1, x2, y2] = opts.rect;
  const annotDict = doc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of(opts.kind === "note" ? "Text" : "Highlight"),
    Rect: [x1, y1, x2, y2],
    Contents: PDFHexString.fromText(opts.contents),
    T: PDFHexString.fromText(opts.author),
    C: opts.kind === "note" ? [1, 0.85, 0.3] : [1, 0.92, 0.35],
    F: PDFNumber.of(4),
    ...(opts.kind === "highlight"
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
}

export async function applyPdfWatermarkHeaderFooter(
  doc: PDFDocument,
  opts: {
    watermark?: string;
    header?: string;
    footer?: string;
    pageNumbers?: boolean;
    opacity?: number;
    fontCandidates?: readonly string[];
  }
): Promise<{ pageCount: number; unicodeFallbackUsed: boolean }> {
  const watermark = (opts.watermark ?? "").trim();
  const header = (opts.header ?? "").trim();
  const footer = (opts.footer ?? "").trim();
  const pageNumbers = Boolean(opts.pageNumbers);
  const opacity = Math.max(0.05, Math.min(0.8, Number(opts.opacity) || 0.22));
  const allText = `${watermark} ${header} ${footer}`;
  const {
    font,
    isStandardFont: isStd,
    unicodeFallbackUsed,
  } = await embedFontForText(doc, allText, {
    fontCandidates: opts.fontCandidates,
  });
  if (unicodeFallbackUsed) {
    throw new Error(CJK_FONT_EMBED_UNAVAILABLE_ERROR);
  }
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
  return { pageCount: total, unicodeFallbackUsed: false };
}

export async function applyPdfFormFields(
  doc: PDFDocument,
  fieldsArg: Record<string, unknown>,
  flatten = false,
  options?: EmbedFontOptions
): Promise<{ filled: string[]; missing: string[] }> {
  const form = doc.getForm();
  const filled: string[] = [];
  const missing: string[] = [];
  const planned: Array<{ field: ReturnType<typeof form.getField>; name: string; val: unknown }> = [];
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
      allTextValues += String(val ?? "");
    } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
      allTextValues += Array.isArray(val) ? val.map(String).join(" ") : String(val ?? "");
    } else if (field instanceof PDFRadioGroup) {
      allTextValues += String(val ?? "");
    }
    planned.push({ field, name, val });
  }

  let unicodeFont: PDFFont | null = null;
  if (/[^\x20-\x7e\r\n\t]/.test(allTextValues)) {
    const { font, unicodeFallbackUsed } = await embedFontForText(doc, allTextValues, options);
    if (unicodeFallbackUsed) {
      throw new Error(CJK_FONT_EMBED_UNAVAILABLE_ERROR);
    }
    unicodeFont = font;
  }

  for (const { field, name, val } of planned) {
    if (field instanceof PDFTextField) {
      field.setText(String(val ?? ""));
      filled.push(name);
    } else if (field instanceof PDFCheckBox) {
      if (parseCheckboxValue(val)) field.check();
      else field.uncheck();
      filled.push(name);
    } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
      const sel = Array.isArray(val) ? val.map(String) : String(val ?? "");
      field.select(sel);
      filled.push(name);
    } else if (field instanceof PDFRadioGroup) {
      field.select(String(val ?? ""));
      filled.push(name);
    }
  }
  if (unicodeFont) {
    form.updateFieldAppearances(unicodeFont);
  }
  if (flatten) form.flatten();
  return { filled, missing };
}

export interface WritePdfAtomicallyOptions {
  projectRoot?: string;
  recheck?: () => Promise<void>;
  /** Set true ONLY when the caller already holds `withPdfWriteLock` for the exact canonical target path. */
  lockHeld?: boolean;
}

async function assertNoSymlinkSegments(baseDir: string, relDir: string): Promise<void> {
  if (!relDir) return;
  let cursor = baseDir;
  for (const seg of relDir.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const segStat = await lstat(cursor).catch(() => null);
    if (!segStat) break;
    if (segStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked directory: ${cursor}`);
    }
    if (!segStat.isDirectory()) {
      throw new Error(`Target parent is not a directory: ${cursor}`);
    }
  }
}

async function verifyPdfWriteTarget(
  targetPath: string,
  projectRoot: string | undefined,
  createDirs: boolean
): Promise<{
  realTargetDir: string;
  realTargetPath: string;
  existingRegularFile: boolean;
  existingMode: number;
}> {
  const fileName = basename(targetPath);
  if (!fileName || fileName === "." || fileName === "..") {
    throw new Error(`Invalid target PDF path: ${targetPath}`);
  }

  if (projectRoot) {
    const resolvedRoot = resolve(projectRoot);
    const realRoot = await realpath(resolvedRoot);
    const resolvedTargetDir = resolve(dirname(targetPath));
    const relDir =
      safeRelativeInsideRoot(realRoot, resolvedTargetDir) ??
      safeRelativeInsideRoot(resolvedRoot, resolvedTargetDir);
    if (relDir === null) {
      throw new Error(`Target directory escapes authorized workspace: ${targetPath}`);
    }
    await assertNoSymlinkSegments(realRoot, relDir);
    const canonicalDir = relDir ? join(realRoot, relDir) : realRoot;
    if (createDirs) {
      await mkdir(canonicalDir, { recursive: true });
    }
    await assertNoSymlinkSegments(realRoot, relDir);
    const realTargetDir = await realpath(canonicalDir);
    if (!isContainedPath(realTargetDir, realRoot)) {
      throw new Error(`Target directory escapes authorized workspace: ${targetPath}`);
    }
    const realTargetPath = join(realTargetDir, fileName);
    if (!isContainedPath(realTargetPath, realRoot) || pathsEqual(realTargetPath, realRoot)) {
      throw new Error(`Target file path escapes authorized workspace: ${targetPath}`);
    }
    const targetLstat = await lstat(realTargetPath).catch(() => null);
    if (targetLstat) {
      if (targetLstat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite or trash symlink target: ${targetPath}`);
      }
      if (!targetLstat.isFile()) {
        throw new Error(`Refusing to overwrite non-regular file target: ${targetPath}`);
      }
      const realFile = await realpath(realTargetPath);
      if (!isContainedPath(realFile, realRoot) || pathsEqual(realFile, realRoot)) {
        throw new Error(`Target file escapes authorized workspace: ${targetPath}`);
      }
    }
    return {
      realTargetDir,
      realTargetPath,
      existingRegularFile: Boolean(targetLstat),
      existingMode: targetLstat ? targetLstat.mode & 0o777 : 0o600,
    };
  }

  const parentDir = dirname(targetPath);
  const parentLstat = await lstat(parentDir).catch(() => null);
  if (parentLstat?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlinked directory: ${parentDir}`);
  }
  if (createDirs) {
    await mkdir(parentDir, { recursive: true });
  }
  const realTargetDir = await realpath(parentDir);
  const realTargetPath = join(realTargetDir, fileName);
  const targetLstat = await lstat(realTargetPath).catch(() => null);
  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite or trash symlink target: ${targetPath}`);
    }
    if (!targetLstat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file target: ${targetPath}`);
    }
  }
  return {
    realTargetDir,
    realTargetPath,
    existingRegularFile: Boolean(targetLstat),
    existingMode: targetLstat ? targetLstat.mode & 0o777 : 0o600,
  };
}

/**
 * Acquires the cross-process advisory write lock (`withPathWriteLock`) on the
 * verified canonical path for a PDF target so full read-modify-write workflows
 * are serialized without lost updates.
 */
export async function withPdfWriteLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options?: Pick<WritePdfAtomicallyOptions, "projectRoot" | "recheck">
): Promise<T> {
  await options?.recheck?.();
  const initial = await verifyPdfWriteTarget(targetPath, options?.projectRoot, true);
  return withPathWriteLock(initial.realTargetPath, fn);
}

export async function writePdfBytesAtomicallyWithTrash(
  targetPath: string,
  bytes: Uint8Array,
  options?: WritePdfAtomicallyOptions
): Promise<void> {
  const commit = async (): Promise<void> => {
    await options?.recheck?.();
    const verified = await verifyPdfWriteTarget(targetPath, options?.projectRoot, true);
    const tempPath = join(verified.realTargetDir, `.veloom-pdf-${randomUUID()}.tmp.pdf`);
    try {
      const fh = await open(tempPath, "wx", verified.existingMode || 0o600);
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      const preCommit = await verifyPdfWriteTarget(targetPath, options?.projectRoot, false);
      if (!pathsEqual(preCommit.realTargetPath, verified.realTargetPath)) {
        throw new Error(`Target path changed during PDF write: ${targetPath}`);
      }
      if (preCommit.existingRegularFile) {
        // Trash a recoverable copy before the single atomic replacement. Moving
        // the live file first would leave its path empty if rename failed.
        const previous = join(verified.realTargetDir, `.veloom-previous-${randomUUID()}.pdf`);
        await copyFile(
          preCommit.realTargetPath,
          previous,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
        );
        await moveToSystemTrash(previous);
      }
      await options?.recheck?.();
      await renameWithWinRetry(tempPath, preCommit.realTargetPath);
    } catch (err) {
      await moveToSystemTrash(tempPath).catch(() => {});
      throw err;
    }
  };

  if (options?.lockHeld) {
    await commit();
    return;
  }

  await withPdfWriteLock(targetPath, commit, options);
}
