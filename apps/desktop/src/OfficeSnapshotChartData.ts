import { children } from "@veloom/shared/OfficeWorkbookPackage.js";
import {
  attr,
  child,
  defaultTheme,
  descendants,
  flag,
  formatNumber,
  hex,
  shade,
  type Theme,
  val,
} from "./OfficeSnapshotFormats.js";
export interface ChartRange {
  values: (number | string | null)[];
  labels?: string[];
  hidden?: Set<number>;
  format?: string;
}
export interface ChartOptions {
  theme?: Theme;
  ranges?: ReadonlyMap<string, ChartRange>;
  date1904?: boolean;
}
export function fill(node: Element | undefined, theme: Theme, fallback: string) {
  if (child(node, "noFill")) return "none";
  const solid = child(node, "solidFill");
  const scheme = child(solid, "schemeClr");
  const key = attr(scheme, "val");
  const themeKey = ({ tx1: "dk1", tx2: "dk2", bg1: "lt1", bg2: "lt2" } as Record<string, string>)[key] ?? key;
  const rgb = child(solid, "srgbClr");
  const base = hex(attr(rgb, "val")) ?? hex(theme[themeKey]) ?? fallback;
  if (!hex(base)) return base;
  const source = rgb ?? scheme;
  const lum = Number(val(source, "lumMod", val(source, "shade", "100000"))) / 100000;
  const tint = Number(val(source, "tint", "100000")) / 100000;
  return shade(base, lum * tint, Number(val(source, "lumOff", "0")) / 100000 + 1 - tint);
}

