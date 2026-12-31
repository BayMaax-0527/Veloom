import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { escapeSvgXml as esc } from "@veloom/shared/charts/ChartFormat.js";
import { children, elements, OfficeWorkbookPackage } from "@veloom/shared/OfficeWorkbookPackage.js";
import { readBoundedZipBuffer } from "@veloom/shared/SafeOfficeZip.js";
import type { SnapshotDocument, SnapshotOptions, SnapshotPage } from "./OfficeSnapshot.js";
import { renderSnapshotChart } from "./OfficeSnapshotChart.js";
import { attr, child, descendants } from "./OfficeSnapshotFormats.js";
import {
  coordinate,
  type Region,
  region,
  relations,
  type SnapshotSheet,
  sheetContext,
  splitReference,
} from "./OfficeSnapshotSheetData.js";
import { displayCell, type MeasureText, makeTextMeasurer } from "./OfficeSnapshotSheetStyles.js";

type SheetContext = Awaited<ReturnType<typeof sheetContext>>;
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
function bounds(area: Region, sheet: SnapshotSheet) {
  const x = sheet.columns.start(area.left),
    y = sheet.rows.start(area.top);
  return { x, y, w: sheet.columns.start(area.right + 1) - x, h: sheet.rows.start(area.bottom + 1) - y };
}
function intersects(a: Box, b: Box) {
  return a.x < b.x + b.w && a.y < b.y + b.h && a.x + a.w > b.x && a.y + a.h > b.y;
}
function anchorBox(sheet: SnapshotSheet, anchor: Element) {
  const from = child(anchor, "from"),
    to = child(anchor, "to"),
    extent = child(anchor, "ext"),
    position = child(anchor, "pos");
  const start = (marker: Element | undefined, key: "row" | "col") => {
    const axis = key === "row" ? sheet.rows : sheet.columns;
    return marker
      ? axis.start(1 + Number(child(marker, key)?.textContent ?? 0)) +
          Number(child(marker, key + "Off")?.textContent ?? 0) / 9525
      : Number(attr(position, key === "row" ? "y" : "x")) / 9525;
  };
  const x = start(from, "col"),
    y = start(from, "row");
  const w = to ? start(to, "col") - x : Number(attr(extent, "cx")) / 9525;
  const h = to ? start(to, "row") - y : Number(attr(extent, "cy")) / 9525;
  return { x, y, w, h };
}
interface Drawing {
  name: string;
  box: Box;
  chart?: Element;
  index?: number;
  imagePath?: string;
  caption?: string;
}
async function drawings(book: OfficeWorkbookPackage, sheet: SnapshotSheet, warnings: Set<string>) {
  const result: Drawing[] = [];
  let index = 0;
  for (const entry of elements(sheet.root, "drawing")) {
    const owner = await book.relatedPart(sheet.part.path, entry);
    const root = await book.xml(owner);
    for (const anchor of children(root)) {
      const box = anchorBox(sheet, anchor);
      const name = attr(descendants(anchor, "cNvPr")[0], "name");
      const chart = descendants(anchor, "chart")[0];
      const image = descendants(anchor, "blip")[0];
      if (chart) {
        const path = await book.relatedPart(owner, chart);
        result.push({ box, name, chart: await book.xml(path), index: ++index });
      } else if (image) {
        const id = Array.from(image.attributes).find((a) => a.localName === "embed")?.value;
        const target = (await relations(book, owner)).find((r) => r.id === id && r.type === "image");
        if (!target) warnings.add("未载入外部或缺失的图片。");
        else result.push({ box, name, imagePath: target.path });
      } else warnings.add("有浮动对象未能显示。");
    }
  }
  for (const entry of elements(sheet.root, "legacyDrawing")) {
    // Read only the displayed VML caption and anchor, never the control binding or macro.
    try {
      const root = await book.xml(await book.relatedPart(sheet.part.path, entry));
      for (const shape of descendants(root, "shape")) {
        const data = descendants(shape, "ClientData")[0];
        if (attr(data, "ObjectType") === "Note") continue;
        const coords = descendants(data, "Anchor")[0]?.textContent?.split(",").map(Number);
        const caption = descendants(shape, "textbox")[0]?.textContent?.trim();
        if (!caption || !coords || coords.length !== 8 || !coords.every(Number.isFinite)) {
          warnings.add("部分旧版绘图对象无法呈现。");
          continue;
        }
        const [a, dx, r, dy, b, ex, s, ey] = coords;
        const x = sheet.columns.start(a + 1) + dx,
          y = sheet.rows.start(r + 1) + dy;
        const w = sheet.columns.start(b + 1) + ex - x,
          h = sheet.rows.start(s + 1) + ey - y;
        result.push({ name: attr(shape, "id"), box: { x, y, w, h }, caption });
        warnings.add("旧版控件仅显示静态文本。");
      }
    } catch {
      warnings.add("无法显示旧版绘图对象。");
    }
  }
  return result;
}
function chartMatch(d: Drawing, key: string) {
  if (!d.chart) return false;
  const title = descendants(d.chart, "title")[0];
  const label =
    descendants(title, "t")
      .map((t) => t.textContent)
      .join("") || descendants(title, "v")[0]?.textContent;
  return [String(d.index), d.name, label].some((n) => n?.toLowerCase() === key.toLowerCase());
}
function firstScreen(sheet: SnapshotSheet, objects: Drawing[]) {
  const area = bounds({ left: 1, top: 1, right: sheet.lastColumn, bottom: sheet.lastRow }, sheet);
  for (const { box } of objects) {
    area.w = Math.max(area.w, box.x + box.w);
    area.h = Math.max(area.h, box.y + box.h);
  }
  area.w = Math.min(1280, Math.max(area.w, 64));
  area.h = Math.min(800, Math.max(area.h, 20));
  return area;
}

