import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import type JSZip from "jszip";
import {
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "../../../packages/shared/src/SafeOfficeZip.js";

export const EMU_PER_PX = 9525;
export const EMU_PER_PT = 12700;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_DECK_IMAGE_BYTES = 24 * 1024 * 1024;

const PRESET_COLORS: Record<string, string> = {
  white: "#FFFFFF",
  black: "#000000",
  red: "#FF0000",
  green: "#008000",
  blue: "#0000FF",
  yellow: "#FFFF00",
  orange: "#FFA500",
  purple: "#800080",
  gray: "#808080",
  grey: "#808080",
  dkGray: "#404040",
  ltGray: "#C0C0C0",
  silver: "#C0C0C0",
  navy: "#000080",
  teal: "#008080",
  cyan: "#00FFFF",
  magenta: "#FF00FF",
  maroon: "#800000",
  olive: "#808000",
  lime: "#00FF00",
  gold: "#FFD700",
  slateGray: "#708090",
};

export const DEFAULT_THEME_COLORS: Record<string, string> = {
  dk1: "#111827",
  lt1: "#FFFFFF",
  dk2: "#1F2937",
  lt2: "#F3F4F6",
  accent1: "#2563EB",
  accent2: "#EA580C",
  accent3: "#64748B",
  accent4: "#D97706",
  accent5: "#0284C7",
  accent6: "#16A34A",
  hlink: "#2563EB",
  folHlink: "#7C3AED",
};

export const DEFAULT_COLOR_MAP: Record<string, string> = {
  bg1: "lt1",
  tx1: "dk1",
  bg2: "lt2",
  tx2: "dk2",
  accent1: "accent1",
  accent2: "accent2",
  accent3: "accent3",
  accent4: "accent4",
  accent5: "accent5",
  accent6: "accent6",
  hlink: "hlink",
  folHlink: "folHlink",
};

export interface ThemeInfo {
  colors: Record<string, string>;
  majorFont?: string;
  minorFont?: string;
}

export interface ImageBudget {
  totalBytes: number;
  cache: Map<string, string | null>;
}

export function normalizePptxPartPath(target: string, baseDir = "ppt"): string {
  const cleaned = target.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  if (cleaned.startsWith("/")) return cleaned.replace(/^\/+/, "");
  const joined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
  const parts: string[] = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

export function findZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const norm = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const direct = zip.file(norm);
  if (direct) return direct;
  const lower = norm.toLowerCase();
  for (const key of Object.keys(zip.files)) {
    if (!zip.files[key]?.dir && key.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() === lower) {
      return zip.files[key]!;
    }
  }
  return null;
}

export function parseXmlDoc(xml: string): Element | null {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) return null;
  let fatal = false;
  const doc = new DOMParser({
    errorHandler: {
      warning: () => {},
      error: () => {},
      fatalError: () => {
        fatal = true;
      },
    },
  }).parseFromString(xml, "application/xml");
  if (fatal || !doc?.documentElement) return null;
  return doc.documentElement;
}

export function elementsByLocal(root: Element, localName: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", localName));
}

export function directChild(parent: Element | null | undefined, localName: string): Element | null {
  if (!parent) return null;
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as Element).localName === localName) return node as Element;
  }
  return null;
}

export function directChildren(parent: Element | null | undefined, localName?: string): Element[] {
  if (!parent) return [];
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    if (!localName || el.localName === localName) out.push(el);
  }
  return out;
}

export function attrLocal(el: Element | null | undefined, localName: string): string | null {
  if (!el) return null;
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === localName) return attr.value;
  }
  return null;
}

export function attrRelId(el: Element | null | undefined, localName = "id"): string | null {
  if (!el) return null;
  for (const attr of Array.from(el.attributes)) {
    if (
      attr.localName === localName &&
      (attr.prefix === "r" ||
        attr.name.startsWith("r:") ||
        attr.namespaceURI?.endsWith("/relationships") === true)
    ) {
      return attr.value;
    }
  }
  return null;
}

