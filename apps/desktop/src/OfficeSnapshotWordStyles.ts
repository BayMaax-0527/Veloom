import { fontCss } from "./OfficeSnapshotPageHtml.js";
import { attrLocal, boolAttr, directChild as child, directChildren, numAttr } from "./PptxXmlColor.js";

type Props = (name: string) => Element | null;

export const val = (el: Element | null | undefined) => attrLocal(el, "val");
export const amount = (el: Element | null | undefined) => numAttr(el, "val");
export const on = (el: Element | null | undefined) =>
  Boolean(el && (boolAttr(el, "val") ?? val(el) !== "off"));
export const rgb = (color: string | null | undefined) =>
  color && /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : undefined;

function properties(layers: (Element | null)[]): Props {
  return (name) => {
    let merged: Element | null = null;
    for (const layer of layers) {
      const option = child(layer, name);
      if (!option) continue;
      // A child style may define just before, or just the hanging indent.
      if (!["spacing", "ind", "rFonts", "numPr"].includes(name)) return option;
      if (!merged) {
        merged = option;
        continue;
      }
      const result = merged.cloneNode(true) as Element;
      for (const attribute of Array.from(option.attributes)) {
        const key = attribute.localName;
        if (attrLocal(result, key) != null) continue;
        if (
          name === "ind" &&
          ((key === "firstLine" && attrLocal(result, "hanging") != null) ||
            (key === "hanging" && attrLocal(result, "firstLine") != null))
        )
          continue;
        result.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
      }
      if (name === "numPr")
        for (const node of directChildren(option))
          if (!child(result, node.localName)) result.appendChild(node.cloneNode(true));
      merged = result;
    }
    return merged;
  };
}

function runStyle(prop: Props) {
  const fonts = prop("rFonts");
  const family = [attrLocal(fonts, "ascii") ?? attrLocal(fonts, "hAnsi"), attrLocal(fonts, "eastAsia")]
    .filter(Boolean)
    .join(",");
  const size = amount(prop("sz")) ?? amount(prop("szCs"));
  const color = rgb(val(prop("color")));
  const bg = rgb(attrLocal(prop("shd"), "fill"));
  const highlight = val(prop("highlight"));
  const u = prop("u");
  const strike = prop("strike") ?? prop("dstrike");
  const decoration = [u && val(u) !== "none" && "underline", on(strike) && "line-through"]
    .filter(Boolean)
    .join(" ");
  const vertical = val(prop("vertAlign"));
  const tracking = amount(prop("spacing"));
  return [
    fontCss(family),
    size && `font-size:${size / 2}pt;`,
    prop("b") && `font-weight:${on(prop("b")) ? "bold" : "normal"};`,
    prop("i") && `font-style:${on(prop("i")) ? "italic" : "normal"};`,
    color && `color:${color};`,
    bg && `background-color:${bg};`,
    highlight && /^[a-z]+$/i.test(highlight) && `background-color:${highlight};`,
    decoration && `text-decoration:${decoration};`,
    vertical === "superscript" && "vertical-align:super;font-size:smaller;",
    vertical === "subscript" && "vertical-align:sub;font-size:smaller;",
    on(prop("caps")) && "text-transform:uppercase;",
    on(prop("smallCaps")) && "font-variant:small-caps;",
    tracking && `letter-spacing:${tracking / 20}pt;`,
    on(prop("vanish")) && "display:none;",
  ]
    .filter(Boolean)
    .join("");
}

function alignment(jc: string | null) {
  switch (jc) {
    case "both":
    case "distribute":
      return "justify";
    case "left":
    case "right":
    case "center":
    case "start":
    case "end":
      return jc;
    default:
      return "start";
  }
}

function paragraphStyle(prop: Props) {
  const spacing = prop("spacing");
  const line = numAttr(spacing, "line");
  const rule = attrLocal(spacing, "lineRule");
  const before = (numAttr(spacing, "before") ?? 0) / 20;
  const after = (numAttr(spacing, "after") ?? 0) / 20;
  const ind = prop("ind");
  const left = (numAttr(ind, "start") ?? numAttr(ind, "left") ?? 0) / 20;
  const right = (numAttr(ind, "end") ?? numAttr(ind, "right") ?? 0) / 20;
  const indent = ((numAttr(ind, "firstLine") ?? 0) - (numAttr(ind, "hanging") ?? 0)) / 20;
  const fill = rgb(attrLocal(prop("shd"), "fill"));
  const widow = prop("widowControl");
  return [
    `margin:${before}pt ${right}pt ${after}pt ${left}pt;`,
    `text-indent:${indent}pt;text-align:${alignment(val(prop("jc")))};`,
    // Word auto line spacing uses 240ths of the single-line font box, not twips.
    line && `line-height:${rule === "exact" || rule === "atLeast" ? `${line / 20}pt` : (line / 240) * 1.2};`,
    fill && `background-color:${fill};`,
    on(prop("bidi")) && "direction:rtl;",
    on(prop("keepLines")) && "break-inside:avoid;",
    on(prop("keepNext")) && "break-after:avoid-column;",
    widow && !on(widow) && "orphans:1;widows:1;",
  ]
    .filter(Boolean)
    .join("");
}

