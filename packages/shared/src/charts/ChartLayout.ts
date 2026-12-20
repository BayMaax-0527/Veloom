import type { ChartDataScheme, ChartPointShape } from "./ChartColors.js";
import { chartCategoryLabel, chartPlotNumber, chartRichNumberFormat, escapeSvgXml } from "./ChartFormat.js";
import type { VeloomChartBlock, VeloomChartField, VeloomChartType } from "./ChartSchema.js";

export interface ChartInteractiveHotspot {
  id: string;
  shape: "rect" | "circle";
  x: number;
  y: number;
  width?: number;
  height?: number;
  r?: number;
  title: string;
  color: string;
  items: Array<{ name: string; value: string }>;
  summaryText: string;
}

export interface RenderedChartScene {
  kind: VeloomChartType;
  width: number;
  height: number;
  scheme: ChartDataScheme;
  svgBody: string;
  fullSvg: string;
  hotspots: ChartInteractiveHotspot[];
}

export interface NormalizedPlotRow {
  rowIndex: number;
  xLabel: string;
  xNumeric: number | null;
  y: number | null;
  rawValue: string | number | boolean | null;
  category: string;
  series: string;
  seriesValue: string;
  valueLabel: string;
  colorValue: string | number | null;
  fieldId: string;
}

const CATEGORY_BY_X = new Set<VeloomChartType>([
  "column",
  "bar",
  "pie",
  "donut",
  "ranking",
  "funnel",
  "treemap",
  "boxplot",
  "progress",
]);

export function normalizeChartRows(block: VeloomChartBlock): {
  rows: NormalizedPlotRow[];
  fields: Map<string, VeloomChartField>;
  categories: string[];
} {
  const { definition, data } = block;
  const fields = new Map(data.fields.map((f) => [f.id, f]));
  const categoryByX = CATEGORY_BY_X.has(definition.type);

  const rows: NormalizedPlotRow[] = data.rows.flatMap((row, rowIndex) =>
    definition.yFields.map((series) => {
      const fieldMeta = fields.get(series.field);
      const seriesName = series.label ?? fieldMeta?.name ?? series.field;
      const seriesValue = definition.seriesField ? chartCategoryLabel(row[definition.seriesField]) : "";
      const parentValue = definition.parentField
        ? chartCategoryLabel(row[definition.parentField])
        : seriesValue;
      const rawColorVal = definition.colorField ? row[definition.colorField] : undefined;
      const category =
        definition.type === "treemap"
          ? parentValue || chartCategoryLabel(row[definition.xField])
          : definition.colorMeaning === "category" && definition.colorField
            ? chartCategoryLabel(rawColorVal)
            : seriesValue
              ? `${seriesValue}${definition.yFields.length > 1 ? ` · ${seriesName}` : ""}`
              : definition.yFields.length > 1 || !categoryByX
                ? seriesName
                : chartCategoryLabel(row[definition.xField]);

      const rawVal = row[series.field] ?? null;
      const yNum = chartPlotNumber(rawVal);
      const isPct = fieldMeta?.type === "percentage";
      return {
        rowIndex,
        xLabel: chartCategoryLabel(row[definition.xField]),
        xNumeric: chartPlotNumber(row[definition.xField]),
        y: yNum,
        rawValue: rawVal,
        category,
        series: seriesName,
        seriesValue,
        valueLabel:
          rawVal === null
            ? "空值"
            : chartRichNumberFormat(rawVal, definition.precision ?? 2, isPct ? "percent" : "number"),
        colorValue:
          rawColorVal === undefined
            ? yNum
            : definition.colorMeaning === "magnitude" || definition.colorMeaning === "deviation"
              ? chartPlotNumber(rawColorVal)
              : chartCategoryLabel(rawColorVal),
        fieldId: series.field,
      };
    })
  );

  return {
    rows,
    fields,
    categories: [...new Set(rows.map((r) => r.category))].sort(),
  };
}

export function plotExtent(values: readonly number[], zero = false): [number, number] {
  const nums = [...values, ...(zero ? [0] : [])];
  const low = Math.min(...nums);
  const high = Math.max(...nums);
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 1];
  const pad = (high - low || Math.abs(high) || 1) * 0.12;
  return [zero && low === 0 ? 0 : low - pad, zero && high === 0 && low < 0 ? 0 : high + pad];
}

