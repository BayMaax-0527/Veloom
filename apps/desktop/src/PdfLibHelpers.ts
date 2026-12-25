import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import {
  degrees,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  type PDFDocument,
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
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PdfAnnotationItem, PdfFormFieldItem, PdfRegionRect } from "@veloom/shared";

export const MAX_PDF_READ_BYTES = 120 * 1024 * 1024;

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
      // try next candidate
    }
  }
  cachedCjkFontPath = null;
  return null;
}

export async function embedFontForText(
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
  return text.replace(/[^\x20-\x7e]/g, " ").trim() || "VELOOM";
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
  }
): Promise<{ pageCount: number; unicodeFallbackUsed: boolean }> {
  const watermark = (opts.watermark ?? "").trim();
  const header = (opts.header ?? "").trim();
  const footer = (opts.footer ?? "").trim();
  const pageNumbers = Boolean(opts.pageNumbers);
  const opacity = Math.max(0.05, Math.min(0.8, Number(opts.opacity) || 0.22));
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
  return { pageCount: total, unicodeFallbackUsed };
}

export async function applyPdfFormFields(
  doc: PDFDocument,
  fieldsArg: Record<string, unknown>,
  flatten = false
): Promise<{ filled: string[]; missing: string[] }> {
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
    } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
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
  if (flatten) form.flatten();
  return { filled, missing };
}

export async function writePdfBytesAtomicallyWithTrash(targetPath: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = join(dirname(targetPath), `.veloom-pdf-${randomUUID()}.tmp.pdf`);
  try {
    await writeFile(tempPath, bytes);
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
}