// Direct formatting wins over character style, paragraph style, and document defaults.
export function wordStyles(styles: Element | null) {
  const byId = new Map<string, Element>();
  let normal = "";
  for (const style of directChildren(styles, "style")) {
    const id = attrLocal(style, "styleId");
    if (!id) continue;
    byId.set(id, style);
    if (attrLocal(style, "type") === "paragraph" && boolAttr(style, "default")) normal = id;
  }
  const defaults = child(styles, "docDefaults");
  const defaultP = child(child(defaults, "pPrDefault"), "pPr");
  const defaultR = child(child(defaults, "rPrDefault"), "rPr");
  function chain(first: string | null) {
    const result: Element[] = [];
    let current = byId.get(first ?? "");
    while (current && !result.includes(current)) {
      result.push(current);
      current = byId.get(val(child(current, "basedOn")) ?? "");
    }
    return result;
  }
  return (p: Element) => {
    const pPr = child(p, "pPr");
    const base = chain(val(child(pPr, "pStyle")) ?? normal);
    const props = properties([pPr, ...base.map((style) => child(style, "pPr")), defaultP]);
    // For fixed spacing the paragraph's line box owns the exact advance. Otherwise
    // a second strut from a run with different font metrics can add a pixel per line.
    const rule = attrLocal(props("spacing"), "lineRule");
    const advance = rule === "exact" ? "line-height:0;" : rule === "atLeast" ? "line-height:normal;" : "";
    const runBase = [...base.map((style) => child(style, "rPr")), defaultR];
    return {
      pageBreak: on(props("pageBreakBefore")),
      numbering: props("numPr"),
      css: paragraphStyle(props) + runStyle(properties([child(pPr, "rPr"), ...runBase])),
      run: (r: Element) => {
        const rPr = child(r, "rPr");
        const rStyles = chain(val(child(rPr, "rStyle")));
        return (
          runStyle(properties([rPr, ...rStyles.map((style) => child(style, "rPr")), ...runBase])) + advance
        );
      },
    };
  };
}

function ordinalText(n: number, format: string | null, warn: (detail: string) => void): string {
  if (!format || format === "decimal") return String(n);
  if (format === "decimalZero") return String(n).padStart(2, "0");
  if (n > 0 && n <= 3999 && (format === "upperRoman" || format === "lowerRoman")) {
    let text = "";
    for (const [value, glyph] of [
      [1000, "M"],
      [900, "CM"],
      [500, "D"],
      [400, "CD"],
      [100, "C"],
      [90, "XC"],
      [50, "L"],
      [40, "XL"],
      [10, "X"],
      [9, "IX"],
      [5, "V"],
      [4, "IV"],
      [1, "I"],
    ] as const) {
      while (n >= value) {
        text += glyph;
        n -= value;
      }
    }
    return format === "upperRoman" ? text : text.toLowerCase();
  }
  if (n > 0 && n <= 26 * 26 && (format === "upperLetter" || format === "lowerLetter")) {
    const letter = String.fromCharCode((format === "upperLetter" ? 65 : 97) + ((n - 1) % 26));
    return letter.repeat(Math.ceil(n / 26));
  }
  if (
    n > 0 &&
    n < 10000 &&
    ["chineseCounting", "chineseCountingThousand", "chineseLegalSimplified"].includes(format)
  ) {
    const legal = format === "chineseLegalSimplified";
    const digits = legal ? "零壹贰叁肆伍陆柒捌玖" : "零一二三四五六七八九";
    const units = legal ? "仟佰拾" : "千百十";
    let text = "";
    let zero = false;
    for (const [i, digit] of [...String(n).padStart(4, "0")].entries()) {
      if (digit === "0") {
        zero = !!text;
        continue;
      }
      if (zero) text += digits[0];
      if (legal || n < 10 || n >= 20 || i !== 2) text += digits[Number(digit)];
      text += units[i] ?? "";
      zero = false;
    }
    return text;
  }
  warn(format);
  return String(n);
}

export function wordNumbering(numbering: Element | null, warn?: (message: string) => void) {
  const definitions = new Map(
    directChildren(numbering, "abstractNum").map((item) => [attrLocal(item, "abstractNumId"), item])
  );
  const lists = new Map(directChildren(numbering, "num").map((item) => [attrLocal(item, "numId"), item]));
  const counters = new Map<string, number[]>();
  return (num: Element | null) => {
    const id = val(child(num, "numId"));
    const depth = amount(child(num, "ilvl")) ?? 0;
    if (!id || id === "0" || depth < 0 || depth > 8 || !Number.isInteger(depth)) return "";
    const list = lists.get(id);
    const def = definitions.get(val(child(list, "abstractNumId")));
    const overrideFor = (index: number) =>
      directChildren(list, "lvlOverride").find((item) => numAttr(item, "ilvl") === index);
    const levelFor = (index: number) =>
      child(overrideFor(index), "lvl") ??
      directChildren(def, "lvl").find((item) => numAttr(item, "ilvl") === index);
    const level = levelFor(depth);
    const format = val(child(level, "numFmt"));
    const pattern = val(child(level, "lvlText"));
    if (format === "none") return "";
    if (format === "bullet") return (pattern && !/[\uE000-\uF8FF]/.test(pattern) ? pattern : "•") + " ";
    const start = (index: number) =>
      amount(child(overrideFor(index), "startOverride")) ?? amount(child(levelFor(index), "start")) ?? 1;
    const count = counters.get(id) ?? [];
    for (let i = depth + 1; i < count.length; i++) {
      if ((amount(child(levelFor(i), "lvlRestart")) ?? i) > depth) delete count[i];
    }
    count[depth] = (count[depth] ?? start(depth) - 1) + 1;
    counters.set(id, count);
    if (!level) warn?.("编号 " + id + " 缺少第 " + (depth + 1) + " 级定义，按十进制显示。");
    return (
      (pattern ?? `%${depth + 1}.`).replace(/%([1-9])/g, (_match, n) => {
        const index = Number(n) - 1;
        const style = on(child(level, "isLgl")) ? "decimal" : val(child(levelFor(index), "numFmt"));
        return ordinalText(count[index] ?? start(index), style, (fmt) =>
          warn?.("编号 " + id + " 的 " + fmt + " 格式未还原，按十进制显示。")
        );
      }) + " "
    );
  };
}