export function nicePlotExtent(values: readonly number[], zero = false, tickTarget = 4): [number, number] {
  const [rawLo, rawHi] = plotExtent(values, zero);
  const span = Math.max(1e-9, rawHi - rawLo);
  const rawStep = span / Math.max(2, tickTarget);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const lo = zero && rawLo >= 0 ? 0 : Math.floor(rawLo / step) * step;
  const hi = zero && rawHi <= 0 ? 0 : Math.ceil(rawHi / step) * step;
  return [lo, hi > lo ? hi : lo + step];
}

export function niceLinearTicks([lo, hi]: readonly [number, number], count = 4): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [lo || 0];
  const span = hi - lo;
  const rawStep = span / Math.max(2, count);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const start = Math.ceil((lo - 1e-12) / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= hi + step * 1e-6 && ticks.length < 16; v += step) {
    const cleaned = Math.abs(v) < 1e-10 ? 0 : Number(v.toPrecision(12));
    ticks.push(cleaned);
  }
  return ticks.length >= 2 ? ticks : [lo, hi];
}

export function chartEndLabelValues(
  values: readonly number[],
  [low, high]: readonly [number, number],
  plotHeight: number
): number[] {
  if (values.length < 2 || high <= low || plotHeight <= 0) return [...values];
  const unitsPerPixel = (high - low) / plotHeight;
  const inset = Math.min(6 * unitsPerPixel, (high - low) / 4);
  const gap = Math.min(16 * unitsPerPixel, (high - low - 2 * inset) / (values.length - 1));
  const labels = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  let next = low + inset;
  for (const label of labels) {
    label.value = Math.max(label.value, next);
    next = label.value + gap;
  }
  next = high - inset;
  const result = [...values];
  for (let i = labels.length - 1; i >= 0; i--) {
    const label = labels[i]!;
    result[label.index] = Math.min(label.value, next);
    next = result[label.index]! - gap;
  }
  return result;
}

export interface Point2D {
  x: number;
  y: number;
}

