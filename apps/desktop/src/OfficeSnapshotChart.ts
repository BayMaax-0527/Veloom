import { chartLabelWidth, escapeSvgXml as esc, fitChartLabel } from "@veloom/shared/charts/ChartFormat.js";
import { DOMParser } from "@xmldom/xmldom";
import {
  type ChartOptions,
  fill,
  type NativeChart,
  type NativeSeries,
  readChart,
} from "./OfficeSnapshotChartData.js";
import { attr, child, descendants, flag, formatNumber, val } from "./OfficeSnapshotFormats.js";

const round = (x: number) => Math.round(x * 100) / 100;
const line = (x: number, y: number, x2: number, y2: number, stroke = "#DADADA", size = 1) =>
  `<line x1="${round(x)}" y1="${round(y)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${stroke}" stroke-width="${size}"/>`;
const text = (
  x: number,
  y: number,
  value: string,
  anchor = "middle",
  size = 12,
  color = "#555555",
  extra = ""
) =>
  `<text x="${round(x)}" y="${round(y)}" fill="${color}" font-size="${size}" text-anchor="${anchor}" dominant-baseline="central" ${extra}>${esc(value)}</text>`;
const rect = (x: number, y: number, w: number, h: number, color: string, border = "none") =>
  `<rect x="${round(x)}" y="${round(y)}" width="${round(w)}" height="${round(h)}" fill="${color}" stroke="${border}"/>`;
const circle = (x: number, y: number, r: number, color: string) =>
  `<circle cx="${round(x)}" cy="${round(y)}" r="${round(r)}" fill="${color}"/>`;
const titleOf = (axis?: Element) =>
  descendants(child(axis, "title"), "t")
    .map((t) => t.textContent)
    .join("");
const visible = (axis?: Element) => !flag(axis, "delete") && val(axis, "tickLblPos") !== "none";
const pointColor = (s: NativeSeries, i: number, chart: NativeChart) =>
  s.colors.get(i) ??
  (flag(s.group, "varyColors", ["pie", "doughnut"].includes(s.type))
    ? chart.theme["accent" + ((i % 6) + 1)]
    : s.color);

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
function layout(node: Element | undefined, box: Box, width: number, height: number) {
  const manual = child(child(node, "layout"), "manualLayout");
  if (!manual) return;
  for (const key of ["x", "y", "w", "h"] as const) {
    const value = val(manual, key);
    if (!value) continue;
    const offset = Number(value) * (key === "x" || key === "w" ? width : height);
    box[key] =
      (key === "x" || key === "y") && val(manual, key + "Mode") === "factor" ? box[key] + offset : offset;
  }
}

function legend(chart: NativeChart, b: Box, width: number, height: number) {
  const node = child(chart.chart, "legend");
  if (!node || !chart.series.length) return "";
  const first = chart.series[0];
  const font = typography(node, chart),
    lineHeight = font.size + 8;
  const keys = ["pie", "doughnut"].includes(first.type)
    ? first.points.map((p) => ({ name: p.category, color: pointColor(first, p.i, chart) }))
    : chart.series.map((s) => ({
        name: s.name,
        color: s.color === "none" ? chart.theme["accent" + ((s.key % 6) + 1)] : s.color,
      }));
  const pos = val(node, "legendPos", "r"),
    side = ["l", "r", "tr"].includes(pos);
  const w = Math.min(
    side ? b.w * 0.35 : b.w,
    keys.reduce((v, k) => Math.max(v, chartLabelWidth(k.name, font.size) + 29), 0)
  );
  const columns = side ? 1 : Math.max(1, Math.floor(b.w / Math.max(1, w)));
  const h = Math.ceil(keys.length / columns) * lineHeight;
  const area = {
    x: side ? (pos === "l" ? b.x : b.x + b.w - w) : b.x + (b.w - w * Math.min(keys.length, columns)) / 2,
    y: side ? (pos === "tr" ? b.y : b.y + (b.h - h) / 2) : pos === "t" ? b.y : b.y + b.h - h,
    w,
    h,
  };
  layout(node, area, width, height);
  if (!flag(node, "overlay")) {
    if (side) {
      b.w -= w;
      if (pos === "l") b.x += w;
    } else {
      b.h -= h;
      if (pos === "t") b.y += h;
    }
  }
  return keys
    .map((k, i) => {
      const x = area.x + (i % columns) * w,
        y = area.y + Math.floor(i / columns) * lineHeight + lineHeight / 2;
      return (
        rect(x + 3, y - 5, 10, 10, k.color) +
        text(x + 18, y, fitChartLabel(k.name, Math.max(w - 18, 1), font.size), "start", font.size, font.color)
      );
    })
    .join("");
}