function data(node: Element | undefined, options: ChartOptions, warnings: Set<string>) {
  const formula = descendants(node, "f")[0]?.textContent?.trim();
  const ref = formula ? options.ranges?.get(formula) : undefined;
  const cache = descendants(node, "lvl")[0] ?? node;
  const cached: ChartRange["values"] = [];
  const count = Number(attr(descendants(node, "ptCount")[0], "val"));
  if (count > 0 && count <= 1048576 && Number.isInteger(count)) cached.length = count;
  for (const pt of descendants(cache, "pt")) {
    const i = Number(attr(pt, "idx", String(cached.length)));
    if (!Number.isInteger(i) || i < 0 || i >= 1048576) continue;
    cached[i] = child(pt, "v")?.textContent || null;
  }
  const direct = child(node, "v")?.textContent;
  if (direct && cached.length === 0) cached.push(direct);
  const format = ref?.format || descendants(node, "formatCode")[0]?.textContent || "General";
  const values = ref?.values ?? cached;
  const labels =
    ref?.labels ??
    values.map((value) =>
      value == null
        ? ""
        : format !== "General" && Number.isFinite(Number(value))
          ? formatNumber(Number(value), format, options.date1904)
          : String(value)
    );
  const mismatch =
    !!ref &&
    !!cached.length &&
    (values.length !== cached.length ||
      values.some(
        (v, i) =>
          String(v ?? "") !== String(cached[i] ?? "") &&
          !(v != null && cached[i] != null && Number(v) === Number(cached[i]))
      ));
  if (mismatch) warnings.add("图表缓存与引用区域不同，按原系列引用的当前单元格绘制。");
  if (formula && options.ranges && !ref)
    warnings.add("部分系列引用无法从本工作簿读取，仅按文件内可用的缓存绘制。");
  return {
    values,
    labels,
    formula,
    format,
    hidden: ref?.hidden,
    source: ref ? "cells" : "cache",
    cachePoints: cached.length,
    mismatch,
  };
}
export function readChart(root: Element, options: ChartOptions) {
  const theme = { ...defaultTheme };
  for (const [key, value] of Object.entries(options.theme ?? {})) {
    const rgb = hex(value);
    if (rgb) theme[key] = rgb;
  }
  const warnings = new Set<string>();
  const chart = child(root, "chart") ?? root;
  const plot = child(chart, "plotArea");
  if (!plot) throw new Error("缺少图表绘图区");
  const title = child(chart, "title");
  const titleText =
    descendants(title, "t")
      .map((t) => t.textContent)
      .join("") ||
    data(child(title, "tx"), options, warnings).labels[0] ||
    "";
  const axes = children(plot).filter((c) => c.localName.endsWith("Ax"));
  const visibleOnly = flag(chart, "plotVisOnly", true);
  const groups = children(plot).filter((c) => c.localName.endsWith("Chart"));
  if (descendants(chart, "gradFill").length || descendants(chart, "pattFill").length)
    warnings.add("渐变或图案填充以纯色近似展示。");
  if (descendants(chart, "smooth").some((n) => attr(n, "val") === "1"))
    warnings.add("平滑曲线按数据点折线展示。");
  let index = 0;
  const series = groups.flatMap((group) => {
    const type = group.localName.replace(/(3D)?Chart$/, "");
    const ids = children(group, "axId").map((id) => attr(id, "val"));
    const linked = axes.filter((ax) => ids.includes(val(ax, "axId")));
    const yAxis =
      linked.find((ax) => ax.localName === "valAx" && ["l", "r"].includes(val(ax, "axPos"))) ??
      linked.find((ax) => ax.localName === "valAx");
    const xAxis = linked.find((ax) => ax !== yAxis);
    if (group.localName.includes("3D")) warnings.add("三维图表以二维投影展示。");
    if (!["line", "bar", "area", "scatter", "bubble", "pie", "doughnut"].includes(type))
      warnings.add("暂不能绘制图表类型 " + group.localName + "。");
    const entries = children(group, "ser").sort((a, b) => Number(val(a, "order")) - Number(val(b, "order")));
    return entries.map((ser, order) => {
      const key = index++;
      const x = data(child(ser, "cat") ?? child(ser, "xVal"), options, warnings);
      const y = data(child(ser, "val") ?? child(ser, "yVal"), options, warnings);
      const name = data(child(ser, "tx"), options, warnings).labels[0] || "系列 " + (key + 1);
      const sp = child(ser, "spPr"),
        line = child(sp, "ln");
      const color = fill(
        type === "line" || type === "scatter" ? line : sp,
        theme,
        theme["accent" + ((key % 6) + 1)]
      );
      const dataLabels = child(ser, "dLbls") ?? child(group, "dLbls");
      const size = type === "bubble" ? data(child(ser, "bubbleSize"), options, warnings) : undefined;
      const points = [];
      const zeroBlank = val(chart, "dispBlanksAs") === "zero";
      for (let i = 0; i < y.values.length; i++) {
        if (visibleOnly && (x.hidden?.has(i) || y.hidden?.has(i))) continue;
        const raw = y.values[i];
        const value = raw == null || raw === "" || !Number.isFinite(Number(raw)) ? null : Number(raw);
        points.push({
          i,
          category: x.labels[i] ?? String(i + 1),
          x: Number(x.values[i] ?? i + 1),
          value: value ?? (zeroBlank ? 0 : null),
          size: Number(size?.values[i]),
        });
      }
      const colors = new Map<number, string>();
      for (const pt of children(ser, "dPt"))
        colors.set(Number(val(pt, "idx")), fill(child(pt, "spPr"), theme, color));
      if (!points.some((p) => p.value != null)) warnings.add(name + " 没有可绘制的数值。");
      const facts = {
        name,
        type,
        axis: val(yAxis, "axPos"),
        categoryFormula: x.formula,
        valueFormula: y.formula,
        source: y.source,
        points: y.values.length,
        visiblePoints: points.length,
        firstValue: points[0]?.value,
        lastValue: points.at(-1)?.value,
        cachePoints: y.cachePoints,
        cacheMismatch: x.mismatch || y.mismatch,
      };
      return {
        name,
        group,
        type,
        ser,
        sp,
        line,
        order,
        count: entries.length,
        color,
        colors,
        key,
        style: val(group, "grouping"),
        xAxis,
        yAxis,
        points,
        dataLabels,
        facts,
        format: y.format,
      };
    });
  });
  if (!series.length) warnings.add("未找到可绘制的图表系列。");
  if (descendants(chart, "trendline").length || descendants(chart, "errBars").length)
    warnings.add("未绘制趋势线或误差线。");
  return { root, theme, chart, plot, title, titleText, series, warnings };
}
export type NativeChart = ReturnType<typeof readChart>;
export type NativeSeries = NativeChart["series"][number];