// A run of identical heights or widths needs just one CSS pattern, even for a full-column crop.
function grid(axis: SnapshotSheet["columns"], start: number, length: number, vertical: boolean) {
  const pieces: string[] = [];
  const [position, size, direction, across] = vertical
    ? ["left", "width", "right", "height"]
    : ["top", "height", "bottom", "width"];
  const band = (a: number, b: number, step: number) => {
    if (step <= 0 || b <= start || a >= start + length || b <= a) return;
    const offset = a < start ? start - ((start - a) % step) : a;
    pieces.push(
      `<div style="position:absolute;${position}:${offset - start}px;${size}:${Math.min(start + length, b) - offset}px;${across}:100%;background:repeating-linear-gradient(to ${direction},transparent 0 ${Math.max(0, step - 1)}px,#dedede ${Math.max(0, step - 1)}px ${step}px)"></div>`
    );
  };
  let last = 1;
  for (const i of axis.indices) {
    if (axis.start(i) > start + length) break;
    band(axis.start(last), axis.start(i), axis.standard);
    band(axis.start(i), axis.start(i + 1), axis.size(i));
    last = i + 1;
  }
  band(axis.start(last), start + length, axis.standard);
  return pieces.join("");
}

function drawCells(
  sheet: SnapshotSheet,
  area: Box,
  measure: MeasureText,
  warnings: Set<string>,
  signal?: AbortSignal
) {
  const { cells, merges, columns, rows, root } = sheet;
  const gridLines =
    !["0", "false"].includes(attr(elements(root, "sheetView")[0], "showGridLines")) &&
    root.localName !== "chartsheet";
  const body = gridLines ? [grid(columns, area.x, area.w, true), grid(rows, area.y, area.h, false)] : [];
  const clipped: string[] = [];
  const merged = new Map(merges.map((m) => [coordinate(m.top, m.left), m]));
  const next = new Map<number, number>();
  const rightEdge = new Map<string, number>();
  const list = [...cells.values()];
  const ordered = merges.filter((m) => intersects(bounds(m, sheet), area)).sort((a, b) => a.top - b.top);
  let active: Region[] = [],
    mergeIndex = 0,
    activeRow = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const cell = list[i];
    rightEdge.set(cell.ref, next.get(cell.row) ?? area.x + area.w);
    if (cell.raw !== null || cell.style.background || merged.has(cell.ref))
      next.set(cell.row, columns.start(cell.column));
  }
  for (const cell of list) {
    const { column, row, ref } = cell;
    const merge = merged.get(ref);
    const box = merge
      ? bounds(merge, sheet)
      : { x: columns.start(column), y: rows.start(row), w: columns.size(column), h: rows.size(row) };
    if (box.w <= 0 || box.h <= 0 || !intersects(area, box)) continue;
    signal?.throwIfAborted();
    if (activeRow !== row) {
      activeRow = row;
      active = active.filter((m) => m.bottom >= row);
      while (mergeIndex < ordered.length && ordered[mergeIndex].top <= row)
        active.push(ordered[mergeIndex++]);
    }
    if (!merge && active.some((m) => row <= m.bottom && m.left <= column && column <= m.right)) continue;
    if (cell.missingResult) warnings.add("部分公式没有保存计算结果，相应单元格留空。");
    if (merge && !cell.style.background)
      body.push(
        `<div style="position:absolute;left:${box.x - area.x}px;top:${box.y - area.y}px;width:${box.w - 1}px;height:${box.h - 1}px;background:white"></div>`
      );
    const overflow = merge ? 0 : Math.max(0, Math.min(area.x + area.w, rightEdge.get(ref)!) - box.x - box.w);
    body.push(
      displayCell(cell, { ...box, x: box.x - area.x, y: box.y - area.y }, overflow, measure, clipped)
    );
  }
  if (clipped.length)
    warnings.add(
      `有 ${clipped.length} 个单元格的内容因列宽不足而截断或显示为井号（${clipped.slice(0, 8).join("、")}）。`
    );
  if (sheet.unsupportedConditions) warnings.add("未显示条件格式的实时计算效果。");
  if (elements(root, "tablePart").length) warnings.add("未显示表格自动套用的样式和筛选按钮。");
  if (descendants(root, "slicerList").length) warnings.add("未显示切片器。");
  return { html: body.join(""), clipped: clipped.slice(0, 50) };
}
function documentHtml(width: number, height: number, contents: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;overflow:hidden;background:white}.cell{display:flex;overflow:hidden;padding:0 2px;line-height:1.15}.cell>span{flex:none;max-width:100%}</style></head><body><div style="position:relative;overflow:hidden;width:${width}px;height:${height}px">${contents}</div></body></html>`;
}

async function renderSheet(
  book: OfficeWorkbookPackage,
  context: SheetContext,
  page: number,
  options: SnapshotOptions,
  measure: MeasureText,
  tracker: { totalUncompressedBytes: number }
): Promise<SnapshotPage | undefined> {
  const part = context.parts[page - 1];
  if (!part) return;
  const sheet = await context.load(part);
  const warnings = new Set<string>();
  const objects = await drawings(book, sheet, warnings);
  const focus = options.chart && objects.find((d) => chartMatch(d, options.chart!));
  if (options.chart && !focus) return;
  const area = focus
    ? focus.box
    : options.range
      ? bounds(region(options.range), sheet)
      : firstScreen(sheet, objects);
  if (!(area.w > 0 && area.h > 0)) throw new Error("所选区域或图表在源文件中没有可见尺寸。");
  const width = Math.ceil(area.w),
    height = Math.ceil(area.h);
  const view = focus ? undefined : drawCells(sheet, area, measure, warnings, options.signal);
  const body = [view?.html ?? ""];
  const charts = [];
  for (const drawing of focus ? [focus] : objects) {
    options.signal?.throwIfAborted();
    const { box, chart, name, index, imagePath } = drawing;
    if (!intersects(box, area) || box.w <= 0 || box.h <= 0) continue;
    let content = "";
    if (chart) {
      const ranges = await context.ranges(chart, part);
      const { theme, date1904 } = context.styles;
      const result = renderSnapshotChart(chart, box.w, box.h, { theme, date1904, ranges });
      content = result.html;
      charts.push({ name, index, ...result.facts });
      for (const warning of result.warnings) warnings.add(warning);
    } else if (drawing.caption) {
      content =
        '<div style="background:#ededed;border:1px solid #999;text-align:center;font:13px Calibri,Arial,sans-serif;width:100%;height:100%;display:flex;justify-content:center;align-items:center">' +
        esc(drawing.caption) +
        "</div>";
    } else if (imagePath) {
      const ext = extname(imagePath).slice(1).toLowerCase();
      const entry = book.zip.file(imagePath);
      if (!entry || !["jpeg", "jpg", "png", "webp", "gif", "bmp"].includes(ext)) {
        warnings.add("图片格式暂不能显示或图片缺失。");
        continue;
      }
      const image = await readBoundedZipBuffer(entry, tracker);
      content = `<img alt="${esc(name)}" style="width:100%;height:100%" src="data:image/${ext === "jpg" ? "jpeg" : ext};base64,${image.toString("base64")}">`;
    }
    body.push(
      `<div style="position:absolute;left:${box.x - area.x}px;top:${box.y - area.y}px;width:${box.w}px;height:${box.h}px;overflow:hidden">${content}</div>`
    );
  }
  const label = focus
    ? part.name + " · " + (focus.name || "图表 " + focus.index)
    : options.range
      ? part.name + "!" + options.range
      : part.name;
  return {
    page,
    label,
    width,
    height,
    html: documentHtml(width, height, body.join("")),
    warnings: [...warnings],
    facts: {
      sheet: part.name,
      range: focus ? undefined : options.range,
      clippedCells: view?.clipped,
      charts,
    },
  };
}

export async function snapshotSheet(path: string, options: SnapshotOptions): Promise<SnapshotDocument> {
  options.signal?.throwIfAborted();
  const book = await OfficeWorkbookPackage.load(await readFile(path, { signal: options.signal }));
  const context = await sheetContext(book, options.signal);
  const { parts } = context;
  const selection = options.range ? splitReference(options.range) : undefined;
  const key = options.sheet ?? selection?.sheet;
  const sheet = key ? (context.findSheet(key) ?? parts[Number(key) - 1]) : undefined;
  if (key && !sheet) throw new Error("找不到工作表 " + key);
  if (selection?.sheet && sheet && selection.sheet.toLowerCase() !== sheet.name.toLowerCase())
    throw new Error("工作表和区域指定的表名不一致。");
  const first = parts.findIndex((p) => attr(p.entry, "state", "visible") === "visible");
  const search = !sheet && !options.pages?.length && !!options.chart;
  const requested = sheet
    ? [parts.indexOf(sheet) + 1]
    : options.pages?.length
      ? options.pages
      : search
        ? parts.map((_, i) => i + 1)
        : [Math.max(1, first + 1)];
  const measure = await makeTextMeasurer();
  const pages: SnapshotPage[] = [];
  const tracker = { totalUncompressedBytes: 0 };
  for (const page of requested) {
    options.signal?.throwIfAborted();
    const rendered = await renderSheet(
      book,
      context,
      page,
      { ...options, range: selection?.range },
      measure,
      tracker
    );
    if (rendered) pages.push(rendered);
    if (search && pages.length) break;
  }
  if (options.chart && !pages.length) throw new Error("找不到图表 " + options.chart);
  return { pageCount: parts.length, pages };
}