function scales(series: NativeSeries[], axis: Element | undefined, xAxis = false) {
  let min = Infinity,
    max = -Infinity;
  for (const s of series)
    for (const p of s.points) {
      const n = xAxis ? p.x : p.value;
      if (n == null || !Number.isFinite(n)) continue;
      min = Math.min(n, min);
      max = Math.max(n, max);
    }
  if (!Number.isFinite(min)) {
    min = 0;
    max = 1;
  }
  const scaling = child(axis, "scaling"),
    reverse = val(scaling, "orientation") === "maxMin";
  const base = Number(val(scaling, "logBase"));
  if (base > 1) {
    min = Number(val(scaling, "min", String(min > 0 ? min : 1)));
    max = Number(val(scaling, "max", String(max > min ? max : min * base)));
  }
  if (!xAxis && base <= 1) {
    for (const s of series) {
      if (s.style === "stacked" || s.style === "percentStacked")
        s.points.forEach((p, i) => {
          const n = stack(s, i, series);
          min = Math.min(n.end, min);
          max = Math.max(n.end, max);
        });
    }
    if (series.every((s) => s.style === "percentStacked")) {
      min = min < 0 ? -1 : 0;
      max = 1;
    } else if (series.some((s) => ["bar", "area"].includes(s.type)) || min < max * 0.83 || min === max) {
      min = Math.min(0, min);
      max = Math.max(0, max);
    }
  }
  if (max <= min) {
    min = Math.min(0, min);
    max = Math.max(max, min + 1);
  }
  const axisSpan = Number(val(scaling, "max", String(max))) - Number(val(scaling, "min", String(min)));
  const span = (axisSpan > 0 ? axisSpan : max - min) / 5;
  const unit = 10 ** Math.floor(Math.log10(span));
  const step =
    Number(val(axis, "majorUnit")) ||
    [1, 2, 5, 10].reduce((best, value) =>
      Math.abs(value * unit - span) < Math.abs(best * unit - span) ? value : best
    ) * unit;
  const log = (n: number) => Math.log(n) / Math.log(base);
  min = Number(
    val(scaling, "min", String(base > 1 ? base ** Math.floor(log(min)) : Math.floor(min / step) * step))
  );
  max = Number(
    val(scaling, "max", String(base > 1 ? base ** Math.ceil(log(max)) : Math.ceil(max / step) * step))
  );
  const fraction = (n: number) => {
    const raw = base > 1 ? log(n / min) / log(max / min) : (n - min) / (max - min);
    return reverse ? 1 - raw : raw;
  };
  const ticks = [];
  const code = attr(
    child(axis, "numFmt"),
    "formatCode",
    series[0]?.style === "percentStacked" ? "0%" : "General"
  );
  // Close tick marks become indistinguishable. Keep the axis scale while thinning their labels.
  const skip = Math.max(1, Math.ceil((base > 1 ? log(max / min) : (max - min) / step) / 100));
  if (max > min && step > 0)
    for (let i = 0; i <= 100; i++) {
      const n = base > 1 ? min * base ** (i * skip) : min + step * i * skip;
      if (n > max + step * 1e-6) break;
      ticks.push({ fraction: fraction(n), label: formatNumber(Number(n.toPrecision(10)), code) });
    }
  return { ticks, fraction };
}
function stack(s: NativeSeries, i: number, series: NativeSeries[]) {
  const n = s.points[i]?.value ?? 0;
  if (s.style !== "stacked" && s.style !== "percentStacked") return { start: 0, end: n };
  let start = 0,
    total = 0;
  for (const other of series) {
    if (other.group !== s.group) continue;
    const value = other.points[i]?.value ?? 0;
    if (other.order < s.order && (n < 0 ? value < 0 : value >= 0)) start += value;
    total += Math.abs(value);
  }
  const div = s.style === "percentStacked" ? total || 1 : 1;
  return { start: start / div, end: (start + n) / div };
}
function label(s: NativeSeries, i: number, ratio?: number) {
  const p = s.points[i],
    dl = s.dataLabels;
  if (!dl || p.value == null) return "";
  return [
    flag(dl, "showSerName") ? s.name : null,
    flag(dl, "showCatName") ? p.category : null,
    flag(dl, "showVal") ? formatNumber(p.value, attr(child(dl, "numFmt"), "formatCode", s.format)) : null,
    flag(dl, "showPercent") && ratio != null ? formatNumber(ratio, "0%") : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function circular(chart: NativeChart, b: Box) {
  const { series } = chart,
    cx = b.x + b.w / 2,
    cy = b.y + b.h / 2;
  const radius = Math.min(b.w, b.h) * 0.46;
  const hole = series[0].type === "pie" ? 0 : (radius * Number(val(series[0].group, "holeSize", "50"))) / 100;
  const polar = (r: number, a: number) => [round(cx + r * Math.cos(a)), round(cy + r * Math.sin(a))];
  return series
    .map((s, k) => {
      const sum = s.points.reduce((a, p) => a + Math.abs(p.value ?? 0), 0);
      const inner = hole + ((radius - hole) * k) / series.length,
        outer = hole + ((radius - hole) * (k + 1)) / series.length;
      let angle = ((Number(val(s.group, "firstSliceAng")) - 90) * Math.PI) / 180;
      return s.points
        .map((p, i) => {
          if (!p.value || !sum) return "";
          const ratio = Math.abs(p.value) / sum;
          const from = angle;
          angle += Math.min(ratio, 0.9999) * Math.PI * 2;
          const to = angle,
            large = Number(ratio > 0.5);
          const d = `M${polar(outer, from)} A${outer} ${outer} 0 ${large} 1 ${polar(outer, to)} L${polar(inner, to)} ${inner ? `A${inner} ${inner} 0 ${large} 0 ${polar(inner, from)}` : ""} Z`;
          const lbl = label(s, i, ratio),
            [x, y] = polar((outer * 2 + inner) / 3, (from + to) / 2);
          return (
            `<path d="${d}" fill="${pointColor(s, p.i, chart)}" stroke="white"/>` +
            (lbl ? text(x, y, lbl) : "")
          );
        })
        .join("");
    })
    .join("");
}

function typography(node: Element | undefined, chart: NativeChart) {
  const run =
    descendants(child(node, "txPr"), "defRPr")[0] ?? descendants(child(chart.root, "txPr"), "defRPr")[0];
  return { size: Number(attr(run, "sz", "900")) / 75, color: fill(run, chart.theme, "#555555") };
}
function cartesian(chart: NativeChart, b: Box, width: number, height: number) {
  const { series, theme } = chart;
  const main = series.reduce((a, s) => (s.points.length > a.points.length ? s : a));
  const count = Math.max(1, main.points.length);
  const horizontal = series.some((s) => val(s.group, "barDir") === "bar");
  const xy = series.some((s) => s.type === "scatter" || s.type === "bubble");
  const numericX = xy ? scales(series, main.xAxis, true) : undefined;
  const set = [...new Set(series.map((s) => s.yAxis))];
  const axes = set.map((axis) => {
    const members = series.filter((s) => s.yAxis === axis);
    const scale = scales(members, axis);
    const right = val(axis, "axPos") === (horizontal ? "t" : "r");
    const title = titleOf(axis);
    const font = typography(axis, chart);
    if (visible(axis)) {
      const delta =
        (horizontal
          ? font.size + 12
          : scale.ticks.reduce((w, t) => Math.max(w, chartLabelWidth(t.label, font.size) + 12), 15)) +
        (title ? 20 : 0);
      if (horizontal) {
        b.h -= delta;
        if (right) b.y += delta;
      } else {
        b.w -= delta;
        if (!right) b.x += delta;
      }
    }
    return { axis, scale, right, title, font };
  });
  const xTitle = titleOf(main.xAxis);
  const xf = typography(main.xAxis, chart);
  if (visible(main.xAxis)) {
    if (horizontal) {
      const delta = Math.min(
        b.w * 0.35,
        main.points.reduce((w, p) => Math.max(w, chartLabelWidth(p.category, xf.size) + 11), 16)
      );
      b.x += delta;
      b.w -= delta;
    } else {
      b.h -= xf.size + (xTitle ? 32 : 12);
      b.w -= 12;
    }
  }
  layout(chart.plot, b, width, height);
  const { x, y, w, h } = b;
  if (w <= 0 || h <= 0) {
    chart.warnings.add("图表区域不足以显示坐标轴和数据。");
    return "";
  }
  let grid = rect(x, y, w, h, fill(child(chart.plot, "spPr"), theme, "none"));
  const vx = (f: number) => x + w * f,
    vy = (f: number) => y + h * (1 - f);
  for (const { axis, scale, right, title, font } of axes) {
    const gridlines = child(axis, "majorGridlines");
    const stroke = fill(child(child(gridlines, "spPr"), "ln"), theme, "#DADADA");
    const offset = right ? 1 : 0;
    for (const t of scale.ticks) {
      const a = vx(t.fraction),
        b = vy(t.fraction);
      if (gridlines || !axis)
        grid += horizontal ? line(a, y, a, y + h, stroke) : line(x, b, x + w, b, stroke);
      if (visible(axis))
        grid += horizontal
          ? text(
              a,
              vy(offset) + (right ? -1 : 1) * (font.size / 2 + 7),
              t.label,
              "middle",
              font.size,
              font.color
            )
          : text(vx(offset) + (right ? 7 : -7), b, t.label, right ? "start" : "end", font.size, font.color);
    }
    if (title && visible(axis)) {
      const dx = right ? width - 12 : 12,
        dy = vy(0.5);
      grid += horizontal
        ? text(vx(0.5), vy(offset) + (right ? -32 : 32), title)
        : text(dx, dy, title, "middle", 13, "#555555", `transform="rotate(-90 ${dx} ${dy})"`);
    }
  }
  const between = series.some((s) => s.type === "bar") || val(main.yAxis, "crossBetween") === "between";
  const reverse = val(child(main.xAxis, "scaling"), "orientation") === "maxMin";
  const category = (i: number) => {
    const f = between || count === 1 ? (i + 0.5) / count : i / (count - 1);
    return reverse ? 1 - f : f;
  };
  const blankMode = val(chart.chart, "dispBlanksAs", "gap");
  if (visible(main.xAxis)) {
    const ticks =
      numericX?.ticks ?? main.points.map((p, i) => ({ fraction: category(i), label: p.category }));
    const max = ticks.reduce((v, t) => Math.max(v, chartLabelWidth(t.label, xf.size) + 7), 16);
    const skip =
      Number(val(main.xAxis, "tickLblSkip")) ||
      Math.max(
        1,
        Math.ceil((ticks.length * (horizontal ? xf.size + 4 : Math.min(max, 120))) / (horizontal ? h : w))
      );
    ticks.forEach((t, i) => {
      if (i % skip !== 0) return;
      grid += horizontal
        ? text(
            x - 6,
            vy(t.fraction),
            fitChartLabel(t.label, Math.max(8, x - 8), xf.size),
            "end",
            xf.size,
            xf.color
          )
        : text(
            vx(t.fraction),
            y + h + xf.size / 2 + 8,
            fitChartLabel(t.label, Math.max(12, (w * skip) / ticks.length - 3), xf.size),
            "middle",
            xf.size,
            xf.color
          );
    });
    if (xTitle && !horizontal) grid += text(vx(0.5), y + h + xf.size + 23, xTitle, "middle", 13);
  }
  let graphics = "",
    labels = "";
  const order = [...series].sort((a, b) => Number(b.type === "bar") - Number(a.type === "bar"));
  for (const s of order) {
    const scale = axes.find((a) => a.axis === s.yAxis)!.scale;
    const marker = child(s.ser, "marker");
    const font = typography(s.dataLabels, chart);
    const labelPos = val(s.dataLabels, "dLblPos");
    const showMarkers =
      val(marker, "symbol") !== "none" &&
      (!!marker ||
        flag(s.group, "marker") ||
        (s.type === "scatter" && !["line", "smooth", "none"].includes(val(s.group, "scatterStyle"))));
    let path: number[][] = [],
      base: number[][] = [],
      markers = "";
    const emit = () => {
      if (!path.length) return;
      const points = path.map((pair) => pair.join(",")).join(" ");
      if (s.type === "area")
        graphics += `<polygon points="${points} ${base
          .reverse()
          .map((p) => p.join(","))
          .join(" ")}" fill="${s.color}"/>`;
      else if (
        s.type !== "bubble" &&
        !(s.type === "scatter" && ["marker", "none"].includes(val(s.group, "scatterStyle")))
      ) {
        const dash = val(s.line, "prstDash", "solid");
        graphics += `<polyline points="${points}" stroke="${s.color}" stroke-width="${Number(attr(s.line, "w", "23813")) / 9525}" stroke-linejoin="round" fill="none"${dash !== "solid" ? ' stroke-dasharray="6 4"' : ""}/>`;
      }
      path = [];
      base = [];
    };
    const sizeMax =
      s.type === "bubble" ? s.points.reduce((m, p) => Math.max(m, Math.abs(p.size) || 0), 1) : 1;
    s.points.forEach((p, i) => {
      if (p.value == null || (numericX && !Number.isFinite(p.x))) {
        if (blankMode !== "span") emit();
        return;
      }
      const levels = stack(s, i, series);
      const pos = numericX ? numericX.fraction(p.x) : category(i);
      const a = scale.fraction(levels.end),
        start = scale.fraction(levels.start);
      if (!Number.isFinite(pos) || !Number.isFinite(a)) return;
      let px = horizontal ? vx(a) : vx(pos),
        py = horizontal ? vy(pos) : vy(a);
      let labelX = px,
        labelY = py - font.size / 2 - 5;
      const color = pointColor(s, p.i, chart);
      if (s.type === "bar") {
        const stacked = s.style === "stacked" || s.style === "percentStacked";
        const n = stacked ? 1 : s.count;
        const gap = Number(val(s.group, "gapWidth", "150")) / 100;
        const size = (horizontal ? h : w) / count / (n + gap);
        const adjust = stacked ? 0 : (s.order - (n - 1) / 2) * size;
        const bottom = Number.isFinite(start) ? start : 0;
        if (horizontal) {
          py += adjust;
          graphics += rect(Math.min(px, vx(bottom)), py - size / 2, Math.abs(px - vx(bottom)), size, color);
          labelX = px + (p.value < 0 ? -15 : 15);
          labelY = py;
        } else {
          px += adjust;
          graphics += rect(px - size / 2, Math.min(py, vy(bottom)), size, Math.abs(py - vy(bottom)), color);
          labelX = px;
          labelY = py + (p.value < 0 ? 1 : -1) * (font.size / 2 + 5);
        }
      } else {
        path.push([round(px), round(py)]);
        base.push([round(px), round(vy(Number.isFinite(start) ? start : 0))]);
        if (showMarkers || s.type === "bubble") {
          const r =
            s.type === "bubble"
              ? Math.sqrt(Math.abs(p.size || 1) / sizeMax) * Math.min(w, h) * 0.12
              : (Number(val(marker, "size", "5")) * 2) / 3;
          labelY -= r;
          const paint = fill(
            child(marker, "spPr"),
            theme,
            color === "none" ? theme["accent" + ((s.key % 6) + 1)] : color
          );
          markers +=
            val(marker, "symbol") === "square"
              ? rect(px - r, py - r, 2 * r, 2 * r, paint)
              : circle(px, py, r, paint);
        }
      }
      const labelText = label(s, i);
      if (labelText && pos >= 0 && pos <= 1 && a >= 0 && a <= 1) {
        const half = chartLabelWidth(labelText, font.size) / 2;
        if (labelPos === "b") labelY = py + Math.abs(py - labelY);
        if (labelPos === "r" || labelPos === "l") {
          labelX = px + (labelPos === "l" ? -1 : 1) * (half + 10);
          labelY = py;
        }
        if (labelPos === "ctr") {
          labelY = py;
          labelX = px;
          if (s.type === "bar" && Number.isFinite(start)) {
            if (horizontal) labelX = (px + vx(start)) / 2;
            else labelY = (py + vy(start)) / 2;
          }
        }
        labels += text(
          Math.min(width - half - 3, Math.max(half + 3, labelX)),
          labelY,
          labelText,
          "middle",
          font.size,
          font.color
        );
      }
    });
    emit();
    graphics += markers;
  }
  return (
    grid +
    `<svg x="${x - 2}" y="${y - 3}" width="${w + 4}" height="${h + 6}" viewBox="${x - 2} ${y - 3} ${w + 4} ${h + 6}" overflow="hidden">${graphics}</svg>` +
    labels
  );
}

export function renderSnapshotChart(
  root: Element,
  width: number,
  height: number,
  options: ChartOptions = {}
) {
  const chart = readChart(root, options);
  const { title, titleText, theme, warnings } = chart;
  const frame = child(root, "spPr");
  const color = fill(frame, theme, "#FFFFFF");
  const b = { x: 12, y: 14, w: width - 24, h: height - 26 };
  let overlay = "";
  if (titleText) {
    const run = descendants(title, "rPr")[0] ?? descendants(title, "defRPr")[0];
    const size = Number(attr(run, "sz", "1400")) / 75;
    const box = { x: b.x, y: b.y, w: b.w, h: size + 7 };
    layout(title, box, width, height);
    overlay = text(
      box.x + box.w / 2,
      box.y + box.h / 2,
      fitChartLabel(titleText, box.w, size),
      "middle",
      size,
      fill(run, theme, "#404040"),
      attr(run, "b") === "1" ? 'font-weight="bold"' : ""
    );
    if (!flag(title, "overlay")) {
      b.y += box.h + 8;
      b.h -= box.h + 8;
    }
  }
  overlay += legend(chart, b, width, height);
  const facts = { title: titleText, series: chart.series.map((s) => s.facts) };
  const series = chart.series.filter((s) =>
    ["pie", "doughnut", "bar", "line", "area", "scatter", "bubble"].includes(s.type)
  );
  chart.series = series;
  const body = series.length
    ? ["pie", "doughnut"].includes(series[0].type)
      ? circular(chart, b)
      : cartesian(chart, b, width, height)
    : "";
  const html = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="display:block;overflow:hidden;font-family:Calibri,Arial,sans-serif">${rect(0.5, 0.5, width - 1, height - 1, color, fill(child(frame, "ln"), theme, "#D9D9D9"))}${body}${overlay}</svg>`;
  return { html, warnings: [...warnings], facts };
}
export function snapshotChart(xml: string, width: number, height: number, options: ChartOptions = {}) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error("图表含无效的 XML 声明。");
  const root = new DOMParser().parseFromString(xml, "application/xml").documentElement;
  return renderSnapshotChart(root, width, height, options);
}
