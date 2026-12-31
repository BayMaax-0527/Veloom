import type {
  PdfRegionRect,
  PptParagraphPreview,
  PptTableCellPreview,
  PptTextRunPreview,
} from "@veloom/shared";
import {
  attrLocal,
  boolAttr,
  DEFAULT_THEME_COLORS,
  directChild,
  directChildren,
  EMU_PER_PT,
  isColorDark,
  numAttr,
  resolveColorNode,
  resolveFontName,
  type ThemeInfo,
} from "./PptxXmlColor.js";

export interface TextStyleDefaults {
  lineSpacing?: { pt: number } | { ratio: number };
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  color?: string;
  align?: "left" | "center" | "right" | "justify";
  fontFamily?: string;
}

export interface PlaceholderTemplate {
  box?: PdfRegionRect;
  verticalAlign?: "top" | "middle" | "bottom";
  paddingPt?: [number, number, number, number];
  fill?: string;
  borderColor?: string;
  borderWidthPt?: number;
  levelStyles: Map<number, TextStyleDefaults>;
}

export interface GroupTransform {
  x: number;
  y: number;
  sx: number;
  sy: number;
}

export function parseAlign(
  raw: string | null | undefined
): "left" | "center" | "right" | "justify" | undefined {
  switch (raw) {
    case "l":
      return "left";
    case "ctr":
      return "center";
    case "r":
      return "right";
    case "just":
    case "dist":
      return "justify";
    default:
      return undefined;
  }
}

export function parseVAlign(raw: string | null | undefined): "top" | "middle" | "bottom" | undefined {
  switch (raw) {
    case "t":
      return "top";
    case "ctr":
      return "middle";
    case "b":
      return "bottom";
    default:
      return undefined;
  }
}

export function parseXfrm(
  xfrm: Element | null | undefined,
  slideW: number,
  slideH: number,
  group?: GroupTransform
): { box?: PdfRegionRect; rotation?: number } {
  if (!xfrm || slideW <= 0 || slideH <= 0) return {};
  const off = directChild(xfrm, "off");
  const ext = directChild(xfrm, "ext");
  const xRaw = numAttr(off, "x");
  const yRaw = numAttr(off, "y");
  const cxRaw = numAttr(ext, "cx");
  const cyRaw = numAttr(ext, "cy");
  if (xRaw === undefined || yRaw === undefined || cxRaw === undefined || cyRaw === undefined) return {};

  const gx = group ? group.x + xRaw * group.sx : xRaw;
  const gy = group ? group.y + yRaw * group.sy : yRaw;
  const gw = group ? cxRaw * group.sx : cxRaw;
  const gh = group ? cyRaw * group.sy : cyRaw;

  const x = gx / slideW;
  const y = gy / slideH;
  const w = Math.max(0, gw / slideW);
  const h = Math.max(0, gh / slideH);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return {};

  const rotRaw = numAttr(xfrm, "rot");
  const rotation = rotRaw ? Math.round((rotRaw / 60000) * 10) / 10 : undefined;
  return { box: { x, y, w, h }, rotation };
}

export function composeGroupTransform(
  xfrm: Element | null | undefined,
  parent?: GroupTransform
): GroupTransform | undefined {
  if (!xfrm) return parent;
  const off = directChild(xfrm, "off");
  const ext = directChild(xfrm, "ext");
  const chOff = directChild(xfrm, "chOff");
  const chExt = directChild(xfrm, "chExt");
  const ox = numAttr(off, "x") ?? 0;
  const oy = numAttr(off, "y") ?? 0;
  const cx = numAttr(ext, "cx") ?? 0;
  const cy = numAttr(ext, "cy") ?? 0;
  const chx = numAttr(chOff, "x") ?? ox;
  const chy = numAttr(chOff, "y") ?? oy;
  const chcx = numAttr(chExt, "cx") ?? cx;
  const chcy = numAttr(chExt, "cy") ?? cy;

  const lsx = chcx > 0 && cx > 0 ? cx / chcx : 1;
  const lsy = chcy > 0 && cy > 0 ? cy / chcy : 1;
  const lx = ox - chx * lsx;
  const ly = oy - chy * lsy;

  if (!parent) return { x: lx, y: ly, sx: lsx, sy: lsy };
  return {
    x: parent.x + lx * parent.sx,
    y: parent.y + ly * parent.sy,
    sx: parent.sx * lsx,
    sy: parent.sy * lsy,
  };
}

