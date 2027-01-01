import {
  adaptiveCellLabelColor,
  chartColorScale,
  chartPaletteForScheme,
  chartSchemeColor,
  chartTintedSurface,
  mixHex,
  plotPaint,
  type ChartDataScheme,
} from "./ChartColors.js";
import {
  chartCategoryLabel,
  chartLabelWidth,
  chartPlotNumber,
  chartRichNumberFormat,
  chartValueSuffix,
  descendingChartValue,
  escapeSvgXml,
  fitChartLabel,
} from "./ChartFormat.js";
import {
  monotoneCubicSvgPath,
  niceLinearTicks,
  nicePlotExtent,
  normalizeChartRows,
  renderSvgLegendRow,
  topRoundedBarPath,
  type ChartInteractiveHotspot,
  type Point2D,
  type RenderedChartScene,
} from "./ChartLayout.js";
import { computeVeloomChartCategoryColors, type VeloomChartBlock } from "./ChartSchema.js";

function linearQuantile(sortedAsc: readonly number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const pos = (sortedAsc.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sortedAsc[base + 1];
  return next !== undefined ? sortedAsc[base]! + rest * (next - sortedAsc[base]!) : sortedAsc[base]!;
}

export function renderDistributionChartBody(
  block: VeloomChartBlock,
  scheme: ChartDataScheme,
  width: number
): Omit<RenderedChartScene, "fullSvg"> {
  const { definition, data } = block;
  const paint = plotPaint(scheme);
  const dark = scheme === "dark";
  const palette = chartPaletteForScheme(scheme);
  const { rows, fields, categories } = normalizeChartRows(block);
  const colorMap = computeVeloomChartCategoryColors(block);
  const primaryY = definition.yFields[0]!;
  const primaryField = fields.get(primaryY.field);
  const precision = definition.precision ?? 2;
  const isPctField = primaryField?.type === "percentage";
  const unit = chartValueSuffix(definition.unit, primaryField?.type);
  const compact = width < 400;

  // === HEATMAP (2D Matrix + WCAG Luminance Ink + Peak Dot + Ramp Legend) ===
  if (definition.type === "heatmap") {
    const xCols = [...new Set(rows.map((r) => r.xLabel))];
    const yRows = [...new Set(rows.map((r) => r.seriesValue))];
    const validVals = rows.flatMap((r) => (r.y === null ? [] : [r.y]));
    const minVal = validVals.length ? Math.min(...validVals) : 0;
    const maxVal = validVals.length ? Math.max(...validVals) : 1;
    const ramp = chartColorScale(
      [minVal, maxVal],
      definition.colorMeaning === "deviation" ? definition.center : undefined,
      scheme
    );

    const cellH = 34;
    const legendH = 26;
    const padB = 32;
    const height = Math.max(150, legendH + yRows.length * cellH + padB);
    const padL = Math.min(
      Math.floor(width * 0.26),
      Math.max(58, ...yRows.map((yr) => Math.ceil(chartLabelWidth(yr, 11)) + 14))
    );
    const padR = 14;
    const gridW = Math.max(80, width - padL - padR);
    const cellW = gridW / Math.max(1, xCols.length);

    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    // Top ramp swatch legend
    const swatchW = 14;
    const rampTotalW = ramp.legend.length * (swatchW + 2);
    const minStr = chartRichNumberFormat(minVal, precision, isPctField ? "percent" : "number");
    const maxStr = chartRichNumberFormat(maxVal, precision, isPctField ? "percent" : "number");
    const legendRight = width - padR;
    const maxStrW = Math.ceil(chartLabelWidth(maxStr, 10));
    const swatchStartX = legendRight - maxStrW - 6 - rampTotalW;
    els.push(
      `<text x="${(swatchStartX - 6).toFixed(2)}" y="16" fill="${paint.muted}" font-size="10" text-anchor="end">${escapeSvgXml(minStr)}</text>`
    );
    ramp.legend.forEach((hex, si) => {
      els.push(
        `<rect x="${(swatchStartX + si * (swatchW + 2)).toFixed(2)}" y="7" width="${swatchW}" height="10" rx="2" fill="${hex}"/>`
      );
    });
    els.push(
      `<text x="${legendRight}" y="16" fill="${paint.muted}" font-size="10" text-anchor="end">${escapeSvgXml(maxStr)}</text>`
    );

    const cellMap = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      cellMap.set(`${r.seriesValue}\u0000${r.xLabel}`, r);
    }

    yRows.forEach((yr, yi) => {
      const cy = legendH + yi * cellH + cellH / 2;
      els.push(
        `<text x="${padL - 8}" y="${(cy + 4).toFixed(2)}" fill="${paint.ink}" font-size="11" font-weight="500" text-anchor="end">${escapeSvgXml(fitChartLabel(yr, padL - 12, 11))}</text>`
      );
      xCols.forEach((xc, xi) => {
        const cx0 = padL + xi * cellW;
        const cy0 = legendH + yi * cellH;
        const entry = cellMap.get(`${yr}\u0000${xc}`);
        if (!entry || entry.y === null) {
          els.push(
            `<rect x="${(cx0 + 1.5).toFixed(2)}" y="${(cy0 + 1.5).toFixed(2)}" width="${Math.max(2, cellW - 3).toFixed(2)}" height="${cellH - 3}" rx="5" fill="${paint.subtle}"/>`
          );
          return;
        }
        const fillHex = ramp.color(entry.y);
        const inkHex = adaptiveCellLabelColor(fillHex);
        const isPeak = validVals.length > 1 && entry.y === maxVal && maxVal > minVal;
        els.push(
          `<rect x="${(cx0 + 1.5).toFixed(2)}" y="${(cy0 + 1.5).toFixed(2)}" width="${Math.max(2, cellW - 3).toFixed(2)}" height="${cellH - 3}" rx="5" fill="${fillHex}"/>`
        );
        if (isPeak && cellW >= 26) {
          els.push(
            `<circle cx="${(cx0 + cellW - 7).toFixed(2)}" cy="${(cy0 + 7).toFixed(2)}" r="2.2" fill="${inkHex}" fill-opacity="0.85"/>`
          );
        }
        if (cellW >= 34) {
          els.push(
            `<text x="${(cx0 + cellW / 2).toFixed(2)}" y="${(cy + 4).toFixed(2)}" fill="${inkHex}" font-size="10.5" font-weight="${isPeak ? 600 : 500}" text-anchor="middle">${escapeSvgXml(fitChartLabel(entry.valueLabel, cellW - 8, 10.5))}</text>`
          );
        }
        hotspots.push({
          id: `hm-${yi}-${xi}`,
          shape: "rect",
          x: cx0 + 1.5,
          y: cy0 + 1.5,
          width: Math.max(8, cellW - 3),
          height: cellH - 3,
          title: `${yr} × ${xc}`,
          color: fillHex,
          items: [{ name: primaryY.label ?? primaryField?.name ?? "数值", value: entry.valueLabel + unit }],
          summaryText: `${yr} / ${xc}：${entry.valueLabel}${unit}`,
        });
      });
    });

    const colStep = xCols.length > 10 ? Math.ceil(xCols.length / 7) : 1;
    xCols.forEach((xc, xi) => {
      if (xi % colStep !== 0 && xi !== xCols.length - 1) return;
      const cx = padL + (xi + 0.5) * cellW;
      els.push(
        `<text x="${cx.toFixed(2)}" y="${legendH + yRows.length * cellH + 18}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(xc, Math.max(28, cellW * colStep - 4), 10.5))}</text>`
      );
    });

    return { kind: "heatmap", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === PARETO (Descending Vital-Few vs Trivial-Many Bars + Cumulative % Smooth Curve + Threshold Line) ===
  if (definition.type === "pareto") {
    const secondY = definition.yFields[1];
    const items = data.rows
      .map((rawRow, idx) => ({
        idx,
        label: chartCategoryLabel(rawRow[definition.xField]),
        rawVal: rawRow[primaryY.field] ?? null,
        val: chartPlotNumber(rawRow[primaryY.field]) ?? 0,
        explicitCum: secondY ? chartPlotNumber(rawRow[secondY.field]) : null,
      }))
      .sort((a, b) => descendingChartValue(a.rawVal, b.rawVal));

    const total = Math.max(
      1e-9,
      items.reduce((s, it) => s + Math.max(0, it.val), 0)
    );
    const secondField = secondY ? fields.get(secondY.field) : undefined;
    const secondIsPct = secondField?.type === "percentage";
    const explicitCums = items.map((it) => it.explicitCum).filter((v): v is number => v !== null);
    const allHaveExplicitCum = explicitCums.length === items.length && items.length > 0;
    const explicitCumIsMonotonic =
      allHaveExplicitCum && explicitCums.every((v, i) => i === 0 || v >= explicitCums[i - 1]! - 1e-9);
    const explicitCumIsFraction =
      secondIsPct ||
      (explicitCums.length > 0 && Math.max(...explicitCums) <= 1.0001 && Math.min(...explicitCums) >= 0);
    const threshold = definition.threshold ?? 80;
    let running = 0;
    let crossedPrev = false;
    const enriched = items.map((it) => {
      running += Math.max(0, it.val);
      const rawCum =
        explicitCumIsMonotonic && it.explicitCum !== null
          ? explicitCumIsFraction
            ? it.explicitCum * 100
            : it.explicitCum
          : (running / total) * 100;
      const cumPct = Math.min(100, Math.max(0, rawCum));
      const isVital = !crossedPrev;
      if (cumPct >= threshold - 1e-6) crossedPrev = true;
      return {
        ...it,
        cumPct,
        isVital,
        valFormatted: chartRichNumberFormat(it.rawVal, precision, isPctField ? "percent" : "number") + unit,
        cumFormatted: `${cumPct.toFixed(1)}%`,
      };
    });

    const primaryCol = palette[0]!;
    const tailCol = dark ? "#4A566B" : "#B9C5D6";
    const lineCol = palette[3]!; // Apricot Gold
    const legend = renderSvgLegendRow(
      [
        { label: `核心贡献项 (≤${threshold}%)`, color: primaryCol, marker: "square" },
        { label: "长尾项", color: tailCol, marker: "square" },
        { label: "累计占比 (%)", color: lineCol, marker: "line" },
      ],
      width,
      4,
      paint.muted
    );

    const height = compact ? 242 : 268;
    const padT = 16 + legend.heightUsed;
    const padB = 34;
    const padL = compact ? 46 : 58;
    const padR = 46;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const leftDom = nicePlotExtent(
      enriched.map((e) => e.val),
      true,
      compact ? 3 : 4
    );
    const syLeft = (v: number) =>
      padT + plotH - ((v - leftDom[0]) / Math.max(1e-9, leftDom[1] - leftDom[0])) * plotH;
    const syPct = (pct: number) => padT + plotH - (pct / 100) * plotH;

    const defs: string[] = [
      `<linearGradient id="parVitalGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${primaryCol}" stop-opacity="0.94"/><stop offset="100%" stop-color="${primaryCol}" stop-opacity="0.52"/></linearGradient>`,
      `<linearGradient id="parTailGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${tailCol}" stop-opacity="0.72"/><stop offset="100%" stop-color="${tailCol}" stop-opacity="0.34"/></linearGradient>`,
    ];
    const els: string[] = [legend.svg];
    const hotspots: ChartInteractiveHotspot[] = [];

    for (const yt of niceLinearTicks(leftDom, compact ? 3 : 4)) {
      const py = syLeft(yt);
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }
    for (const pt of [0, 50, threshold, 100].filter((v, i, arr) => arr.indexOf(v) === i)) {
      const py = syPct(pt);
      els.push(
        `<text x="${padL + plotW + 6}" y="${(py + 3.5).toFixed(2)}" fill="${pt === threshold ? lineCol : paint.faint}" font-size="10" font-weight="${pt === threshold ? 600 : 400}">${pt}%</text>`
      );
    }

    const threshY = syPct(threshold);
    els.push(
      `<line x1="${padL}" y1="${threshY.toFixed(2)}" x2="${padL + plotW}" y2="${threshY.toFixed(2)}" stroke="${lineCol}" stroke-dasharray="4 3" stroke-opacity="0.75" stroke-width="1.2"/>`,
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );

    const slot = plotW / Math.max(1, enriched.length);
    const barW = Math.min(32, Math.max(8, slot * 0.6));
    const zeroY = syLeft(0);
    const curvePts: Point2D[] = [];
    const labelStep = enriched.length > 10 ? Math.ceil(enriched.length / 7) : 1;

    enriched.forEach((it, i) => {
      const cx = padL + (i + 0.5) * slot;
      const bx = cx - barW / 2;
      const vy = syLeft(it.val);
      const bh = Math.max(1.5, zeroY - vy);
      els.push(
        `<path d="${topRoundedBarPath(bx, vy, barW, bh, 4.5)}" fill="url(#${it.isVital ? "parVitalGrad" : "parTailGrad"})"/>`
      );
      if (i % labelStep === 0 || i === enriched.length - 1) {
        els.push(
          `<text x="${cx.toFixed(2)}" y="${padT + plotH + 17}" fill="${it.isVital ? paint.ink : paint.muted}" font-size="10.5" font-weight="${it.isVital ? 500 : 400}" text-anchor="middle">${escapeSvgXml(fitChartLabel(it.label, Math.max(26, slot * labelStep - 4), 10.5))}</text>`
        );
      }
      const cyPct = syPct(it.cumPct);
      curvePts.push({ x: cx, y: cyPct });
      hotspots.push({
        id: `par-${i}`,
        shape: "rect",
        x: bx,
        y: Math.min(vy, cyPct - 6),
        width: barW,
        height: Math.max(14, zeroY - Math.min(vy, cyPct - 6)),
        title: it.label,
        color: it.isVital ? primaryCol : tailCol,
        items: [
          { name: primaryY.label ?? primaryField?.name ?? "贡献值", value: it.valFormatted },
          { name: "累计占比", value: it.cumFormatted },
          { name: "分类角色", value: it.isVital ? "核心贡献项" : "长尾项" },
        ],
        summaryText: `${it.label}：${it.valFormatted}（累计 ${it.cumFormatted}）`,
      });
    });

    if (curvePts.length > 0) {
      const pathD = monotoneCubicSvgPath(curvePts);
      els.push(
        `<path d="${pathD}" fill="none" stroke="${paint.surface}" stroke-opacity="0.88" stroke-width="4.2" stroke-linecap="round"/>`,
        `<path d="${pathD}" fill="none" stroke="${lineCol}" stroke-width="2.2" stroke-linecap="round"/>`
      );
      curvePts.forEach((pt) => {
        els.push(
          `<circle cx="${pt.x.toFixed(2)}" cy="${pt.y.toFixed(2)}" r="3.4" fill="${paint.surface}" stroke="${lineCol}" stroke-width="2"/>`
        );
      });
    }

    return {
      kind: "pareto",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === BOXPLOT (5-col Precomputed Quantiles OR 1-col Raw Sample Tukey IQR + Mean Diamond + Outliers) ===
  if (definition.type === "boxplot") {
    interface BoxSummary {
      group: string;
      low: number;
      q1: number;
      median: number;
      q3: number;
      high: number;
      mean: number;
      outliers: number[];
      count: number;
    }

    const summaries: BoxSummary[] = [];
    if (definition.yFields.length === 5) {
      const [fLow, fQ1, fMed, fQ3, fHigh] = definition.yFields.map((y) => y.field);
      for (const rawRow of data.rows) {
        const group = chartCategoryLabel(rawRow[definition.xField]);
        const rawVals = [fLow!, fQ1!, fMed!, fQ3!, fHigh!].map((fid) => chartPlotNumber(rawRow[fid]));
        if (rawVals.some((v) => v === null)) continue;
        const vals = (rawVals as number[]).sort((a, b) => a - b);
        summaries.push({
          group,
          low: vals[0]!,
          q1: vals[1]!,
          median: vals[2]!,
          q3: vals[3]!,
          high: vals[4]!,
          mean: (vals[1]! + vals[2]! + vals[3]!) / 3,
          outliers: [],
          count: 5,
        });
      }
    } else {
      const grouped = new Map<string, number[]>();
      for (const rawRow of data.rows) {
        const group = chartCategoryLabel(rawRow[definition.xField]);
        const v = chartPlotNumber(rawRow[primaryY.field]);
        if (v === null) continue;
        const arr = grouped.get(group) ?? [];
        arr.push(v);
        grouped.set(group, arr);
      }
      for (const [group, samples] of grouped.entries()) {
        const sorted = [...samples].sort((a, b) => a - b);
        const q1 = linearQuantile(sorted, 0.25);
        const median = linearQuantile(sorted, 0.5);
        const q3 = linearQuantile(sorted, 0.75);
        const iqr = q3 - q1;
        const fenceLo = q1 - 1.5 * iqr;
        const fenceHi = q3 + 1.5 * iqr;
        const inliers = sorted.filter((v) => v >= fenceLo && v <= fenceHi);
        const low = inliers.length ? inliers[0]! : sorted[0]!;
        const high = inliers.length ? inliers.at(-1)! : sorted.at(-1)!;
        const outliers = sorted.filter((v) => v < low || v > high);
        const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
        summaries.push({ group, low, q1, median, q3, high, mean, outliers, count: sorted.length });
      }
    }

    const height = compact ? 240 : 264;
    const padT = 18;
    const padB = 34;
    const padL = compact ? 48 : 60;
    const padR = 18;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const allNums = summaries.flatMap((s) => [s.low, s.high, ...s.outliers]);
    const yDom = nicePlotExtent(allNums.length ? allNums : [0, 1], false, compact ? 3 : 4);
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;

    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];
    const fmt = (n: number) => chartRichNumberFormat(n, precision, isPctField ? "percent" : "number") + unit;

    for (const yt of niceLinearTicks(yDom, compact ? 3 : 4)) {
      const py = sy(yt);
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }
    els.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );

    const slot = plotW / Math.max(1, summaries.length);
    const boxW = Math.min(38, Math.max(14, slot * 0.46));

    summaries.forEach((s, i) => {
      const cx = padL + (i + 0.5) * slot;
      const col = chartSchemeColor(colorMap[s.group] ?? palette[i % palette.length]!, scheme);
      const surf = chartTintedSurface(col, scheme, 0);
      const yHigh = sy(s.high);
      const yQ3 = sy(s.q3);
      const yMed = sy(s.median);
      const yQ1 = sy(s.q1);
      const yLow = sy(s.low);
      const yMean = sy(s.mean);
      const capW = boxW * 0.52;

      els.push(
        `<line x1="${cx.toFixed(2)}" y1="${yHigh.toFixed(2)}" x2="${cx.toFixed(2)}" y2="${yQ3.toFixed(2)}" stroke="${col}" stroke-dasharray="3 2" stroke-width="1.4"/>`,
        `<line x1="${cx.toFixed(2)}" y1="${yQ1.toFixed(2)}" x2="${cx.toFixed(2)}" y2="${yLow.toFixed(2)}" stroke="${col}" stroke-dasharray="3 2" stroke-width="1.4"/>`,
        `<line x1="${(cx - capW / 2).toFixed(2)}" y1="${yHigh.toFixed(2)}" x2="${(cx + capW / 2).toFixed(2)}" y2="${yHigh.toFixed(2)}" stroke="${col}" stroke-width="1.6" stroke-linecap="round"/>`,
        `<line x1="${(cx - capW / 2).toFixed(2)}" y1="${yLow.toFixed(2)}" x2="${(cx + capW / 2).toFixed(2)}" y2="${yLow.toFixed(2)}" stroke="${col}" stroke-width="1.6" stroke-linecap="round"/>`,
        `<rect x="${(cx - boxW / 2).toFixed(2)}" y="${yQ3.toFixed(2)}" width="${boxW.toFixed(2)}" height="${Math.max(2, yQ1 - yQ3).toFixed(2)}" rx="4" fill="${surf.fill}" stroke="${col}" stroke-width="1.5"/>`,
        `<line x1="${(cx - boxW / 2 + 1).toFixed(2)}" y1="${yMed.toFixed(2)}" x2="${(cx + boxW / 2 - 1).toFixed(2)}" y2="${yMed.toFixed(2)}" stroke="${col}" stroke-width="2.4" stroke-linecap="round"/>`,
        `<polygon points="${cx.toFixed(2)},${(yMean - 3.6).toFixed(2)} ${(cx + 3.6).toFixed(2)},${yMean.toFixed(2)} ${cx.toFixed(2)},${(yMean + 3.6).toFixed(2)} ${(cx - 3.6).toFixed(2)},${yMean.toFixed(2)}" fill="${paint.surface}" stroke="${col}" stroke-width="1.5"/>`,
        `<text x="${cx.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(s.group, Math.max(28, slot - 4), 10.5))}</text>`
      );

      for (const outVal of s.outliers) {
        const oy = sy(outVal);
        els.push(
          `<circle cx="${cx.toFixed(2)}" cy="${oy.toFixed(2)}" r="2.8" fill="${paint.surface}" stroke="${col}" stroke-width="1.4"/>`
        );
      }

      hotspots.push({
        id: `box-${i}`,
        shape: "rect",
        x: cx - boxW / 2 - 4,
        y: Math.min(yHigh, ...s.outliers.map(sy)) - 4,
        width: boxW + 8,
        height: Math.max(
          16,
          Math.max(yLow, ...s.outliers.map(sy)) - Math.min(yHigh, ...s.outliers.map(sy)) + 8
        ),
        title: s.group,
        color: col,
        items: [
          { name: "上须 (Max)", value: fmt(s.high) },
          { name: "上四分位 (Q3)", value: fmt(s.q3) },
          { name: "中位数 (Median)", value: fmt(s.median) },
          { name: "下四分位 (Q1)", value: fmt(s.q1) },
          { name: "下须 (Min)", value: fmt(s.low) },
          ...(s.outliers.length ? [{ name: "离群点", value: `${s.outliers.length} 个` }] : []),
        ],
        summaryText: `${s.group}：中位数 ${fmt(s.median)}（IQR ${fmt(s.q1)} ~ ${fmt(s.q3)}）`,
      });
    });

    return { kind: "boxplot", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === HISTOGRAM (Contiguous Gradient Bins + Smooth Kernel Curve + Interpolated Median Pill) ===
  if (definition.type === "histogram") {
    const height = compact ? 236 : 262;
    const padT = 26;
    const padB = 34;
    const padL = compact ? 44 : 56;
    const padR = 18;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const bins = rows.map((r, i) => ({
      i,
      label: r.xLabel,
      count: Math.max(0, r.y ?? 0),
      valueLabel: r.valueLabel,
    }));
    const yDom = nicePlotExtent(
      bins.map((b) => b.count),
      true,
      compact ? 3 : 4
    );
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;
    const zeroY = sy(0);
    const col = palette[0]!;
    const curveCol = palette[5]!; // Lake Cyan

    const defs = [
      `<linearGradient id="histGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${col}" stop-opacity="${dark ? 0.86 : 0.82}"/><stop offset="100%" stop-color="${col}" stop-opacity="${dark ? 0.34 : 0.36}"/></linearGradient>`,
    ];
    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    for (const yt of niceLinearTicks(yDom, compact ? 3 : 4)) {
      const py = sy(yt);
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }

    const slot = plotW / Math.max(1, bins.length);
    const gap = Math.min(3, slot * 0.08);
    const barW = Math.max(3, slot - gap);
    const labelStep = bins.length > 9 ? Math.ceil(bins.length / 6) : 1;
    const curvePts: Point2D[] = [];

    bins.forEach((b, i) => {
      const bx = padL + i * slot + gap / 2;
      const cx = bx + barW / 2;
      const vy = sy(b.count);
      const bh = Math.max(1, zeroY - vy);
      if (b.count > 0) {
        els.push(
          `<path d="${topRoundedBarPath(bx, vy, barW, bh, 3.5)}" fill="url(#histGrad)" stroke="${mixHex(paint.surface, col, 0.52)}" stroke-width="0.9"/>`
        );
      }
      curvePts.push({ x: cx, y: vy });
      if (i % labelStep === 0 || i === bins.length - 1) {
        els.push(
          `<text x="${cx.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(b.label, Math.max(28, slot * labelStep - 4), 10.5))}</text>`
        );
      }
      hotspots.push({
        id: `hist-${i}`,
        shape: "rect",
        x: bx,
        y: vy,
        width: barW,
        height: Math.max(12, bh),
        title: `区间 ${b.label}`,
        color: col,
        items: [{ name: primaryY.label ?? primaryField?.name ?? "频数", value: b.valueLabel + unit }],
        summaryText: `区间 ${b.label}：${b.valueLabel}${unit}`,
      });
    });

    els.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );

    if (curvePts.length >= 3) {
      const smoothed = curvePts.map((p, idx) => {
        const prev = curvePts[Math.max(0, idx - 1)]!;
        const next = curvePts[Math.min(curvePts.length - 1, idx + 1)]!;
        return { x: p.x, y: prev.y * 0.22 + p.y * 0.56 + next.y * 0.22 };
      });
      els.push(
        `<path d="${monotoneCubicSvgPath(smoothed)}" fill="none" stroke="${curveCol}" stroke-width="2" stroke-linecap="round"/>`
      );
    }

    // Interpolated median bin marker
    const totalCount = bins.reduce((s, b) => s + b.count, 0);
    if (totalCount > 0 && bins.length >= 2) {
      const half = totalCount / 2;
      let acc = 0;
      let medX = padL + plotW / 2;
      let medBinLabel = bins[0]!.label;
      for (const b of bins) {
        if (acc + b.count >= half) {
          const frac = b.count > 0 ? (half - acc) / b.count : 0.5;
          medX = padL + (b.i + frac) * slot;
          medBinLabel = b.label;
          break;
        }
        acc += b.count;
      }
      const pillText = `中位区间 ${fitChartLabel(medBinLabel, 64, 10)}`;
      const pillW = Math.ceil(chartLabelWidth(pillText, 10)) + 12;
      const px = Math.min(width - pillW - 6, Math.max(padL, medX - pillW / 2));
      els.push(
        `<line x1="${medX.toFixed(2)}" y1="${padT - 2}" x2="${medX.toFixed(2)}" y2="${padT + plotH}" stroke="${paint.ink}" stroke-dasharray="3 3" stroke-opacity="0.58" stroke-width="1.2"/>`,
        `<rect x="${px.toFixed(2)}" y="5" width="${pillW}" height="17" rx="5" fill="${paint.subtle}" stroke="${paint.grid}" stroke-width="1"/>`,
        `<text x="${(px + pillW / 2).toFixed(2)}" y="17" fill="${paint.ink}" font-size="10" font-weight="600" text-anchor="middle">${escapeSvgXml(pillText)}</text>`
      );
    }

    return {
      kind: "histogram",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === RADAR (3-Ring Polar Grid + Per-Axis Upper-Bound Normalization + Multi-Series Polygons) ===
  const axes = [...new Set(rows.map((r) => r.xLabel))];
  const multiSeries = categories.length > 1;
  const legend = renderSvgLegendRow(
    multiSeries
      ? categories.map((c) => ({
          label: c,
          color: chartSchemeColor(colorMap[c] ?? palette[0]!, scheme),
          marker: "circle" as const,
        }))
      : [],
    width,
    4,
    paint.muted
  );

  const height = compact ? 256 : 284;
  const cx = width / 2;
  const cy = legend.heightUsed + (height - legend.heightUsed) / 2 + 4;
  const rMax = Math.max(52, Math.min((width - 136) / 2, (height - legend.heightUsed - 56) / 2));

  const axisUpper = new Map<string, number>();
  const globalMax = Math.max(1e-9, ...rows.flatMap((r) => (r.y !== null && r.y > 0 ? [r.y] : [])));
  const globalMinPos = Math.min(
    globalMax,
    ...rows.flatMap((r) => (r.y !== null && r.y > 0 ? [r.y] : [globalMax]))
  );
  // Normalize per-axis when axes differ in scale by >4x, otherwise share clean common scale
  const usePerAxisScale = globalMax / Math.max(1e-9, globalMinPos) > 4.5;
  for (const ax of axes) {
    const axVals = rows.filter((r) => r.xLabel === ax && r.y !== null).map((r) => Math.max(0, r.y!));
    const localMax = axVals.length ? Math.max(...axVals) : 1;
    const rawBound = usePerAxisScale ? localMax : globalMax;
    const [, niceTop] = nicePlotExtent([0, rawBound > 0 ? rawBound : 1], true, 3);
    axisUpper.set(ax, niceTop);
  }

  const angleFor = (idx: number) => -Math.PI / 2 + (idx * Math.PI * 2) / Math.max(3, axes.length);
  const els: string[] = [legend.svg];
  const hotspots: ChartInteractiveHotspot[] = [];

  // 3 concentric polygonal rings
  for (const ringFrac of [0.333, 0.667, 1]) {
    const rr = rMax * ringFrac;
    const pts = axes
      .map((_, ai) => {
        const a = angleFor(ai);
        return `${(cx + rr * Math.cos(a)).toFixed(2)},${(cy + rr * Math.sin(a)).toFixed(2)}`;
      })
      .join(" ");
    els.push(
      `<polygon points="${pts}" fill="${ringFrac === 1 ? paint.subtle : "none"}" fill-opacity="${ringFrac === 1 ? 0.36 : 0}" stroke="${ringFrac === 1 ? paint.grid : paint.fineGrid}" stroke-dasharray="${ringFrac === 1 ? "none" : "2 3"}" stroke-width="1"/>`
    );
  }

  // Radial spokes + outer axis labels
  axes.forEach((ax, ai) => {
    const a = angleFor(ai);
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const xEnd = cx + rMax * cos;
    const yEnd = cy + rMax * sin;
    els.push(
      `<line x1="${cx.toFixed(2)}" y1="${cy.toFixed(2)}" x2="${xEnd.toFixed(2)}" y2="${yEnd.toFixed(2)}" stroke="${paint.fineGrid}" stroke-width="1"/>`
    );
    const lx = cx + (rMax + 14) * cos;
    const ly = cy + (rMax + 14) * sin;
    const anchor = Math.abs(cos) < 0.22 ? "middle" : cos > 0 ? "start" : "end";
    const dy = sin > 0.55 ? 8 : sin < -0.55 ? -2 : 4;
    els.push(
      `<text x="${lx.toFixed(2)}" y="${(ly + dy).toFixed(2)}" fill="${paint.secondary}" font-size="11" font-weight="500" text-anchor="${anchor}">${escapeSvgXml(fitChartLabel(ax, 76, 11))}</text>`
    );
  });

  // Series polygons + vertices
  categories.forEach((cat, ci) => {
    const col = chartSchemeColor(colorMap[cat] ?? palette[ci % palette.length]!, scheme);
    const polyCoords: string[] = [];
    const vertices: Array<{
      x: number;
      y: number;
      ax: string;
      row: (typeof rows)[number] | undefined;
      bound: number;
    }> = [];

    axes.forEach((ax, ai) => {
      const match = rows.find((r) => r.category === cat && r.xLabel === ax);
      const val = Math.max(0, match?.y ?? 0);
      const bound = axisUpper.get(ax) ?? 1;
      const ratio = Math.min(1, bound > 0 ? val / bound : 0);
      const a = angleFor(ai);
      const vx = cx + rMax * ratio * Math.cos(a);
      const vy = cy + rMax * ratio * Math.sin(a);
      polyCoords.push(`${vx.toFixed(2)},${vy.toFixed(2)}`);
      vertices.push({ x: vx, y: vy, ax, row: match, bound });
    });

    els.push(
      `<polygon points="${polyCoords.join(" ")}" fill="${col}" fill-opacity="${dark ? 0.22 : 0.16}" stroke="${col}" stroke-width="2" stroke-linejoin="round"/>`
    );
    vertices.forEach((v, vi) => {
      els.push(
        `<circle cx="${v.x.toFixed(2)}" cy="${v.y.toFixed(2)}" r="3.4" fill="${paint.surface}" stroke="${col}" stroke-width="1.9"/>`
      );
      if (v.row) {
        hotspots.push({
          id: `rad-${ci}-${vi}`,
          shape: "circle",
          x: v.x,
          y: v.y,
          r: 9,
          title: `${v.ax}${multiSeries ? ` · ${cat}` : ""}`,
          color: col,
          items: [
            {
              name: multiSeries ? cat : (primaryY.label ?? primaryField?.name ?? "数值"),
              value: v.row.valueLabel + unit,
            },
            ...(usePerAxisScale
              ? [
                  {
                    name: "该轴上限",
                    value:
                      chartRichNumberFormat(v.bound, precision, isPctField ? "percent" : "number") + unit,
                  },
                ]
              : []),
          ],
          summaryText: `${v.ax}（${cat}）：${v.row.valueLabel}${unit}`,
        });
      }
    });
  });

  return { kind: "radar", width, height, scheme, svgBody: els.join(""), hotspots };
}