export function numAttr(el: Element | null | undefined, name: string): number | undefined {
  const raw = attrLocal(el, name);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function boolAttr(el: Element | null | undefined, name: string): boolean | undefined {
  const raw = attrLocal(el, name);
  if (raw === null) return undefined;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  if (raw === "0" || raw.toLowerCase() === "false") return false;
  return undefined;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = parseInt(m[1]!, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${clampByte(r).toString(16).padStart(2, "0")}${clampByte(g)
    .toString(16)
    .padStart(2, "0")}${clampByte(b).toString(16).padStart(2, "0")}`.toUpperCase();
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = clampByte(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, tInput: number) => {
    let t = tInput;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    clampByte(hue2rgb(p, q, h + 1 / 3) * 255),
    clampByte(hue2rgb(p, q, h) * 255),
    clampByte(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

export function isColorDark(cssColor: string | undefined): boolean {
  if (!cssColor) return false;
  const hexMatch = /#([0-9a-f]{6})/i.exec(cssColor);
  const rgb = hexMatch ? hexToRgb(hexMatch[1]!) : null;
  if (!rgb) return false;
  const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return lum < 0.45;
}

function applyColorModifiers(baseHex: string, colorEl: Element): string {
  const rgb0 = hexToRgb(baseHex);
  if (!rgb0) return baseHex;
  let [r, g, b] = rgb0;
  let alpha = 1;

  for (const child of directChildren(colorEl)) {
    const val = numAttr(child, "val");
    if (val === undefined) continue;
    const f = val / 100000;
    switch (child.localName) {
      case "alpha":
        alpha = Math.max(0, Math.min(1, f));
        break;
      case "tint":
        r = r + (255 - r) * (1 - f);
        g = g + (255 - g) * (1 - f);
        b = b + (255 - b) * (1 - f);
        break;
      case "shade":
        r *= f;
        g *= f;
        b *= f;
        break;
      case "lumMod": {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, s, Math.max(0, Math.min(1, l * f)));
        break;
      }
      case "lumOff": {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, s, Math.max(0, Math.min(1, l + f)));
        break;
      }
      case "satMod": {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, Math.max(0, Math.min(1, s * f)), l);
        break;
      }
      case "satOff": {
        const [h, s, l] = rgbToHsl(r, g, b);
        [r, g, b] = hslToRgb(h, Math.max(0, Math.min(1, s + f)), l);
        break;
      }
    }
  }

  if (alpha < 0.995) {
    return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${Number(alpha.toFixed(3))})`;
  }
  return rgbToHex(r, g, b);
}

export function resolveColorNode(
  container: Element | null | undefined,
  theme: ThemeInfo,
  colorMap: Record<string, string>,
  phClr?: string
): string | undefined {
  if (!container) return undefined;
  const srgb = directChild(container, "srgbClr");
  if (srgb) {
    const val = attrLocal(srgb, "val");
    if (val && /^[0-9a-f]{6}$/i.test(val)) return applyColorModifiers(`#${val}`, srgb);
  }
  const scheme = directChild(container, "schemeClr");
  if (scheme) {
    const rawKey = attrLocal(scheme, "val") ?? "";
    let base: string | undefined;
    if (rawKey === "phClr") {
      base = phClr ?? theme.colors.accent1 ?? DEFAULT_THEME_COLORS.accent1;
    } else {
      const mapped = colorMap[rawKey] ?? rawKey;
      base = theme.colors[mapped] ?? theme.colors[rawKey] ?? DEFAULT_THEME_COLORS[mapped];
    }
    if (base) return applyColorModifiers(base, scheme);
  }
  const sys = directChild(container, "sysClr");
  if (sys) {
    const last = attrLocal(sys, "lastClr");
    if (last && /^[0-9a-f]{6}$/i.test(last)) return applyColorModifiers(`#${last}`, sys);
  }
  const prst = directChild(container, "prstClr");
  if (prst) {
    const key = attrLocal(prst, "val") ?? "";
    const hex = PRESET_COLORS[key];
    if (hex) return applyColorModifiers(hex, prst);
  }
  return undefined;
}

export function resolveFontName(raw: string | null | undefined, theme: ThemeInfo): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("+mj")) return theme.majorFont;
  if (raw.startsWith("+mn")) return theme.minorFont;
  return raw;
}

function detectImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return null;
}

export async function loadImageDataUrl(
  zip: JSZip,
  mediaPath: string,
  budget: ImageBudget
): Promise<string | undefined> {
  const key = mediaPath.toLowerCase();
  if (budget.cache.has(key)) return budget.cache.get(key) ?? undefined;
  const entry = findZipEntry(zip, mediaPath);
  if (!entry) {
    budget.cache.set(key, null);
    return undefined;
  }
  try {
    const buf = await readBoundedZipBuffer(entry, undefined, MAX_IMAGE_BYTES);
    const mime = detectImageMime(buf);
    if (!mime || budget.totalBytes + buf.length > MAX_DECK_IMAGE_BYTES) {
      budget.cache.set(key, null);
      return undefined;
    }
    budget.totalBytes += buf.length;
    const url = `data:${mime};base64,${buf.toString("base64")}`;
    budget.cache.set(key, url);
    return url;
  } catch {
    budget.cache.set(key, null);
    return undefined;
  }
}

export async function readPartRelations(
  zip: JSZip,
  partPath: string,
  tracker: ZipByteTracker
): Promise<Map<string, { target: string; type: string }>> {
  const dir = posix.dirname(partPath);
  const relsPath = posix.join(dir, "_rels", `${posix.basename(partPath)}.rels`);
  const relsEntry = findZipEntry(zip, relsPath);
  const map = new Map<string, { target: string; type: string }>();
  if (!relsEntry) return map;
  const root = parseXmlDoc(await readBoundedZipText(relsEntry, tracker));
  if (!root) return map;
  for (const rel of elementsByLocal(root, "Relationship")) {
    const id = attrLocal(rel, "Id");
    const target = attrLocal(rel, "Target");
    const type = attrLocal(rel, "Type") ?? "";
    const mode = attrLocal(rel, "TargetMode");
    if (!id || !target || mode === "External") continue;
    const normalized = normalizePptxPartPath(target, dir === "." ? "" : dir);
    if (normalized) map.set(id, { target: normalized, type });
  }
  return map;
}

export function parseColorMap(
  el: Element | null | undefined,
  base: Record<string, string>
): Record<string, string> {
  if (!el) return { ...base };
  const next = { ...base };
  for (const key of Object.keys(DEFAULT_COLOR_MAP)) {
    const val = attrLocal(el, key);
    if (val) next[key] = val;
  }
  return next;
}

export function parseColorMapOverride(root: Element, base: Record<string, string>): Record<string, string> {
  const ovr = directChild(root, "clrMapOvr");
  if (!ovr) return base;
  const mapping = directChild(ovr, "overrideClrMapping");
  return mapping ? parseColorMap(mapping, base) : base;
}

export async function parseTheme(
  zip: JSZip,
  themePath: string | undefined,
  tracker: ZipByteTracker
): Promise<ThemeInfo> {
  const colors: Record<string, string> = { ...DEFAULT_THEME_COLORS };
  let majorFont: string | undefined;
  let minorFont: string | undefined;
  if (!themePath) return { colors };
  const entry = findZipEntry(zip, themePath);
  if (!entry) return { colors };
  const root = parseXmlDoc(await readBoundedZipText(entry, tracker));
  if (!root) return { colors };

  const clrScheme = elementsByLocal(root, "clrScheme")[0];
  if (clrScheme) {
    for (const slot of directChildren(clrScheme)) {
      const srgb = directChild(slot, "srgbClr");
      const sys = directChild(slot, "sysClr");
      const hex = attrLocal(srgb, "val") ?? attrLocal(sys, "lastClr");
      if (hex && /^[0-9a-f]{6}$/i.test(hex)) colors[slot.localName] = `#${hex.toUpperCase()}`;
    }
  }
  const fontScheme = elementsByLocal(root, "fontScheme")[0];
  if (fontScheme) {
    const pickFont = (parent: Element | null) => {
      const ea = attrLocal(directChild(parent, "ea"), "typeface");
      const latin = attrLocal(directChild(parent, "latin"), "typeface");
      return [ea, latin].filter((f) => f && f.trim()).join(", ") || undefined;
    };
    majorFont = pickFont(directChild(fontScheme, "majorFont"));
    minorFont = pickFont(directChild(fontScheme, "minorFont"));
  }
  return { colors, majorFont, minorFont };
}