function parseLevelStyle(
  pPr: Element | null | undefined,
  theme: ThemeInfo,
  colorMap: Record<string, string>
): TextStyleDefaults {
  if (!pPr) return {};
  const defRPr = directChild(pPr, "defRPr");
  const szRaw = numAttr(defRPr, "sz");
  const color = resolveColorNode(directChild(defRPr, "solidFill"), theme, colorMap);
  const latin = attrLocal(directChild(defRPr, "latin"), "typeface");
  const ea = attrLocal(directChild(defRPr, "ea"), "typeface");
  const spacing = directChild(pPr, "lnSpc");
  const points = numAttr(directChild(spacing, "spcPts"), "val");
  const percent = numAttr(directChild(spacing, "spcPct"), "val");
  return {
    lineSpacing:
      points != null ? { pt: points / 100 } : percent != null ? { ratio: percent / 100000 } : undefined,
    align: parseAlign(attrLocal(pPr, "algn")),
    fontSizePt: szRaw ? Math.round((szRaw / 100) * 10) / 10 : undefined,
    bold: boolAttr(defRPr, "b"),
    italic: boolAttr(defRPr, "i"),
    color,
    fontFamily: resolveFontName(ea || latin, theme),
  };
}

export function parseListStyles(
  listEl: Element | null | undefined,
  theme: ThemeInfo,
  colorMap: Record<string, string>
): Map<number, TextStyleDefaults> {
  const map = new Map<number, TextStyleDefaults>();
  if (!listEl) return map;
  const defPPr = directChild(listEl, "defPPr");
  if (defPPr) map.set(-1, parseLevelStyle(defPPr, theme, colorMap));
  for (let lvl = 1; lvl <= 9; lvl += 1) {
    const el = directChild(listEl, `lvl${lvl}pPr`);
    if (el) map.set(lvl - 1, parseLevelStyle(el, theme, colorMap));
  }
  return map;
}

function mergeStyleDefaults(...layers: Array<TextStyleDefaults | undefined>): TextStyleDefaults {
  const out: TextStyleDefaults = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.fontSizePt !== undefined) out.fontSizePt = layer.fontSizePt;
    if (layer.bold !== undefined) out.bold = layer.bold;
    if (layer.italic !== undefined) out.italic = layer.italic;
    if (layer.color !== undefined) out.color = layer.color;
    if (layer.align !== undefined) out.align = layer.align;
    if (layer.fontFamily !== undefined) out.fontFamily = layer.fontFamily;
    if (layer.lineSpacing) out.lineSpacing = layer.lineSpacing;
  }
  return out;
}

export function getPlaceholderKey(ph: Element | null): { type: string; idx: string; key: string } | null {
  if (!ph) return null;
  const type = attrLocal(ph, "type") ?? "body";
  const idx = attrLocal(ph, "idx") ?? "";
  return { type, idx, key: `${type}:${idx}` };
}

export function lookupPlaceholder(
  placeholders: Map<string, PlaceholderTemplate>,
  ph: { type: string; idx: string; key: string } | null
): PlaceholderTemplate | undefined {
  if (!ph) return undefined;
  return (
    placeholders.get(ph.key) ??
    placeholders.get(`${ph.type}:`) ??
    (ph.type === "ctrTitle" ? placeholders.get("title:") : undefined) ??
    (ph.type === "subTitle" ? placeholders.get("body:") : undefined) ??
    (ph.idx ? placeholders.get(`body:${ph.idx}`) : undefined)
  );
}

export function parsePaddingPt(bodyPr: Element | null): [number, number, number, number] | undefined {
  if (!bodyPr) return undefined;
  const t = numAttr(bodyPr, "tIns");
  const r = numAttr(bodyPr, "rIns");
  const b = numAttr(bodyPr, "bIns");
  const l = numAttr(bodyPr, "lIns");
  if (t === undefined && r === undefined && b === undefined && l === undefined) return undefined;
  const toPt = (v: number | undefined, def: number) =>
    Math.round((v !== undefined ? v / EMU_PER_PT : def) * 10) / 10;
  return [toPt(t, 3.6), toPt(r, 7.2), toPt(b, 3.6), toPt(l, 7.2)];
}

export function parseShapeKind(
  spPr: Element | null,
  isConnector: boolean
): "rect" | "roundRect" | "ellipse" | "line" {
  if (isConnector) return "line";
  const prst = attrLocal(directChild(spPr, "prstGeom"), "prst") ?? "";
  if (prst === "ellipse" || prst === "oval") return "ellipse";
  if (/round|snip|pill|plaque/i.test(prst)) return "roundRect";
  if (prst === "line" || /connector/i.test(prst)) return "line";
  return "rect";
}

