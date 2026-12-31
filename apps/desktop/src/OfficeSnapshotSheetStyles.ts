import { chartLabelWidth, escapeSvgXml as esc } from "@veloom/shared/charts/ChartFormat.js";
import { children } from "@veloom/shared/OfficeWorkbookPackage.js";
import { spreadsheetFormats } from "@veloom/shared/SpreadsheetFormats.js";
import {
  attr,
  child,
  defaultTheme,
  descendants,
  flag,
  hex,
  shade,
  type Theme,
  val,
} from "./OfficeSnapshotFormats.js";

const indexedColors = [
  "000000",
  "FFFFFF",
  "FF0000",
  "00FF00",
  "0000FF",
  "FFFF00",
  "FF00FF",
  "00FFFF",
  "000000",
  "FFFFFF",
  "FF0000",
  "00FF00",
  "0000FF",
  "FFFF00",
  "FF00FF",
  "00FFFF",
  "800000",
  "008000",
  "000080",
  "808000",
  "800080",
  "008080",
  "C0C0C0",
  "808080",
];
const on = (e: Element | undefined, key: string) => ["1", "true"].includes(attr(e, key));
const nodes = (parent: Element | undefined, name: string) => (parent ? children(parent, name) : []);
const fontName = (raw: string) => raw.replace(/[^\p{L}\p{N} ._-]/gu, "") || "Calibri";
export interface SheetCell {
  row: number;
  column: number;
  ref: string;
  raw: string | number | null;
  display: string;
  style: ReturnType<ReturnType<typeof sheetStyles>["get"]>;
  missingResult?: boolean;
}
export function sheetStyles(styles?: Element, themeRoot?: Element, date1904 = false) {
  const theme: Theme = { ...defaultTheme };
  const scheme = descendants(themeRoot, "clrScheme")[0];
  if (scheme)
    for (const node of children(scheme)) {
      const color = hex(val(node, "srgbClr")) ?? hex(attr(child(node, "sysClr"), "lastClr"));
      if (color) theme[node.localName] = color;
    }
  const fontSet = descendants(themeRoot, "minorFont")[0];
  const defaultFont = fontName(attr(child(fontSet, "latin"), "typeface", "Calibri"));
  const customColors = descendants(styles, "rgbColor");
  const color = (node?: Element) => {
    if (!node) return;
    const i = Number(attr(node, "indexed", "-1"));
    const key = Object.keys(defaultTheme)[Number(attr(node, "theme", "-1"))];
    const rgb = hex(attr(node, "rgb")) ?? theme[key] ?? hex(attr(customColors[i], "rgb", indexedColors[i]));
    if (!rgb) return;
    const tint = Number(attr(node, "tint"));
    return tint ? shade(rgb, 1 - Math.abs(tint), Math.max(0, tint)) : rgb;
  };
  const fonts = nodes(child(styles, "fonts"), "font");
  const borders = nodes(child(styles, "borders"), "border");
  const fills = nodes(child(styles, "fills"), "fill");
  const codes = { ...spreadsheetFormats };
  for (const fmt of nodes(child(styles, "numFmts"), "numFmt"))
    codes[Number(attr(fmt, "numFmtId"))] = attr(fmt, "formatCode");
  const stylesFor = (xf?: Element) => {
    const font = fonts[Number(attr(xf, "fontId"))];
    const size = (Number(val(font, "sz", "11")) * 4) / 3;
    const family = fontName(val(font, "name", defaultFont));
    const fontCss = `${flag(font, "i") ? "italic " : ""}${flag(font, "b") ? "bold " : ""}${size}px '${family}',Arial,sans-serif`;
    const align = child(xf, "alignment");
    const border = borders[Number(attr(xf, "borderId"))];
    let edges = "";
    for (const side of ["left", "top", "bottom", "right"]) {
      const edge = child(border, side);
      const type = attr(edge, "style");
      if (!type) continue;
      const pixels = ["thick", "double"].includes(type) ? 3 : type.startsWith("medium") ? 2 : 1;
      const style =
        type === "double" ? "double" : /dash/i.test(type) ? "dashed" : type === "dotted" ? "dotted" : "solid";
      edges += `border-${side}:${pixels}px ${style} ${color(child(edge, "color")) ?? "#000"};`;
    }
    const pattern = child(fills[Number(attr(xf, "fillId"))], "patternFill");
    const background =
      attr(pattern, "patternType") === "solid" ? color(child(pattern, "fgColor")) : undefined;
    const fg = color(child(font, "color")) ?? theme.dk1;
    const decorations = [flag(font, "u") ? "underline" : "", flag(font, "strike") ? "line-through" : ""]
      .filter(Boolean)
      .join(" ");
    const rotation = Number(attr(align, "textRotation"));
    return {
      fontCss,
      size,
      fg,
      edges,
      background,
      decorations,
      rotation: rotation > 90 ? 90 - rotation : rotation,
      format: codes[Number(attr(xf, "numFmtId"))] ?? "General",
      horizontal: attr(align, "horizontal"),
      vertical: attr(align, "vertical"),
      indent: Number(attr(align, "indent")) * size,
      shrink: on(align, "shrinkToFit"),
      wrap: on(align, "wrapText"),
    };
  };
  const stylesList = nodes(child(styles, "cellXfs"), "xf").map(stylesFor);
  const standard = stylesList[0] ?? stylesFor();
  const differential = nodes(child(styles, "dxfs"), "dxf").map((dxf) => {
    const fill = child(child(dxf, "fill"), "patternFill");
    const background = color(child(fill, "bgColor")) ?? color(child(fill, "fgColor"));
    const fg = color(child(child(dxf, "font"), "color"));
    return { ...(background ? { background } : {}), ...(fg ? { fg } : {}) };
  });
  return { get: (i: number) => stylesList[i] ?? standard, theme, date1904, differential };
}

