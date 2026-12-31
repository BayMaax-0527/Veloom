import { readBoundedZipText, type ZipByteTracker } from "@veloom/shared/SafeOfficeZip.js";
import { openWordArchive } from "./OfficePreviewWord.js";
import type { SnapshotDocument, SnapshotOptions, SnapshotPage } from "./OfficeSnapshot.js";
import { escapeText, pageChart, pageHtml } from "./OfficeSnapshotPageHtml.js";
import { amount, on, rgb, val, wordNumbering, wordStyles } from "./OfficeSnapshotWordStyles.js";
import {
  attrLocal,
  attrRelId,
  directChild as child,
  directChildren,
  EMU_PER_PX,
  elementsByLocal,
  findZipEntry,
  type ImageBudget,
  loadImageDataUrl,
  numAttr,
  parseXmlDoc,
  readPartRelations,
} from "./PptxXmlColor.js";

type MeasureWidth = typeof import("./IsolatedPdfPrint.js").measureSnapshotWidth;
type Relations = Awaited<ReturnType<typeof readPartRelations>>;

function dimensions(sect: Element | null) {
  const size = child(sect, "pgSz");
  const margin = child(sect, "pgMar");
  const columns = child(sect, "cols");
  // Word gives page sizes and margins in 1/20 pt. A CSS pixel is 15 twips.
  const width = Math.round((numAttr(size, "w") ?? 12240) / 15);
  const height = Math.round((numAttr(size, "h") ?? 15840) / 15);
  const side = (name: string, fallback = 1440) =>
    Math.round(Math.abs(numAttr(margin, name) ?? fallback) / 15);
  const left = side("left") + side("gutter", 0);
  const top = side("top");
  const innerWidth = width - left - side("right");
  const innerHeight = height - top - side("bottom");
  if (innerHeight <= 0 || innerWidth <= 0) throw new Error("Word 页边距超出纸张大小，无法分页。");
  const count = Math.max(1, numAttr(columns, "num") ?? 1);
  const gap = count > 1 ? Math.round((numAttr(columns, "space") ?? 720) / 15) : 0;
  return {
    width,
    height,
    left,
    top,
    innerWidth,
    innerHeight,
    count,
    gap,
    header: side("header", 720),
    footer: side("footer", 720),
  };
}

function borderCss(borders: Element | null) {
  return ["top", "right", "bottom", "left"]
    .map((side) => {
      const rule = child(borders, side);
      if (!rule) return "";
      const kind = val(rule);
      if (kind === "nil" || kind === "none") return `border-${side}:none;`;
      const stroke = kind === "dashed" || kind === "dotted" || kind === "double" ? kind : "solid";
      return `border-${side}:${(numAttr(rule, "sz") ?? 4) / 8}pt ${stroke} ${rgb(attrLocal(rule, "color")) ?? "currentColor"};`;
    })
    .join("");
}

async function tableHtml(tbl: Element, render: (cell: Element) => Promise<string>) {
  const props = child(tbl, "tblPr");
  const size = child(props, "tblW");
  const value = numAttr(size, "w") ?? 0;
  const width =
    value > 0 ? (attrLocal(size, "type") === "pct" ? `${value / 50}%` : `${value / 20}pt`) : "100%";
  const cols = directChildren(child(tbl, "tblGrid"), "gridCol").map((c) => numAttr(c, "w") ?? 0);
  const total = cols.reduce((a, b) => a + b, 0);
  const grid = total ? cols.map((w) => `<col style="width:${(100 * w) / total}%">`).join("") : "";
  const borders = child(props, "tblBorders");
  const tableBorder = borderCss(borders);
  const styleName = val(child(props, "tblStyle"));
  const gridBorder =
    styleName === "TableGrid" || child(borders, "insideH") || child(borders, "insideV")
      ? "border:0.5pt solid currentColor;"
      : "";
  const merged = new Map<number, { span: number }>();
  let headerRows = 0;
  const rows: Array<() => string> = [];
  for (const tr of directChildren(tbl, "tr")) {
    const row = child(tr, "trPr");
    if (headerRows === rows.length && on(child(row, "tblHeader"))) headerRows++;
    const h = amount(child(row, "trHeight"));
    const style =
      (h ? `height:${h / 20}pt;` : "") + (on(child(row, "cantSplit")) ? "break-inside:avoid;" : "");
    let column = 0;
    const cells: Array<() => string> = [];
    for (const cell of directChildren(tr, "tc")) {
      const tc = child(cell, "tcPr");
      const cols = Math.max(1, amount(child(tc, "gridSpan")) ?? 1);
      const v = child(tc, "vMerge");
      const prev = merged.get(column);
      if (v && val(v) !== "restart" && prev) {
        prev.span++;
      } else {
        const state = { span: 1 };
        if (v) merged.set(column, state);
        else merged.delete(column);
        const fill = rgb(attrLocal(child(tc, "shd"), "fill"));
        const align = val(child(tc, "vAlign"));
        const valign = align === "center" ? "middle" : align === "bottom" ? "bottom" : "top";
        const css =
          gridBorder +
          borderCss(child(tc, "tcBorders")) +
          `vertical-align:${valign};background:${fill ?? "transparent"};`;
        const inner = await render(cell);
        cells.push(() => `<td colspan="${cols}" rowspan="${state.span}" style="${css}">${inner}</td>`);
      }
      column += cols;
    }
    rows.push(() => `<tr style="${style}">${cells.map((build) => build()).join("")}</tr>`);
  }
  const content = rows.map((build) => build());
  const head = headerRows
    ? `<thead style="break-inside:avoid">${content.splice(0, headerRows).join("")}</thead>`
    : "";
  return `<table style="width:${width};${tableBorder}"><colgroup>${grid}</colgroup>${head}<tbody>${content.join("")}</tbody></table>`;
}

