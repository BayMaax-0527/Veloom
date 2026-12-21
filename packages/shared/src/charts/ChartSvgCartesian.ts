import {
  chartCategoryMarkers,
  chartColorScale,
  chartPaletteForScheme,
  chartSchemeColor,
  chartStatusColors,
  mixHex,
  plotPaint,
  type ChartDataScheme,
} from "./ChartColors.js";
import {
  chartLabelWidth,
  chartRichNumberFormat,
  chartValueSuffix,
  escapeSvgXml,
  fitChartLabel,
} from "./ChartFormat.js";
import {
  horizontalRoundedBarPath,
  niceLinearTicks,
  nicePlotExtent,
  normalizeChartRows,
  renderSvgLegendRow,
  renderSvgMarkerShape,
  topRoundedBarPath,
  type ChartInteractiveHotspot,
  type RenderedChartScene,
} from "./ChartLayout.js";
import { computeVeloomChartCategoryColors, type VeloomChartBlock } from "./ChartSchema.js";

export function renderCartesianChartBody(
  block: VeloomChartBlock,
  scheme: ChartDataScheme,
  width: number
): Omit<RenderedChartScene, "fullSvg"> {
  const { definition } = block;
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
  const compact = width < 380;

  const pickRowColor = (row: (typeof rows)[number], ramp?: ReturnType<typeof chartColorScale>): string => {
    if (
      (definition.colorMeaning === "deviation" || definition.colorMeaning === "magnitude") &&
      ramp &&
      typeof row.colorValue === "number"
    ) {
      return ramp.color(row.colorValue);
    }
    if (definition.colorMeaning === "status") {
      const role = definition.statusRoles?.[String(row.colorValue ?? "")] ?? "neutral";
      return chartStatusColors[scheme][role];
    }
    return chartSchemeColor(colorMap[row.category] ?? palette[0]!, scheme);
  };

  // === DEVIATION HORIZONTAL BAR (Zero-spine special layout) ===
  if (
    definition.type === "bar" &&
    definition.colorMeaning === "deviation" &&
    definition.yFields.length === 1 &&
    !definition.seriesField
  ) {
    const center = definition.center ?? 0;
    const items = rows.map((r, idx) => ({
      idx,
      name: r.xLabel,
      val: r.y,
      delta: r.y === null ? 0 : r.y - center,
      readout: r.valueLabel,
    }));
    const maxAbs = Math.max(1e-9, ...items.map((it) => Math.abs(it.delta)));
    const bound = maxAbs * 1.16;
    const cPos = palette[0]!;
    const cNeg = chartStatusColors[scheme].negative;
    const rowH = 32;
    const headH = 26;
    const height = Math.max(120, headH + items.length * rowH + 10);
    const labelColW = Math.min(Math.floor(width * 0.28), compact ? 88 : 132);
    const valColW = compact ? 64 : 84;
    const trackX = labelColW + 10;
    const trackW = Math.max(60, width - trackX - valColW - 8);
    const zeroX = trackX + trackW / 2;

    const defs = [
      `<linearGradient id="devPosGrad" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${mixHex(paint.surface, cPos, 0.68)}"/><stop offset="100%" stop-color="${cPos}"/></linearGradient>`,
      `<linearGradient id="devNegGrad" x1="1" y1="0" x2="0" y2="0"><stop offset="0%" stop-color="${mixHex(paint.surface, cNeg, 0.68)}"/><stop offset="100%" stop-color="${cNeg}"/></linearGradient>`,
    ];
    const els: string[] = [
      `<defs>${defs.join("")}</defs>`,
      `<text x="${trackX + 2}" y="16" fill="${cNeg}" font-size="10.5" font-weight="500">← 低于基准</text>`,
      `<text x="${zeroX}" y="16" fill="${paint.muted}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeSvgXml(chartRichNumberFormat(center, precision, isPctField ? "percent" : "number") + unit)}</text>`,
      `<text x="${trackX + trackW - 2}" y="16" fill="${cPos}" font-size="10.5" font-weight="500" text-anchor="end">超出基准 →</text>`,
    ];
    const hotspots: ChartInteractiveHotspot[] = [];

    items.forEach((it, i) => {
      const cy = headH + i * rowH + rowH / 2;
      const barH = 14;
      const isPos = it.delta >= 0;
      const col = isPos ? cPos : cNeg;
      const w = it.val === null ? 0 : Math.min(trackW * 0.48, (Math.abs(it.delta) / bound) * (trackW * 0.5));
      const bx = isPos ? zeroX : zeroX - w;
      const signText =
        it.val !== null && center === 0 && it.delta > 0 && !it.readout.startsWith("+")
          ? `+${it.readout}${unit}`
          : it.val === null
            ? "—"
            : `${it.readout}${unit}`;

      els.push(
        `<text x="${labelColW}" y="${cy + 4}" fill="${paint.ink}" font-size="11.5" font-weight="500" text-anchor="end">${escapeSvgXml(fitChartLabel(it.name, labelColW - 6, 11.5))}</text>`,
        `<rect x="${trackX}" y="${cy - barH / 2}" width="${trackW}" height="${barH}" rx="4" fill="${paint.track}"/>`,
        `<line x1="${zeroX}" y1="${cy - barH / 2 - 3}" x2="${zeroX}" y2="${cy + barH / 2 + 3}" stroke="${paint.context}" stroke-width="1.2"/>`
      );
      if (it.val !== null && w > 0.5) {
        els.push(
          `<path d="${horizontalRoundedBarPath(bx, cy - barH / 2, w, barH, 4, !isPos)}" fill="url(#${isPos ? "devPosGrad" : "devNegGrad"})"/>`
        );
      }
      els.push(
        `<text x="${width - 6}" y="${cy + 4}" fill="${it.val === null ? paint.muted : col}" font-size="11.5" font-weight="600" text-anchor="end">${escapeSvgXml(signText)}</text>`
      );
      hotspots.push({
        id: `dev-${i}`,
        shape: "rect",
        x: 4,
        y: headH + i * rowH,
        width: width - 8,
        height: rowH,
        title: it.name,
        color: col,
        items: [
          { name: "数值", value: `${it.readout}${unit}` },
          {
            name: "较基准偏差",
            value: chartRichNumberFormat(it.delta, precision, isPctField ? "percent" : "number") + unit,
          },
        ],
        summaryText: `${it.name}：${signText}`,
      });
    });

    return { kind: "bar", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === SCATTER (Numeric X & Y + Mean Crosshairs + High-Value Quadrant) ===
  if (definition.type === "scatter") {
    const height = compact ? 236 : 268;
    const markers = chartCategoryMarkers(categories);
    const legendItems =
      categories.length > 1
        ? categories.map((cat) => ({
            label: cat,
            color: chartSchemeColor(colorMap[cat] ?? palette[0]!, scheme),
            marker: "circle" as const,
          }))
        : [];
    const legend = renderSvgLegendRow(legendItems, width, 4, paint.muted);
    const padT = 16 + legend.heightUsed;
    const padB = 38;
    const padL = compact ? 48 : 62;
    const padR = 22;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const validPts = rows.filter((r) => r.xNumeric !== null && r.y !== null);
    const xDom = nicePlotExtent(
      validPts.map((r) => r.xNumeric!),
      false,
      4
    );
    const yDom = nicePlotExtent(
      validPts.map((r) => r.y!),
      false,
      4
    );
    const xTicks = niceLinearTicks(xDom, compact ? 3 : 5);
    const yTicks = niceLinearTicks(yDom, compact ? 3 : 4);
    const sx = (v: number) => padL + ((v - xDom[0]) / Math.max(1e-9, xDom[1] - xDom[0])) * plotW;
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;

    const els: string[] = [legend.svg];
    for (const yt of yTicks) {
      const py = sy(yt);
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }
    els.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );
    const xFieldMeta = fields.get(definition.xField);
    for (const xt of xTicks) {
      const px = sx(xt);
      els.push(
        `<text x="${px.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(chartRichNumberFormat(xt, precision, xFieldMeta?.type === "percentage" ? "percent" : "number"))}</text>`
      );
    }

    if (validPts.length >= 3) {
      const meanX = validPts.reduce((s, r) => s + r.xNumeric!, 0) / validPts.length;
      const meanY = validPts.reduce((s, r) => s + r.y!, 0) / validPts.length;
      const mx = sx(meanX);
      const my = sy(meanY);
      const quadCol = dark ? "#6EAAF9" : "#518DDC";
      els.push(
        `<rect x="${mx.toFixed(2)}" y="${padT}" width="${Math.max(0, padL + plotW - mx).toFixed(2)}" height="${Math.max(0, my - padT).toFixed(2)}" rx="4" fill="${quadCol}" fill-opacity="${dark ? 0.08 : 0.055}"/>`,
        `<line x1="${mx.toFixed(2)}" y1="${padT}" x2="${mx.toFixed(2)}" y2="${padT + plotH}" stroke="${paint.context}" stroke-dasharray="3 3" stroke-width="1"/>`,
        `<line x1="${padL}" y1="${my.toFixed(2)}" x2="${padL + plotW}" y2="${my.toFixed(2)}" stroke="${paint.context}" stroke-dasharray="3 3" stroke-width="1"/>`
      );
      if (!compact) {
        els.push(
          `<text x="${padL + plotW - 6}" y="${padT + 14}" fill="${quadCol}" fill-opacity="0.78" font-size="10" font-weight="500" text-anchor="end">高值象限</text>`
        );
      }
    }

    const hotspots: ChartInteractiveHotspot[] = [];
    const xTitle = definition.xLabel ?? xFieldMeta?.name ?? definition.xField;
    const yTitle = definition.yLabel ?? primaryY.label ?? primaryField?.name ?? "数值";
    els.push(
      `<text x="${padL + plotW / 2}" y="${height - 5}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(xTitle)}</text>`
    );

    const scatterRampVals =
      definition.colorMeaning === "magnitude" || definition.colorMeaning === "deviation"
        ? validPts.flatMap((r) => (typeof r.colorValue === "number" ? [r.colorValue] : []))
        : [];
    const scatterRamp = scatterRampVals.length
      ? chartColorScale(
          [Math.min(...scatterRampVals), Math.max(...scatterRampVals)],
          definition.colorMeaning === "deviation" ? definition.center : undefined,
          scheme
        )
      : undefined;

    validPts.forEach((pt, idx) => {
      const px = sx(pt.xNumeric!);
      const py = sy(pt.y!);
      const col = pickRowColor(pt, scatterRamp);
      const shape = markers[pt.category] ?? "circle";
      els.push(renderSvgMarkerShape(shape, px, py, 5.2, col, paint.surface, 1.5, 0.9));
      const xFormatted = chartRichNumberFormat(
        pt.xNumeric!,
        precision,
        xFieldMeta?.type === "percentage" ? "percent" : "number"
      );
      hotspots.push({
        id: `sc-${idx}`,
        shape: "circle",
        x: px,
        y: py,
        r: 9,
        title: pt.category,
        color: col,
        items: [
          { name: xTitle, value: xFormatted },
          { name: yTitle, value: pt.valueLabel + unit },
        ],
        summaryText: `${pt.category}（${xTitle}: ${xFormatted}, ${yTitle}: ${pt.valueLabel}${unit}）`,
      });
    });

    return { kind: "scatter", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === HORIZONTAL BAR (Standard multi/single category horizontal bars) ===
  if (definition.type === "bar") {
    const xCategories = [...new Set(rows.map((r) => r.xLabel))];
    const multiSeries =
      categories.length > 1 && (Boolean(definition.seriesField) || definition.yFields.length > 1);
    const legend = renderSvgLegendRow(
      multiSeries
        ? categories.map((c) => ({
            label: c,
            color: chartSchemeColor(colorMap[c] ?? palette[0]!, scheme),
            marker: "square" as const,
          }))
        : [],
      width,
      4,
      paint.muted
    );
    const rowGroupH = multiSeries ? Math.max(32, categories.length * 16 + 10) : 30;
    const height = Math.min(760, Math.max(150, 20 + legend.heightUsed + xCategories.length * rowGroupH + 28));
    const padT = 12 + legend.heightUsed;
    const padB = 28;
    const padL = Math.min(
      Math.floor(width * 0.3),
      Math.max(68, ...xCategories.map((c) => Math.ceil(chartLabelWidth(c, 11.5)) + 16))
    );
    const padR = multiSeries ? 24 : compact ? 54 : 74;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const validVals = rows.flatMap((r) => (r.y === null ? [] : [r.y]));
    const xDom = nicePlotExtent(validVals, true, compact ? 3 : 4);
    const xTicks = niceLinearTicks(xDom, compact ? 3 : 4);
    const sx = (v: number) => padL + ((v - xDom[0]) / Math.max(1e-9, xDom[1] - xDom[0])) * plotW;
    const zeroX = sx(0);

    const rampVals =
      definition.colorMeaning === "magnitude" || definition.colorMeaning === "deviation"
        ? rows.flatMap((r) => (typeof r.colorValue === "number" ? [r.colorValue] : []))
        : [];
    const ramp = rampVals.length
      ? chartColorScale(
          [Math.min(...rampVals), Math.max(...rampVals)],
          definition.colorMeaning === "deviation" ? definition.center : undefined,
          scheme
        )
      : undefined;

    const defs: string[] = [];
    const els: string[] = [legend.svg];
    const hotspots: ChartInteractiveHotspot[] = [];

    for (const xt of xTicks) {
      const px = sx(xt);
      els.push(
        `<line x1="${px.toFixed(2)}" y1="${padT}" x2="${px.toFixed(2)}" y2="${padT + plotH}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${px.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.faint}" font-size="10.5" text-anchor="middle">${escapeSvgXml(chartRichNumberFormat(xt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }

    const bandH = plotH / Math.max(1, xCategories.length);
    xCategories.forEach((xCat, xi) => {
      const bandTop = padT + xi * bandH;
      els.push(
        `<text x="${padL - 10}" y="${(bandTop + bandH / 2 + 4).toFixed(2)}" fill="${paint.ink}" font-size="11.5" font-weight="500" text-anchor="end">${escapeSvgXml(fitChartLabel(xCat, padL - 14, 11.5))}</text>`
      );
      const groupRows = rows.filter((r) => r.xLabel === xCat);
      const subH = Math.min(20, (bandH - 8) / Math.max(1, groupRows.length));
      const startY = bandTop + (bandH - subH * groupRows.length) / 2;

      groupRows.forEach((r, si) => {
        const y0 = startY + si * subH;
        const bh = Math.max(6, subH - 2);
        if (!multiSeries && xDom[0] === 0) {
          els.push(
            `<rect x="${padL}" y="${y0.toFixed(2)}" width="${plotW}" height="${bh.toFixed(2)}" rx="4" fill="${paint.track}"/>`
          );
        }
        if (r.y === null) return;
        const col = pickRowColor(r, ramp);
        const gradId = `hbarGrad-${xi}-${si}`;
        const isNeg = r.y < 0;
        defs.push(
          `<linearGradient id="${gradId}" x1="${isNeg ? 1 : 0}" y1="0" x2="${isNeg ? 0 : 1}" y2="0"><stop offset="0%" stop-color="${col}" stop-opacity="${dark ? 0.64 : 0.68}"/><stop offset="100%" stop-color="${col}" stop-opacity="0.96"/></linearGradient>`
        );
        const vx = sx(r.y);
        const left = Math.min(zeroX, vx);
        const bw = Math.max(1.5, Math.abs(vx - zeroX));
        els.push(
          `<path d="${horizontalRoundedBarPath(left, y0, bw, bh, 4, isNeg)}" fill="url(#${gradId})"/>`
        );
        if (!multiSeries) {
          els.push(
            `<text x="${(padL + plotW + 8).toFixed(2)}" y="${(y0 + bh / 2 + 4).toFixed(2)}" fill="${paint.ink}" font-size="11.5" font-weight="600">${escapeSvgXml(r.valueLabel + unit)}</text>`
          );
        }
        hotspots.push({
          id: `hbar-${xi}-${si}`,
          shape: "rect",
          x: left,
          y: y0,
          width: Math.max(12, bw),
          height: bh,
          title: xCat,
          color: col,
          items: [
            {
              name: multiSeries ? r.category : (definition.yLabel ?? primaryField?.name ?? "数值"),
              value: r.valueLabel + unit,
            },
          ],
          summaryText: `${xCat}（${r.category}）：${r.valueLabel}${unit}`,
        });
      });
    });

    if (xDom[0] < 0 && xDom[1] > 0) {
      els.push(
        `<line x1="${zeroX.toFixed(2)}" y1="${padT}" x2="${zeroX.toFixed(2)}" y2="${padT + plotH}" stroke="${paint.context}" stroke-width="1.1"/>`
      );
    }

    return {
      kind: "bar",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === COLUMN (Default vertical bars: top-rounded, gradient, top rim highlight, average dashed line) ===
  const xCats = [...new Set(rows.map((r) => r.xLabel))];
  const multiSeries =
    categories.length > 1 && (Boolean(definition.seriesField) || definition.yFields.length > 1);
  const suppressLegend =
    !multiSeries || definition.colorMeaning === "deviation" || definition.colorMeaning === "magnitude";
  const legend = renderSvgLegendRow(
    suppressLegend
      ? []
      : categories.map((c) => ({
          label: c,
          color: chartSchemeColor(colorMap[c] ?? palette[0]!, scheme),
          marker: "square" as const,
        })),
    width,
    4,
    paint.muted
  );

  const height = compact ? 236 : 260;
  const padT = 22 + legend.heightUsed;
  const padB = 34;
  const padL = compact ? 44 : 56;
  const padR = 16;
  const plotW = Math.max(60, width - padL - padR);
  const plotH = Math.max(60, height - padT - padB);

  const validVals = rows.flatMap((r) => (r.y === null ? [] : [r.y]));
  const yDom = nicePlotExtent(validVals, true, compact ? 3 : 4);
  const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;
  const zeroY = sy(0);

  const rampVals =
    definition.colorMeaning === "magnitude" || definition.colorMeaning === "deviation"
      ? rows.flatMap((r) => (typeof r.colorValue === "number" ? [r.colorValue] : []))
      : [];
  const ramp = rampVals.length
    ? chartColorScale(
        [Math.min(...rampVals), Math.max(...rampVals)],
        definition.colorMeaning === "deviation" ? definition.center : undefined,
        scheme
      )
    : undefined;

  const defs: string[] = [];
  const els: string[] = [legend.svg];
  const hotspots: ChartInteractiveHotspot[] = [];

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

  // Average dashed line for single-series all-positive column chart
  const allPosSingle = !multiSeries && validVals.length >= 2 && validVals.every((v) => v >= 0);
  if (allPosSingle) {
    const avg = validVals.reduce((a, b) => a + b, 0) / validVals.length;
    const avgY = sy(avg);
    els.push(
      `<line x1="${padL}" y1="${avgY.toFixed(2)}" x2="${padL + plotW}" y2="${avgY.toFixed(2)}" stroke="${paint.muted}" stroke-dasharray="3 3" stroke-opacity="0.7" stroke-width="1"/>`
    );
    if (!compact) {
      els.push(
        `<text x="${padL + plotW - 2}" y="${(avgY - 5).toFixed(2)}" fill="${paint.muted}" font-size="9.5" font-weight="500" text-anchor="end">均值 ${escapeSvgXml(chartRichNumberFormat(avg, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }
  }

  const slot = plotW / Math.max(1, xCats.length);
  const peakVal = !multiSeries && validVals.length ? Math.max(...validVals) : null;
  const showValueLabels = !multiSeries && slot >= 36 && xCats.length <= 12;
  const labelStep = xCats.length > 10 ? Math.ceil(xCats.length / 7) : 1;

  xCats.forEach((xCat, xi) => {
    const slotCenter = padL + (xi + 0.5) * slot;
    if (xi % labelStep === 0 || xi === xCats.length - 1) {
      els.push(
        `<text x="${slotCenter.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(xCat, Math.max(26, slot * labelStep - 4), 10.5))}</text>`
      );
    }
    const groupRows = rows.filter((r) => r.xLabel === xCat);
    const groupW = Math.min(multiSeries ? 42 : 34, slot * 0.62);
    const barW = Math.min(28, groupW / Math.max(1, groupRows.length));

    groupRows.forEach((r, si) => {
      if (r.y === null) return;
      const col = pickRowColor(r, ramp);
      const gradId = `colGrad-${xi}-${si}`;
      const isNeg = r.y < 0;
      defs.push(
        `<linearGradient id="${gradId}" x1="0" y1="${isNeg ? 1 : 0}" x2="0" y2="${isNeg ? 0 : 1}"><stop offset="0%" stop-color="${col}" stop-opacity="${dark ? 0.94 : 0.92}"/><stop offset="100%" stop-color="${col}" stop-opacity="${dark ? 0.52 : 0.58}"/></linearGradient>`
      );
      const bx = slotCenter - (groupRows.length * barW) / 2 + si * barW + 0.75;
      const bw = Math.max(2, barW - 1.5);
      const vy = sy(r.y);
      const yTop = Math.min(zeroY, vy);
      const bh = Math.max(1.5, Math.abs(zeroY - vy));
      els.push(`<path d="${topRoundedBarPath(bx, yTop, bw, bh, 5.5, isNeg)}" fill="url(#${gradId})"/>`);
      if (bh >= 4 && r.y !== 0) {
        const rimPad = Math.min(3, bw * 0.16);
        els.push(
          `<line x1="${(bx + rimPad).toFixed(2)}" y1="${vy.toFixed(2)}" x2="${(bx + bw - rimPad).toFixed(2)}" y2="${vy.toFixed(2)}" stroke="${col}" stroke-width="1.6" stroke-linecap="round"/>`
        );
      }
      if (showValueLabels) {
        const isPeak = peakVal !== null && r.y === peakVal;
        const ly = isNeg ? yTop + bh + 12 : Math.max(12, yTop - 6);
        els.push(
          `<text x="${(bx + bw / 2).toFixed(2)}" y="${ly.toFixed(2)}" fill="${isPeak ? paint.ink : paint.secondary}" font-size="${compact ? 10.5 : 11.5}" font-weight="${isPeak ? 600 : 500}" text-anchor="middle">${escapeSvgXml(r.valueLabel)}</text>`
        );
      }
      hotspots.push({
        id: `col-${xi}-${si}`,
        shape: "rect",
        x: bx,
        y: yTop,
        width: bw,
        height: Math.max(10, bh),
        title: xCat,
        color: col,
        items: [
          {
            name: multiSeries ? r.category : (definition.yLabel ?? primaryField?.name ?? "数值"),
            value: r.valueLabel + unit,
          },
        ],
        summaryText: `${xCat}（${r.category}）：${r.valueLabel}${unit}`,
      });
    });
  });

  if (yDom[0] < 0 && yDom[1] > 0) {
    els.push(
      `<line x1="${padL}" y1="${zeroY.toFixed(2)}" x2="${padL + plotW}" y2="${zeroY.toFixed(2)}" stroke="${paint.context}" stroke-width="1"/>`
    );
  }

  return {
    kind: "column",
    width,
    height,
    scheme,
    svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
    hotspots,
  };
}