/** Fritsch-Carlson monotone cubic interpolation so smooth curves never overshoot data bounds. */
export function monotoneCubicSvgPath(pts: readonly Point2D[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M${pts[0]!.x.toFixed(2)},${pts[0]!.y.toFixed(2)}`;
  if (pts.length === 2) {
    return `M${pts[0]!.x.toFixed(2)},${pts[0]!.y.toFixed(2)} L${pts[1]!.x.toFixed(2)},${pts[1]!.y.toFixed(2)}`;
  }
  const n = pts.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = pts[i + 1]!.x - pts[i]!.x;
    const dyi = pts[i + 1]!.y - pts[i]!.y;
    dx.push(dxi);
    dy.push(dyi);
    m.push(Math.abs(dxi) < 1e-6 ? 0 : dyi / dxi);
  }
  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = m[0]!;
  tangents[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1]! * m[i]! <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (m[i - 1]! + m[i]!) / 2;
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(m[i]!) < 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i]! / m[i]!;
      const b = tangents[i + 1]! / m[i]!;
      const hypot = Math.hypot(a, b);
      if (hypot > 3) {
        const t = 3 / hypot;
        tangents[i] = t * a * m[i]!;
        tangents[i + 1] = t * b * m[i]!;
      }
    }
  }
  const parts = [`M${pts[0]!.x.toFixed(2)},${pts[0]!.y.toFixed(2)}`];
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const h = dx[i]! / 3;
    const c1x = p0.x + h;
    const c1y = p0.y + tangents[i]! * h;
    const c2x = p1.x - h;
    const c2y = p1.y - tangents[i + 1]! * h;
    parts.push(
      `C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p1.x.toFixed(2)},${p1.y.toFixed(2)}`
    );
  }
  return parts.join(" ");
}

export function monotoneAreaSvgPath(topPts: readonly Point2D[], bottomPts: readonly Point2D[]): string {
  if (topPts.length === 0 || bottomPts.length === 0) return "";
  const topPath = monotoneCubicSvgPath(topPts);
  const revBottom = [...bottomPts].reverse();
  const bottomPath = monotoneCubicSvgPath(revBottom).replace(/^M/, "L");
  return `${topPath} ${bottomPath} Z`;
}

export function topRoundedBarPath(
  x: number,
  yTop: number,
  w: number,
  h: number,
  r: number,
  roundBottomInstead = false
): string {
  if (w <= 0 || h <= 0) return "";
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (rad <= 0.2) {
    return `M${x.toFixed(2)},${yTop.toFixed(2)} h${w.toFixed(2)} v${h.toFixed(2)} h-${w.toFixed(2)} Z`;
  }
  if (!roundBottomInstead) {
    return [
      `M${x.toFixed(2)},${(yTop + h).toFixed(2)}`,
      `L${x.toFixed(2)},${(yTop + rad).toFixed(2)}`,
      `Q${x.toFixed(2)},${yTop.toFixed(2)} ${(x + rad).toFixed(2)},${yTop.toFixed(2)}`,
      `L${(x + w - rad).toFixed(2)},${yTop.toFixed(2)}`,
      `Q${(x + w).toFixed(2)},${yTop.toFixed(2)} ${(x + w).toFixed(2)},${(yTop + rad).toFixed(2)}`,
      `L${(x + w).toFixed(2)},${(yTop + h).toFixed(2)}`,
      "Z",
    ].join(" ");
  }
  return [
    `M${x.toFixed(2)},${yTop.toFixed(2)}`,
    `L${(x + w).toFixed(2)},${yTop.toFixed(2)}`,
    `L${(x + w).toFixed(2)},${(yTop + h - rad).toFixed(2)}`,
    `Q${(x + w).toFixed(2)},${(yTop + h).toFixed(2)} ${(x + w - rad).toFixed(2)},${(yTop + h).toFixed(2)}`,
    `L${(x + rad).toFixed(2)},${(yTop + h).toFixed(2)}`,
    `Q${x.toFixed(2)},${(yTop + h).toFixed(2)} ${x.toFixed(2)},${(yTop + h - rad).toFixed(2)}`,
    "Z",
  ].join(" ");
}

export function horizontalRoundedBarPath(
  xLeft: number,
  yTop: number,
  w: number,
  h: number,
  r: number,
  roundLeftInstead = false
): string {
  if (w <= 0 || h <= 0) return "";
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (rad <= 0.2) {
    return `M${xLeft.toFixed(2)},${yTop.toFixed(2)} h${w.toFixed(2)} v${h.toFixed(2)} h-${w.toFixed(2)} Z`;
  }
  if (!roundLeftInstead) {
    return [
      `M${xLeft.toFixed(2)},${yTop.toFixed(2)}`,
      `L${(xLeft + w - rad).toFixed(2)},${yTop.toFixed(2)}`,
      `Q${(xLeft + w).toFixed(2)},${yTop.toFixed(2)} ${(xLeft + w).toFixed(2)},${(yTop + rad).toFixed(2)}`,
      `L${(xLeft + w).toFixed(2)},${(yTop + h - rad).toFixed(2)}`,
      `Q${(xLeft + w).toFixed(2)},${(yTop + h).toFixed(2)} ${(xLeft + w - rad).toFixed(2)},${(yTop + h).toFixed(2)}`,
      `L${xLeft.toFixed(2)},${(yTop + h).toFixed(2)}`,
      "Z",
    ].join(" ");
  }
  return [
    `M${(xLeft + w).toFixed(2)},${yTop.toFixed(2)}`,
    `L${(xLeft + rad).toFixed(2)},${yTop.toFixed(2)}`,
    `Q${xLeft.toFixed(2)},${yTop.toFixed(2)} ${xLeft.toFixed(2)},${(yTop + rad).toFixed(2)}`,
    `L${xLeft.toFixed(2)},${(yTop + h - rad).toFixed(2)}`,
    `Q${xLeft.toFixed(2)},${(yTop + h).toFixed(2)} ${(xLeft + rad).toFixed(2)},${(yTop + h).toFixed(2)}`,
    `L${(xLeft + w).toFixed(2)},${(yTop + h).toFixed(2)}`,
    "Z",
  ].join(" ");
}

export function pieSliceSvgPath(
  cx: number,
  cy: number,
  rOut: number,
  rIn: number,
  startAngle: number,
  endAngle: number
): string {
  const sweep = endAngle - startAngle;
  if (sweep >= Math.PI * 2 - 1e-4) {
    const mid = startAngle + Math.PI;
    const x1 = cx + rOut * Math.cos(startAngle);
    const y1 = cy + rOut * Math.sin(startAngle);
    const xm = cx + rOut * Math.cos(mid);
    const ym = cy + rOut * Math.sin(mid);
    if (rIn > 0) {
      const ix1 = cx + rIn * Math.cos(startAngle);
      const iy1 = cy + rIn * Math.sin(startAngle);
      const ixm = cx + rIn * Math.cos(mid);
      const iym = cy + rIn * Math.sin(mid);
      return [
        `M${x1.toFixed(2)},${y1.toFixed(2)}`,
        `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 1 1 ${xm.toFixed(2)},${ym.toFixed(2)}`,
        `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 1 1 ${x1.toFixed(2)},${y1.toFixed(2)}`,
        `M${ix1.toFixed(2)},${iy1.toFixed(2)}`,
        `A${rIn.toFixed(2)},${rIn.toFixed(2)} 0 1 0 ${ixm.toFixed(2)},${iym.toFixed(2)}`,
        `A${rIn.toFixed(2)},${rIn.toFixed(2)} 0 1 0 ${ix1.toFixed(2)},${iy1.toFixed(2)}`,
        "Z",
      ].join(" ");
    }
    return [
      `M${x1.toFixed(2)},${y1.toFixed(2)}`,
      `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 1 1 ${xm.toFixed(2)},${ym.toFixed(2)}`,
      `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 1 1 ${x1.toFixed(2)},${y1.toFixed(2)}`,
      "Z",
    ].join(" ");
  }
  const large = sweep > Math.PI ? 1 : 0;
  const x1 = cx + rOut * Math.cos(startAngle);
  const y1 = cy + rOut * Math.sin(startAngle);
  const x2 = cx + rOut * Math.cos(endAngle);
  const y2 = cy + rOut * Math.sin(endAngle);
  if (rIn > 0) {
    const ix1 = cx + rIn * Math.cos(endAngle);
    const iy1 = cy + rIn * Math.sin(endAngle);
    const ix2 = cx + rIn * Math.cos(startAngle);
    const iy2 = cy + rIn * Math.sin(startAngle);
    return [
      `M${x1.toFixed(2)},${y1.toFixed(2)}`,
      `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}`,
      `L${ix1.toFixed(2)},${iy1.toFixed(2)}`,
      `A${rIn.toFixed(2)},${rIn.toFixed(2)} 0 ${large} 0 ${ix2.toFixed(2)},${iy2.toFixed(2)}`,
      "Z",
    ].join(" ");
  }
  return [
    `M${cx.toFixed(2)},${cy.toFixed(2)}`,
    `L${x1.toFixed(2)},${y1.toFixed(2)}`,
    `A${rOut.toFixed(2)},${rOut.toFixed(2)} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}`,
    "Z",
  ].join(" ");
}

export function renderSvgMarkerShape(
  shape: ChartPointShape,
  cx: number,
  cy: number,
  r: number,
  fill: string,
  stroke: string,
  strokeWidth = 1.6,
  fillOpacity = 1
): string {
  const attrs = `fill="${fill}" fill-opacity="${fillOpacity}" stroke="${stroke}" stroke-width="${strokeWidth}"`;
  if (shape === "square") {
    const s = r * 1.65;
    return `<rect x="${(cx - s / 2).toFixed(2)}" y="${(cy - s / 2).toFixed(2)}" width="${s.toFixed(2)}" height="${s.toFixed(2)}" rx="1.2" ${attrs}/>`;
  }
  if (shape === "diamond") {
    const d = r * 1.3;
    return `<polygon points="${cx.toFixed(2)},${(cy - d).toFixed(2)} ${(cx + d).toFixed(2)},${cy.toFixed(2)} ${cx.toFixed(2)},${(cy + d).toFixed(2)} ${(cx - d).toFixed(2)},${cy.toFixed(2)}" ${attrs}/>`;
  }
  if (shape === "triangle") {
    const d = r * 1.35;
    return `<polygon points="${cx.toFixed(2)},${(cy - d).toFixed(2)} ${(cx + d).toFixed(2)},${(cy + d * 0.85).toFixed(2)} ${(cx - d).toFixed(2)},${(cy + d * 0.85).toFixed(2)}" ${attrs}/>`;
  }
  if (shape === "hexagon") {
    const pts = Array.from({ length: 6 }, (_, idx) => {
      const a = (idx * Math.PI) / 3 - Math.PI / 6;
      return `${(cx + r * 1.2 * Math.cos(a)).toFixed(2)},${(cy + r * 1.2 * Math.sin(a)).toFixed(2)}`;
    }).join(" ");
    return `<polygon points="${pts}" ${attrs}/>`;
  }
  return `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r.toFixed(2)}" ${attrs}/>`;
}