export async function makeTextMeasurer() {
  try {
    const { createCanvas } = await import("@napi-rs/canvas");
    const ctx = createCanvas(1, 1).getContext("2d");
    return (text: string, style: SheetCell["style"]) => {
      ctx.font = style.fontCss;
      return ctx.measureText(text).width;
    };
  } catch {
    return (text: string, style: SheetCell["style"]) => chartLabelWidth(text, style.size);
  }
}
export type MeasureText = Awaited<ReturnType<typeof makeTextMeasurer>>;
export function displayCell(
  cell: SheetCell,
  box: { x: number; y: number; w: number; h: number },
  overflow: number,
  measure: MeasureText,
  clipped: string[]
) {
  const { style: s, raw } = cell;
  const { x, y, w, h } = box;
  const numeric = typeof raw === "number";
  const align =
    s.horizontal === "center" || s.horizontal === "centerContinuous"
      ? "center"
      : s.horizontal === "right" || (numeric && (!s.horizontal || s.horizontal === "general"))
        ? "right"
        : "left";
  const vertical = s.vertical === "center" ? "center" : s.vertical === "top" ? "flex-start" : "flex-end";
  let label = cell.display;
  const available = Math.max(0, w - 4 - s.indent);
  const size = measure(label, s);
  let scale = 1;
  let extent = w;
  if (!s.wrap && label && size > available && !s.rotation) {
    if (s.shrink) scale = available / size;
    else if (numeric) {
      if (s.format === "General") {
        for (let digits = 10; digits >= 1; digits--) {
          const option = String(Number(raw.toPrecision(digits)));
          if ((!Number.isInteger(raw) || option === String(raw)) && measure(option, s) <= available) {
            label = option;
            break;
          }
          const scientific = raw.toExponential(digits - 1).toUpperCase();
          if (measure(scientific, s) <= available) {
            label = scientific;
            break;
          }
        }
      }
      if (measure(label, s) > available) {
        label = "#".repeat(Math.max(1, Math.floor(available / Math.max(1, measure("#", s)))));
        clipped.push(cell.ref);
      }
    } else {
      if (align === "left") extent += Math.min(overflow, Math.ceil(size - available));
      if (size > available + extent - w) clipped.push(cell.ref);
    }
  }
  const fg = numeric && raw < 0 && /^\[red\]/i.test(s.format.split(";")[1] ?? "") ? "#FF0000" : s.fg;
  const css = `position:absolute;left:${x}px;top:${y}px;width:${extent}px;height:${h}px;${s.edges}background:${s.background ?? (extent > w ? "white" : "transparent")};font:${s.fontCss};color:${fg};align-items:${vertical};justify-content:${align === "right" ? "flex-end" : align === "left" ? "flex-start" : "center"};text-align:${align};padding-${align === "right" ? "right" : "left"}:${2 + s.indent}px;`;
  const content = `white-space:${s.wrap ? "pre-wrap" : "pre"};overflow-wrap:anywhere;${s.decorations ? "text-decoration:" + s.decorations + ";" : ""}${scale !== 1 ? "font-size:" + s.size * scale + "px;" : ""}${s.rotation ? "transform:rotate(" + -s.rotation + "deg);" : ""}`;
  return `<div class="cell" style="${css}"><span style="${content}">${esc(label)}</span></div>`;
}