export function parseParagraphs(
  txBody: Element | null,
  theme: ThemeInfo,
  colorMap: Record<string, string>,
  fallbackLayers: Array<Map<number, TextStyleDefaults> | undefined>,
  styleFontColor: string | undefined,
  defaultFontSizePt: number,
  fallbackTextColor: string,
  snapshot = false
): {
  paragraphs: PptParagraphPreview[];
  plainText: string;
  firstAlign?: "left" | "center" | "right" | "justify";
} {
  if (!txBody) return { paragraphs: [], plainText: "" };
  const shapeLstStyles = parseListStyles(directChild(txBody, "lstStyle"), theme, colorMap);
  const paragraphs: PptParagraphPreview[] = [];
  const plainLines: string[] = [];
  let autoNumIndex = 0;

  for (const pEl of directChildren(txBody, "p")) {
    const pPr = directChild(pEl, "pPr");
    const lvl = numAttr(pPr, "lvl") ?? 0;
    const inherited = mergeStyleDefaults(
      ...fallbackLayers.flatMap((m) => [m?.get(-1), m?.get(lvl)]),
      shapeLstStyles.get(-1),
      shapeLstStyles.get(lvl),
      styleFontColor ? { color: styleFontColor } : undefined
    );
    const pStyle = mergeStyleDefaults(inherited, parseLevelStyle(pPr, theme, colorMap));
    const align = parseAlign(attrLocal(pPr, "algn")) ?? pStyle.align;

    let bullet: string | undefined;
    if (!directChild(pPr, "buNone")) {
      const buChar = directChild(pPr, "buChar");
      const buAuto = directChild(pPr, "buAutoNum");
      if (buChar) {
        bullet = attrLocal(buChar, "char") ?? "•";
        autoNumIndex = 0;
      } else if (buAuto) {
        autoNumIndex += 1;
        bullet = `${autoNumIndex}.`;
      } else {
        autoNumIndex = 0;
      }
    } else {
      autoNumIndex = 0;
    }

    const spcBefPt = numAttr(directChild(directChild(pPr, "spcBef"), "spcPts"), "val");
    const spcAftPt = numAttr(directChild(directChild(pPr, "spcAft"), "spcPts"), "val");
    const lnSpcPct = numAttr(directChild(directChild(pPr, "lnSpc"), "spcPct"), "val");

    const runs: PptTextRunPreview[] = [];
    const lineParts: string[] = [];

    for (const child of directChildren(pEl)) {
      if (child.localName === "r" || child.localName === "fld") {
        const text = directChild(child, "t")?.textContent ?? "";
        if (!text) continue;
        lineParts.push(text);
        const rPr = directChild(child, "rPr");
        const szRaw = numAttr(rPr, "sz");
        const runColor = resolveColorNode(directChild(rPr, "solidFill"), theme, colorMap);
        const latin = attrLocal(directChild(rPr, "latin"), "typeface");
        const ea = attrLocal(directChild(rPr, "ea"), "typeface");
        const uAttr = attrLocal(rPr, "u");
        const strikeAttr = attrLocal(rPr, "strike");
        runs.push({
          text,
          fontSizePt: szRaw ? Math.round((szRaw / 100) * 10) / 10 : (pStyle.fontSizePt ?? defaultFontSizePt),
          bold: boolAttr(rPr, "b") ?? pStyle.bold,
          italic: boolAttr(rPr, "i") ?? pStyle.italic,
          underline: uAttr && uAttr !== "none" ? true : undefined,
          strike: strikeAttr && strikeAttr !== "noStrike" ? true : undefined,
          color: runColor ?? pStyle.color ?? fallbackTextColor,
          fontFamily: resolveFontName(ea || latin, theme) ?? pStyle.fontFamily,
        });
      } else if (child.localName === "br") {
        lineParts.push("\n");
        runs.push({ text: "\n" });
      }
    }

    const joined = lineParts.join("").trim();
    if (!joined && !snapshot) continue;
    if (!runs.length && snapshot) {
      const sz = numAttr(directChild(pEl, "endParaRPr"), "sz");
      runs.push({ text: "", fontSizePt: sz ? sz / 100 : (pStyle.fontSizePt ?? defaultFontSizePt) });
    }
    plainLines.push(joined);
    paragraphs.push({
      align,
      bullet,
      level: lvl > 0 ? lvl : undefined,
      spaceBeforePt: spcBefPt ? Math.round((spcBefPt / 100) * 10) / 10 : undefined,
      spaceAfterPt: spcAftPt ? Math.round((spcAftPt / 100) * 10) / 10 : undefined,
      lineHeight:
        snapshot && pStyle.lineSpacing && "ratio" in pStyle.lineSpacing
          ? pStyle.lineSpacing.ratio
          : lnSpcPct
            ? Math.max(1, Math.min(2.5, Math.round((lnSpcPct / 100000) * 100) / 100))
            : undefined,
      ...(snapshot && pStyle.lineSpacing && "pt" in pStyle.lineSpacing
        ? { lineHeightPt: pStyle.lineSpacing.pt }
        : {}),
      runs,
    });
  }

  return {
    paragraphs,
    plainText: plainLines.join("\n"),
    firstAlign: paragraphs[0]?.align,
  };
}