export function renderSvgLegendRow(
  items: ReadonlyArray<{ label: string; color: string; marker?: "circle" | "square" | "line" }>,
  width: number,
  yTop: number,
  mutedColor: string
): { svg: string; heightUsed: number } {
  if (items.length === 0) return { svg: "", heightUsed: 0 };
  const parts: string[] = [];
  let curX = 16;
  let curY = yTop + 10;
  let rows = 1;
  for (const item of items) {
    const estTextW = [...item.label].reduce(
      (acc, ch) => acc + ((ch.codePointAt(0) ?? 0) <= 0x7e ? 6.6 : 10.8),
      0
    );
    const itemW = 16 + estTextW + 16;
    if (curX + itemW > width - 12 && curX > 16) {
      if (rows >= 2) break;
      rows += 1;
      curX = 16;
      curY += 20;
    }
    if (item.marker === "line") {
      parts.push(
        `<line x1="${curX}" y1="${curY}" x2="${curX + 11}" y2="${curY}" stroke="${item.color}" stroke-width="2.2" stroke-linecap="round"/>`
      );
    } else if (item.marker === "square") {
      parts.push(`<rect x="${curX + 1}" y="${curY - 4}" width="8" height="8" rx="2" fill="${item.color}"/>`);
    } else {
      parts.push(`<circle cx="${curX + 5}" cy="${curY}" r="3.8" fill="${item.color}"/>`);
    }
    parts.push(
      `<text x="${curX + 14}" y="${curY + 3.6}" fill="${mutedColor}" font-size="11" font-weight="500">${escapeSvgXml(item.label)}</text>`
    );
    curX += itemW;
  }
  return { svg: parts.join(""), heightUsed: rows * 20 + 8 };
}