// Word content controls and hyperlinks wrap paragraphs or runs without changing their order.
function blocks(container: Element): Element[] {
  return directChildren(container).flatMap((n) => {
    if (n.localName === "sdt") {
      const data = child(n, "sdtContent");
      return data ? blocks(data) : [];
    }
    if (n.localName === "ins" || n.localName === "customXml") return blocks(n);
    return n.localName === "p" || n.localName === "tbl" ? [n] : [];
  });
}

function wordSections(body: Element) {
  const sections: Array<{ nodes: Element[]; sect: Element | null }> = [];
  let nodes: Element[] = [];
  for (const n of blocks(body)) {
    nodes.push(n);
    const sect = child(child(n, "pPr"), "sectPr");
    if (sect) {
      sections.push({ nodes, sect });
      nodes = [];
    }
  }
  if (nodes.length || !sections.length) sections.push({ nodes, sect: child(body, "sectPr") });
  return sections;
}

export async function snapshotWord(
  path: string,
  options: SnapshotOptions,
  measure?: MeasureWidth
): Promise<SnapshotDocument> {
  options.signal?.throwIfAborted();
  const { docxZip: zip } = await openWordArchive(path, options.signal);
  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const images: ImageBudget = { totalBytes: 0, cache: new Map() };
  const warnings = new Set<string>();
  async function read(name: string) {
    options.signal?.throwIfAborted();
    const file = findZipEntry(zip, name);
    return file ? await readBoundedZipText(file, tracker) : "";
  }
  const main = "word/document.xml";
  const body = child(parseXmlDoc(await read(main)), "body");
  if (!body) throw new Error("Word 正文部件无效，无法呈现。");
  const rels = await readPartRelations(zip, main, tracker);
  async function related(type: string) {
    const target = [...rels.values()].find((x) => x.type.endsWith("/" + type))?.target;
    const raw = await read(target ?? `word/${type}.xml`);
    return raw ? parseXmlDoc(raw) : null;
  }
  const style = wordStyles(await related("styles"));
  const number = wordNumbering(await related("numbering"), (message) => warnings.add(message));
  const useEvenHeaders = on(child(await related("settings"), "evenAndOddHeaders"));
  if (elementsByLocal(body, "footnoteReference").length || elementsByLocal(body, "endnoteReference").length)
    warnings.add("脚注或尾注未参与分页。");
  if (elementsByLocal(body, "altChunk").length) warnings.add("外嵌文档片段未呈现。");
  async function drawing(node: Element, links: Relations) {
    const extent = elementsByLocal(node, "extent")[0];
    const width = (numAttr(extent, "cx") ?? 0) / EMU_PER_PX;
    const height = (numAttr(extent, "cy") ?? 0) / EMU_PER_PX;
    if (child(node, "anchor")) warnings.add("浮动图形按行内对象呈现，文字环绕位置可能有差异。");
    const chart = elementsByLocal(node, "chart")[0];
    if (chart) {
      const target = links.get(attrRelId(chart) ?? "")?.target;
      if (target && width && height) {
        const result = await pageChart({ zip, tracker, part: target, width, height });
        for (const msg of result.warnings) warnings.add(msg);
        return result.html;
      }
    }
    const blip = elementsByLocal(node, "blip")[0];
    const legacy = elementsByLocal(node, "imagedata")[0];
    const target = links.get((blip ? attrRelId(blip, "embed") : attrRelId(legacy)) ?? "")?.target;
    const src = target && (await loadImageDataUrl(zip, target, images));
    if (!src) {
      warnings.add("有非内嵌或无法解码的图形，未呈现。");
      return "";
    }
    const size = width && height ? `width:${width}px;height:${height}px` : "";
    return `<img src="${src}" style="${size}" alt="">`;
  }

  const pageSeparator = "<!--page-break-->";
  async function paragraph(node: Element, links: Relations, multipleColumns: boolean) {
    const fmt = style(node);
    const pieces = [escapeText(number(fmt.numbering))];
    const pageStarts = new Set<number>();
    if (fmt.pageBreak) pageStarts.add(0);
    let field = "";
    let value = false;
    const write = (markup: string) => {
      pieces[pieces.length - 1] += markup;
    };
    const fieldCode = (code: string) => {
      const name = code.trim().split(/\s+/)[0]?.toUpperCase();
      return name === "PAGE" || name === "NUMPAGES" ? name : "";
    };
    async function append(parent: Element, runCss = ""): Promise<void> {
      for (const n of directChildren(parent)) {
        const tag = n.localName;
        if (tag === "r") {
          await append(n, fmt.run(n));
          continue;
        }
        if (tag === "fldSimple") {
          const code = fieldCode(attrLocal(n, "instr") ?? "");
          if (code) write(`<span class="${code}"></span>`);
          else await append(n, runCss);
          continue;
        }
        if (["sdt", "sdtContent", "hyperlink", "ins", "smartTag", "customXml"].includes(tag)) {
          await append(n, runCss);
          continue;
        }
        if (tag === "fldChar") {
          const kind = attrLocal(n, "fldCharType");
          value = kind === "separate";
          if (value && field) write(`<span class="${field}" style="${runCss}"></span>`);
          if (!value) field = "";
          continue;
        }
        if (tag === "instrText") {
          field = fieldCode(n.textContent ?? "");
          continue;
        }
        if (value && field) continue;
        if (tag === "drawing" || tag === "pict") {
          write(await drawing(n, links));
        } else if (tag === "br" || tag === "cr") {
          const type = attrLocal(n, "type");
          if (type === "page" || type === "column") {
            if (type === "page") pageStarts.add(pieces.length);
            pieces.push("");
          } else write("<br>");
        } else if (tag === "t" || tag === "tab" || tag === "noBreakHyphen" || tag === "softHyphen") {
          const body =
            tag === "t"
              ? escapeText(n.textContent ?? "")
              : tag === "tab"
                ? "\t"
                : tag === "noBreakHyphen"
                  ? "‑"
                  : "&shy;";
          write(`<span style="${runCss}">${body}</span>`);
        }
      }
    }
    await append(node);
    return pieces
      .map((body, i) => {
        const pageBreak = multipleColumns && pageStarts.has(i);
        const extra =
          (!pageBreak && (fmt.pageBreak || i > 0) ? "break-before:column;" : "") +
          (i > 0 ? "text-indent:0;margin-top:0;" : "");
        return `${pageBreak ? pageSeparator : ""}<p style="${fmt.css}${extra}">${body || "<br>"}</p>`;
      })
      .join("");
  }

  async function render(nodes: Element[], links: Relations, multipleColumns = false): Promise<string> {
    const result: string[] = [];
    for (const n of nodes) {
      options.signal?.throwIfAborted();
      result.push(
        n.localName === "tbl"
          ? await tableHtml(n, (cell) => render(blocks(cell), links))
          : await paragraph(n, links, multipleColumns)
      );
    }
    return result.join("");
  }

  const headers = new Map<string, string>();
  const footers = new Map<string, string>();
  async function readBands(sect: Element | null, type: "header" | "footer", cache: Map<string, string>) {
    for (const reference of directChildren(sect, type + "Reference")) {
      const target = rels.get(attrRelId(reference) ?? "")?.target;
      const part = target && parseXmlDoc(await read(target));
      if (!target || !part) {
        warnings.add("未能读取部分页眉或页脚。");
        continue;
      }
      cache.set(
        attrLocal(reference, "type") ?? "default",
        await render(blocks(part), await readPartRelations(zip, target, tracker))
      );
    }
  }

  const layouts = [];
  let pageCount = 0;
  let displayed = 1;
  const measureWidth = measure ?? (await import("./IsolatedPdfPrint.js")).measureSnapshotWidth;
  for (const { nodes, sect } of wordSections(body)) {
    options.signal?.throwIfAborted();
    const d = dimensions(sect);
    const mode = val(child(sect, "type"));
    if (mode === "continuous" || mode === "oddPage" || mode === "evenPage")
      warnings.add("连续节或奇偶页分节按下一页换节呈现。");
    if (d.count > 1 && child(sect, "cols")?.getElementsByTagNameNS("*", "col").length)
      warnings.add("自定义栏宽按等宽栏呈现。");
    await readBands(sect, "header", headers);
    await readBands(sect, "footer", footers);
    const content = await render(nodes, rels, d.count > 1);
    // Same static CSS in measurement and capture. Chromium does line wrapping and
    // fragmentation using the installed fonts, including automatic continuation pages.
    const style = `
      body{font:11pt 'Times New Roman',serif}
      .flow{width:${d.innerWidth}px;height:${d.innerHeight}px;column-count:${d.count};column-gap:${d.gap}px;column-fill:auto}
      img,svg{vertical-align:bottom}
      p{tab-size:4}
      td{padding:0 5.4pt}
      .PAGE::after,.NUMPAGES::after{content:"1"}
    `;
    // Chromium's multicol layout forces a column for either CSS break type.
    // A hard page break starts a fresh strip even in the first of several columns.
    displayed = numAttr(child(sect, "pgNumType"), "start") ?? displayed;
    const sectionStart = pageCount;
    for (const fragment of content.split(pageSeparator)) {
      if (!fragment && content) continue;
      const strip = `<main class="flow">${fragment}</main>`;
      const probe = pageHtml(d.innerWidth, d.innerHeight, strip, style + "html,body{overflow:visible}");
      const width = await measureWidth(probe, d.innerWidth, d.innerHeight, options.signal);
      options.signal?.throwIfAborted();
      const stride = d.innerWidth + d.gap;
      const count = Math.max(1, Math.ceil(Math.round(((width + d.gap) * d.count) / stride) / d.count));
      layouts.push({
        d,
        style,
        strip,
        stride,
        count,
        start: pageCount + 1,
        displayed,
        first: pageCount === sectionStart && on(child(sect, "titlePg")),
        headers: new Map(headers),
        footers: new Map(footers),
      });
      pageCount += count;
      displayed += count;
    }
  }

  const pages: SnapshotPage[] = [];
  const selected = options.pages
    ? new Set(options.pages)
    : Array.from({ length: pageCount }, (_, i) => i + 1);
  for (const page of selected) {
    options.signal?.throwIfAborted();
    const layout = layouts.find((l) => page >= l.start && page < l.start + l.count);
    if (!layout) continue;
    const { d, style, strip, stride, start } = layout;
    const index = page - start;
    const number = layout.displayed + index;
    const key =
      index === 0 && layout.first ? "first" : useEvenHeaders && number % 2 === 0 ? "even" : "default";
    const html = pageHtml(
      d.width,
      d.height,
      `<header>${layout.headers.get(key) ?? ""}</header><section>${strip}</section><footer>${layout.footers.get(key) ?? ""}</footer>`,
      style +
        `
        section,header,footer{position:absolute;left:${d.left}px;width:${d.innerWidth}px}
        header{top:${d.header}px}footer{bottom:${d.footer}px}
        section{top:${d.top}px;height:${d.innerHeight}px;overflow:hidden}
        .flow{position:relative;left:${-index * stride}px}
        .PAGE::after{content:"${number}"} .NUMPAGES::after{content:"${pageCount}"}
      `
    );
    pages.push({
      page,
      width: d.width,
      height: d.height,
      html,
      label: `第 ${page} 页`,
      facts: { bodyBoxPx: { x: d.left, y: d.top, width: d.innerWidth, height: d.innerHeight } },
    });
  }
  return { pageCount, pages, warnings: [...warnings] };
}