export function parseTable(
  tbl: Element,
  theme: ThemeInfo,
  colorMap: Record<string, string>,
  fallbackTextColor: string
): { rows: string[][]; styledRows: PptTableCellPreview[][]; colWidths?: number[] } {
  const tblPr = directChild(tbl, "tblPr");
  const firstRowStyled = boolAttr(tblPr, "firstRow") ?? true;
  const bandRowStyled = boolAttr(tblPr, "bandRow") ?? true;

  const gridCols = directChildren(directChild(tbl, "tblGrid"), "gridCol")
    .map((c) => numAttr(c, "w") ?? 0)
    .filter((w) => w > 0);
  const totalGridW = gridCols.reduce((sum, w) => sum + w, 0);
  const colWidths =
    totalGridW > 0 ? gridCols.map((w) => Math.round((w / totalGridW) * 1000) / 10) : undefined;

  const rows: string[][] = [];
  const styledRows: PptTableCellPreview[][] = [];
  const headerAccent = theme.colors[colorMap.accent1 ?? "accent1"] ?? DEFAULT_THEME_COLORS.accent1;
  const bandBg = theme.colors[colorMap.bg2 ?? "lt2"] ?? DEFAULT_THEME_COLORS.lt2;

  const trList = directChildren(tbl, "tr");
  for (let rIdx = 0; rIdx < trList.length; rIdx += 1) {
    const tr = trList[rIdx]!;
    const plainRow: string[] = [];
    const styledRow: PptTableCellPreview[] = [];

    const tcList = directChildren(tr, "tc");
    for (let tcIdx = 0; tcIdx < tcList.length; tcIdx += 1) {
      const tc = tcList[tcIdx]!;
      const hMerge = boolAttr(tc, "hMerge");
      const vMerge = boolAttr(tc, "vMerge");
      const txBody = directChild(tc, "txBody");
      const tcPr = directChild(tc, "tcPr");
      const explicitFill = resolveColorNode(directChild(tcPr, "solidFill"), theme, colorMap);

      let fill = explicitFill;
      if (!fill && firstRowStyled && rIdx === 0) fill = headerAccent;
      else if (!fill && bandRowStyled && rIdx > 0 && rIdx % 2 === 1) fill = bandBg;

      const cellFallbackColor = fill ? (isColorDark(fill) ? "#FFFFFF" : "#111827") : fallbackTextColor;
      const parsed = parseParagraphs(txBody, theme, colorMap, [], undefined, 13, cellFallbackColor);
      plainRow.push(parsed.plainText);
      if (hMerge || vMerge) continue;

      const firstRun = parsed.paragraphs[0]?.runs[0];
      const gridSpan = numAttr(tc, "gridSpan");
      const rowSpan = numAttr(tc, "rowSpan");
      const align = parsed.firstAlign === "justify" ? "left" : parsed.firstAlign;
      styledRow.push({
        text: parsed.plainText,
        colIndex: tcIdx,
        colSpan: gridSpan && gridSpan > 1 ? gridSpan : undefined,
        rowSpan: rowSpan && rowSpan > 1 ? rowSpan : undefined,
        fill,
        color: firstRun?.color ?? cellFallbackColor,
        bold: firstRun?.bold ?? (rIdx === 0 && firstRowStyled ? true : undefined),
        align,
        fontSizePt: firstRun?.fontSizePt,
      });
    }

    if (plainRow.length > 0) {
      rows.push(plainRow);
      styledRows.push(styledRow);
    }
  }
  return { rows, styledRows, colWidths };
}