export async function resolveFill(
  container: Element | null | undefined,
  theme: ThemeInfo,
  colorMap: Record<string, string>,
  rels: Map<string, { target: string; type: string }>,
  zip: JSZip,
  budget: ImageBudget,
  phClr?: string
): Promise<{ fill?: string; imageDataUrl?: string; explicitNone?: boolean }> {
  if (!container) return {};
  if (directChild(container, "noFill")) return { explicitNone: true };

  const solid = directChild(container, "solidFill");
  if (solid) {
    const color = resolveColorNode(solid, theme, colorMap, phClr);
    if (color) return { fill: color };
  }

  const grad = directChild(container, "gradFill");
  if (grad) {
    const stops: Array<{ pos: number; color: string }> = [];
    for (const gs of directChildren(directChild(grad, "gsLst"), "gs")) {
      const posRaw = numAttr(gs, "pos") ?? 0;
      const color = resolveColorNode(gs, theme, colorMap, phClr);
      if (color) stops.push({ pos: Math.max(0, Math.min(100, posRaw / 1000)), color });
    }
    if (stops.length >= 2) {
      stops.sort((a, b) => a.pos - b.pos);
      const ang = numAttr(directChild(grad, "lin"), "ang") ?? 0;
      const cssDeg = Math.round((((ang / 60000 + 90) % 360) + 360) % 360);
      return {
        fill: `linear-gradient(${cssDeg}deg, ${stops.map((s) => `${s.color} ${Math.round(s.pos)}%`).join(", ")})`,
      };
    }
    if (stops.length === 1) return { fill: stops[0]!.color };
  }

  const blipFill = directChild(container, "blipFill");
  if (blipFill) {
    const embedId = attrLocal(directChild(blipFill, "blip"), "embed");
    const rel = embedId ? rels.get(embedId) : undefined;
    if (rel) {
      const imageDataUrl = await loadImageDataUrl(zip, rel.target, budget);
      if (imageDataUrl) return { imageDataUrl };
    }
  }
  return {};
}

export async function parseBackground(
  cSld: Element | null,
  theme: ThemeInfo,
  colorMap: Record<string, string>,
  rels: Map<string, { target: string; type: string }>,
  zip: JSZip,
  budget: ImageBudget
): Promise<{ background?: string; backgroundImageDataUrl?: string }> {
  const bg = directChild(cSld, "bg");
  if (!bg) return {};
  const bgPr = directChild(bg, "bgPr");
  if (bgPr) {
    const resolved = await resolveFill(bgPr, theme, colorMap, rels, zip, budget);
    return { background: resolved.fill, backgroundImageDataUrl: resolved.imageDataUrl };
  }
  const bgRef = directChild(bg, "bgRef");
  if (bgRef) {
    const color = resolveColorNode(bgRef, theme, colorMap);
    if (color) return { background: color };
  }
  return {};
}

export function parseLineStyle(
  spPr: Element | null,
  styleEl: Element | null,
  theme: ThemeInfo,
  colorMap: Record<string, string>
): { borderColor?: string; borderWidthPt?: number } {
  const ln = directChild(spPr, "ln");
  if (ln) {
    if (directChild(ln, "noFill")) return {};
    const color = resolveColorNode(directChild(ln, "solidFill"), theme, colorMap);
    const wRaw = numAttr(ln, "w");
    const borderWidthPt = wRaw
      ? Math.max(0.5, Math.round((wRaw / EMU_PER_PT) * 10) / 10)
      : color
        ? 1
        : undefined;
    if (color) return { borderColor: color, borderWidthPt };
  }
  const lnRef = directChild(styleEl, "lnRef");
  if (lnRef && (numAttr(lnRef, "idx") ?? 0) > 0) {
    const color = resolveColorNode(lnRef, theme, colorMap);
    if (color) return { borderColor: color, borderWidthPt: 1 };
  }
  return {};
}