export interface TreemapInputNode<T> {
  value: number;
  payload: T;
}

export interface TreemapRect<T> {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  value: number;
  payload: T;
}

/** Deterministic binary/slice-and-dice balanced treemap subdivision keeping aspect ratios compact. */
export function layoutTreemapRects<T>(
  nodes: ReadonlyArray<TreemapInputNode<T>>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  gapPx = 2
): Array<TreemapRect<T>> {
  const valid = nodes.filter((n) => n.value > 0).sort((a, b) => b.value - a.value);
  if (valid.length === 0 || x1 <= x0 || y1 <= y0) return [];
  const out: Array<TreemapRect<T>> = [];

  function partition(
    list: ReadonlyArray<TreemapInputNode<T>>,
    rx0: number,
    ry0: number,
    rx1: number,
    ry1: number
  ) {
    if (list.length === 0) return;
    if (list.length === 1) {
      out.push({ x0: rx0, y0: ry0, x1: rx1, y1: ry1, value: list[0]!.value, payload: list[0]!.payload });
      return;
    }
    const total = list.reduce((s, n) => s + n.value, 0);
    let acc = 0;
    let splitIdx = 1;
    for (let i = 0; i < list.length - 1; i++) {
      acc += list[i]!.value;
      splitIdx = i + 1;
      if (acc >= total * 0.5) break;
    }
    const leftSum = list.slice(0, splitIdx).reduce((s, n) => s + n.value, 0);
    const ratio = total > 0 ? leftSum / total : 0.5;
    const w = rx1 - rx0;
    const h = ry1 - ry0;
    const halfGap = Math.min(gapPx / 2, Math.min(w, h) * 0.08);
    if (w >= h) {
      const mid = rx0 + w * ratio;
      partition(list.slice(0, splitIdx), rx0, ry0, Math.max(rx0, mid - halfGap), ry1);
      partition(list.slice(splitIdx), Math.min(rx1, mid + halfGap), ry0, rx1, ry1);
    } else {
      const mid = ry0 + h * ratio;
      partition(list.slice(0, splitIdx), rx0, ry0, rx1, Math.max(ry0, mid - halfGap));
      partition(list.slice(splitIdx), rx0, Math.min(ry1, mid + halfGap), rx1, ry1);
    }
  }

  partition(valid, x0, y0, x1, y1);
  return out;
}
