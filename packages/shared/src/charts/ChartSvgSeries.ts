import {
  chartColorScale,
  chartIdentityLineDash,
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
  formatScaledBigInt,
  sumExactValues,
} from "./ChartFormat.js";
import {
  chartEndLabelValues,
  monotoneAreaSvgPath,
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

export function renderSeriesChartBody(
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

  const semanticRampVals =
    definition.colorMeaning === "magnitude" || definition.colorMeaning === "deviation"
      ? rows.flatMap((r) => (typeof r.colorValue === "number" ? [r.colorValue] : []))
      : [];
  const semanticRamp = semanticRampVals.length
    ? chartColorScale(
        [Math.min(...semanticRampVals), Math.max(...semanticRampVals)],
        definition.colorMeaning === "deviation" ? definition.center : undefined,
        scheme
      )
    : undefined;
  const useSemanticRowColor = definition.colorMeaning !== "category";

  const pickRowColor = (
    row: (typeof rows)[number],
    fallbackColor?: string,
    ramp: ReturnType<typeof chartColorScale> | undefined = semanticRamp
  ): string => {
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
    return fallbackColor ?? chartSchemeColor(colorMap[row.category] ?? palette[0]!, scheme);
  };

  // === COMBO (Dual-Axis Left/Right Bars + Lines/Areas + Final Value Badge) ===
  if (definition.type === "combo") {
    const xDomain = [...new Set(rows.map((r) => r.xLabel))];
    const hasRight = definition.yFields.some((s) => s.axis === "right");
    const legendItems = definition.yFields.map((s) => {
      const fMeta = fields.get(s.field);
      const name = s.label ?? fMeta?.name ?? s.field;
      const col = chartSchemeColor(colorMap[name] ?? palette[0]!, scheme);
      return {
        label: hasRight ? `${name}（${s.axis === "right" ? "右轴" : "左轴"}）` : name,
        color: col,
        marker: (s.mark === "line" ? "line" : "square") as "line" | "square",
      };
    });
    const legend = renderSvgLegendRow(legendItems, width, 4, paint.muted);
    const height = compact ? 240 : 268;
    const padT = 16 + legend.heightUsed;
    const padB = 34;
    const padL = compact ? 46 : 58;
    const padR = hasRight ? (compact ? 46 : 58) : 20;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const sideFields = (side: "left" | "right") =>
      definition.yFields.filter((s) => (s.axis ?? "left") === side);
    const leftFields = sideFields("left");
    const rightFields = sideFields("right");

    const domainFor = (members: typeof definition.yFields): [number, number] => {
      const vals = rows
        .filter((r) => members.some((m) => m.field === r.fieldId) && r.y !== null)
        .map((r) => r.y!);
      const hasBar = members.some((m) => m.mark !== "line" && m.mark !== "area");
      return vals.length ? nicePlotExtent(vals, hasBar, compact ? 3 : 4) : [0, 1];
    };
    const leftDom = domainFor(leftFields);
    const rightDom = rightFields.length ? domainFor(rightFields) : leftDom;
    const sySide = (v: number, side: "left" | "right") => {
      const dom = side === "right" ? rightDom : leftDom;
      return padT + plotH - ((v - dom[0]) / Math.max(1e-9, dom[1] - dom[0])) * plotH;
    };

    const defs: string[] = [];
    const els: string[] = [legend.svg];
    const hotspots: ChartInteractiveHotspot[] = [];

    const leftPct =
      leftFields.length > 0 && leftFields.every((m) => fields.get(m.field)?.type === "percentage");
    for (const yt of niceLinearTicks(leftDom, compact ? 3 : 4)) {
      const py = sySide(yt, "left");
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, leftPct ? "percent" : "number"))}</text>`
      );
    }
    if (hasRight && rightFields.length) {
      const rightPct = rightFields.every((m) => fields.get(m.field)?.type === "percentage");
      for (const yt of niceLinearTicks(rightDom, compact ? 3 : 4)) {
        const py = sySide(yt, "right");
        els.push(
          `<text x="${padL + plotW + 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5">${escapeSvgXml(chartRichNumberFormat(yt, precision, rightPct ? "percent" : "number"))}</text>`
        );
      }
    }
    els.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );

    const slot = plotW / Math.max(1, xDomain.length);
    const labelStep = xDomain.length > 10 ? Math.ceil(xDomain.length / 7) : 1;
    xDomain.forEach((xl, xi) => {
      if (xi % labelStep !== 0 && xi !== xDomain.length - 1) return;
      const cx = padL + (xi + 0.5) * slot;
      els.push(
        `<text x="${cx.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(xl, Math.max(28, slot * labelStep - 4), 10.5))}</text>`
      );
    });

    const barSeries = definition.yFields.filter((s) => s.mark !== "line" && s.mark !== "area");
    const lineSeries = definition.yFields.filter((s) => s.mark === "line" || s.mark === "area");

    // Draw combo bars first
    barSeries.forEach((series, bi) => {
      const side = series.axis ?? "left";
      const sName = series.label ?? fields.get(series.field)?.name ?? series.field;
      const col = chartSchemeColor(colorMap[sName] ?? palette[bi % palette.length]!, scheme);
      const sRows = rows.filter((r) => r.fieldId === series.field);
      const groupW = Math.min(32, slot * 0.62);
      const barW = Math.min(26, groupW / Math.max(1, barSeries.length));
      const zeroY = sySide(0, side);

      sRows.forEach((r, rowIdx) => {
        if (r.y === null) return;
        const xi = xDomain.indexOf(r.xLabel);
        if (xi < 0) return;
        const barCol = useSemanticRowColor ? pickRowColor(r, col) : col;
        const isLast = xi === xDomain.length - 1;
        const gradId = `cmbBar-${bi}-${rowIdx}`;
        defs.push(
          `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${barCol}" stop-opacity="${isLast ? (dark ? 0.8 : 0.7) : dark ? 0.48 : 0.36}"/><stop offset="100%" stop-color="${barCol}" stop-opacity="${isLast ? (dark ? 0.32 : 0.28) : dark ? 0.18 : 0.15}"/></linearGradient>`
        );
        const cx = padL + (xi + 0.5) * slot - groupW / 2 + bi * barW + barW / 2;
        const vy = sySide(r.y, side);
        const yTop = Math.min(zeroY, vy);
        const bh = Math.max(1.5, Math.abs(zeroY - vy));
        const strokeCol = mixHex(paint.surface, barCol, isLast ? (dark ? 0.74 : 0.62) : dark ? 0.5 : 0.42);
        els.push(
          `<path d="${topRoundedBarPath(cx - barW / 2, yTop, Math.max(2, barW - 1.5), bh, 4.5, r.y < 0)}" fill="url(#${gradId})" stroke="${strokeCol}" stroke-width="1"/>`
        );
        hotspots.push({
          id: `cmb-b-${bi}-${xi}`,
          shape: "rect",
          x: cx - barW / 2,
          y: yTop,
          width: barW,
          height: Math.max(10, bh),
          title: r.xLabel,
          color: barCol,
          items: [{ name: sName, value: r.valueLabel }],
          summaryText: `${r.xLabel} · ${sName}：${r.valueLabel}`,
        });
      });
    });

    // Draw combo lines/areas on top with surface halo stroke
    lineSeries.forEach((series, li) => {
      const side = series.axis ?? "left";
      const sName = series.label ?? fields.get(series.field)?.name ?? series.field;
      const col = chartSchemeColor(
        colorMap[sName] ?? palette[(barSeries.length + li) % palette.length]!,
        scheme
      );
      const sRows = rows.filter((r) => r.fieldId === series.field);
      const pts: Array<Point2D & { row: (typeof rows)[number] }> = [];
      sRows.forEach((r) => {
        if (r.y === null) return;
        const xi = xDomain.indexOf(r.xLabel);
        if (xi < 0) return;
        pts.push({ x: padL + (xi + 0.5) * slot, y: sySide(r.y, side), row: r });
      });
      if (pts.length === 0) return;

      if (series.mark === "area" && pts.length >= 2) {
        const zeroY = sySide(0, side);
        const basePts = pts.map((p) => ({ x: p.x, y: zeroY }));
        els.push(`<path d="${monotoneAreaSvgPath(pts, basePts)}" fill="${col}" fill-opacity="0.2"/>`);
      }
      const linePath = monotoneCubicSvgPath(pts);
      els.push(
        `<path d="${linePath}" fill="none" stroke="${paint.surface}" stroke-opacity="0.88" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/>`,
        `<path d="${linePath}" fill="none" stroke="${col}" stroke-width="2.35" stroke-linecap="round" stroke-linejoin="round"/>`
      );
      const last = pts.at(-1)!;
      const lastCol = useSemanticRowColor ? pickRowColor(last.row, col) : col;
      els.push(
        `<circle cx="${last.x.toFixed(2)}" cy="${last.y.toFixed(2)}" r="8" fill="${lastCol}" fill-opacity="0.18"/>`
      );
      for (const pt of pts) {
        const ptCol = useSemanticRowColor ? pickRowColor(pt.row, col) : col;
        els.push(
          `<circle cx="${pt.x.toFixed(2)}" cy="${pt.y.toFixed(2)}" r="3.5" fill="${paint.surface}" stroke="${ptCol}" stroke-width="2"/>`
        );
        hotspots.push({
          id: `cmb-l-${li}-${pt.row.rowIndex}`,
          shape: "circle",
          x: pt.x,
          y: pt.y,
          r: 9,
          title: pt.row.xLabel,
          color: ptCol,
          items: [{ name: sName, value: pt.row.valueLabel }],
          summaryText: `${pt.row.xLabel} · ${sName}：${pt.row.valueLabel}`,
        });
      }
      if (!compact) {
        const badgeW = Math.ceil(chartLabelWidth(last.row.valueLabel, 10.5)) + 12;
        const bx = Math.min(width - badgeW - 4, Math.max(4, last.x - badgeW / 2));
        const by = Math.max(4, last.y - 26);
        els.push(
          `<rect x="${bx.toFixed(2)}" y="${by.toFixed(2)}" width="${badgeW}" height="17" rx="5" fill="${paint.subtle}" stroke="${paint.grid}" stroke-width="1"/>`,
          `<text x="${(bx + badgeW / 2).toFixed(2)}" y="${(by + 12).toFixed(2)}" fill="${col}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeSvgXml(last.row.valueLabel)}</text>`
        );
      }
    });

    return {
      kind: "combo",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === STACKED AREA ===
  if (definition.type === "area" && definition.areaMode === "stacked") {
    const xValues = [...new Set(rows.map((r) => r.xLabel))];
    const legend = renderSvgLegendRow(
      categories.map((cat) => ({
        label: cat,
        color: chartSchemeColor(colorMap[cat] ?? palette[0]!, scheme),
        marker: "circle" as const,
      })),
      width,
      4,
      paint.muted
    );
    const height = compact ? 240 : 264;
    const padT = 18 + legend.heightUsed;
    const padB = 34;
    const padL = compact ? 44 : 58;

    const lastX = xValues.at(-1);
    const lastRows = rows.filter((r) => r.xLabel === lastX && r.y !== null);
    const showEndLabels = !compact && lastRows.length > 0 && lastRows.length <= 5 && xValues.length >= 2;
    const endTexts = showEndLabels
      ? lastRows.map((r) =>
          fitChartLabel(`${r.category} ${r.valueLabel}${unit}`, Math.min(150, width * 0.28), 10)
        )
      : [];
    const padR = showEndLabels
      ? Math.max(24, ...endTexts.map((t) => Math.ceil(chartLabelWidth(t, 10)) + 16))
      : 20;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    const posTotals = xValues.map((xv) =>
      rows.filter((r) => r.xLabel === xv && (r.y ?? 0) > 0).reduce((s, r) => s + (r.y ?? 0), 0)
    );
    const negTotals = xValues.map((xv) =>
      rows.filter((r) => r.xLabel === xv && (r.y ?? 0) < 0).reduce((s, r) => s + (r.y ?? 0), 0)
    );
    const yDom = nicePlotExtent([...posTotals, ...negTotals], true, compact ? 3 : 4);
    const sx = (xi: number) =>
      xValues.length <= 1 ? padL + plotW / 2 : padL + (xi / (xValues.length - 1)) * plotW;
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;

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
    const labelStep = xValues.length > 9 ? Math.ceil(xValues.length / 6) : 1;
    xValues.forEach((xv, xi) => {
      const px = sx(xi);
      els.push(
        `<line x1="${px.toFixed(2)}" y1="${padT}" x2="${px.toFixed(2)}" y2="${padT + plotH}" stroke="${paint.fineGrid}" stroke-opacity="0.55" stroke-width="0.8"/>`
      );
      if (xi % labelStep === 0 || xi === xValues.length - 1) {
        els.push(
          `<text x="${px.toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(xv, 72, 10.5))}</text>`
        );
      }
    });
    els.push(
      `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="${paint.grid}" stroke-width="1"/>`
    );

    const posBase = new Array<number>(xValues.length).fill(0);
    const negBase = new Array<number>(xValues.length).fill(0);
    const endMids: Array<{ mid: number; top: number; color: string; text: string }> = [];

    categories.forEach((cat, ci) => {
      const col = chartSchemeColor(colorMap[cat] ?? palette[ci % palette.length]!, scheme);
      const gradId = `stkArea-${ci}`;
      defs.push(
        `<linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${col}" stop-opacity="${dark ? 0.24 : 0.2}"/><stop offset="100%" stop-color="${col}" stop-opacity="${dark ? 0.42 : 0.36}"/></linearGradient>`
      );
      const topPts: Point2D[] = [];
      const botPts: Point2D[] = [];
      xValues.forEach((xv, xi) => {
        const match = rows.find((r) => r.xLabel === xv && r.category === cat);
        const val = match?.y ?? 0;
        const from = val < 0 ? negBase[xi]! : posBase[xi]!;
        const to = from + val;
        if (val < 0) negBase[xi] = to;
        else posBase[xi] = to;
        const px = sx(xi);
        const pyTop = sy(to);
        const pyBot = sy(from);
        topPts.push({ x: px, y: pyTop });
        botPts.push({ x: px, y: pyBot });
        if (match) {
          hotspots.push({
            id: `stk-${ci}-${xi}`,
            shape: "circle",
            x: px,
            y: pyTop,
            r: 8,
            title: xv,
            color: col,
            items: [{ name: cat, value: match.valueLabel + unit }],
            summaryText: `${xv} · ${cat}：${match.valueLabel}${unit}`,
          });
        }
        if (showEndLabels && xi === xValues.length - 1 && match) {
          endMids.push({
            mid: (from + to) / 2,
            top: to,
            color: col,
            text: fitChartLabel(`${cat} ${match.valueLabel}${unit}`, padR - 12, 10),
          });
        }
      });
      const areaPath = monotoneAreaSvgPath(topPts, botPts);
      const topLine = monotoneCubicSvgPath(topPts);
      els.push(
        `<path d="${areaPath}" fill="url(#${gradId})"/>`,
        `<path d="${topLine}" fill="none" stroke="${paint.surface}" stroke-opacity="0.78" stroke-width="3.1" stroke-linecap="round"/>`,
        `<path d="${topLine}" fill="none" stroke="${col}" stroke-width="1.9" stroke-linecap="round"/>`
      );
    });

    if (endMids.length > 0) {
      const placed = chartEndLabelValues(
        endMids.map((m) => m.mid),
        yDom,
        plotH
      );
      const endX = sx(xValues.length - 1);
      endMids.forEach((m, idx) => {
        els.push(
          `<circle cx="${endX.toFixed(2)}" cy="${sy(m.top).toFixed(2)}" r="3.4" fill="${paint.surface}" stroke="${m.color}" stroke-width="2"/>`,
          `<text x="${(endX + 8).toFixed(2)}" y="${(sy(placed[idx]!) + 3.5).toFixed(2)}" fill="${m.color}" font-size="10" font-weight="600">${escapeSvgXml(m.text)}</text>`
        );
      });
    }
    if (lastRows.length > 0 && xValues.length >= 2) {
      const totalScaled = sumExactValues(lastRows.map((r) => r.rawValue));
      const totalStr = `合计 ${formatScaledBigInt(totalScaled, precision, isPctField ? "percent" : "number")}${unit}`;
      const endX = sx(xValues.length - 1);
      const topY = sy(posBase[xValues.length - 1]!);
      if (chartLabelWidth(totalStr, 10.5) < width * 0.48) {
        els.push(
          `<text x="${endX.toFixed(2)}" y="${Math.max(12, topY - 8).toFixed(2)}" fill="${paint.ink}" font-size="10.5" font-weight="600" text-anchor="end">${escapeSvgXml(totalStr)}</text>`
        );
      }
    }

    return {
      kind: "area",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === LINE & INDEPENDENT AREA ===
  if (definition.type === "line" || definition.type === "area") {
    const xDomain = [...new Set(rows.map((r) => r.xLabel))];
    const multiSeries = categories.length > 1;
    const legend = renderSvgLegendRow(
      multiSeries
        ? categories.map((cat) => ({
            label: cat,
            color: chartSchemeColor(colorMap[cat] ?? palette[0]!, scheme),
            marker: (definition.type === "line" ? "line" : "circle") as "line" | "circle",
          }))
        : [],
      width,
      4,
      paint.muted
    );
    const height = compact ? 236 : 260;
    const padT = 18 + legend.heightUsed;
    const padB = 34;
    const padL = compact ? 44 : 56;

    const lastX = xDomain.at(-1);
    const endRows =
      definition.type === "line" &&
      definition.colorMeaning === "category" &&
      !compact &&
      multiSeries &&
      categories.length <= 5
        ? categories.flatMap((cat) => {
            const end = [...rows]
              .reverse()
              .find((r) => r.category === cat && r.xLabel === lastX && r.y !== null);
            return end ? [end] : [];
          })
        : [];
    const singleCallout =
      definition.type === "line" && !multiSeries && !compact
        ? [...rows].reverse().find((r) => r.y !== null)
        : undefined;

    const endLabels = endRows.map((r) =>
      fitChartLabel(`${r.category} ${r.valueLabel}${unit}`, Math.min(156, width * 0.3), 10.5)
    );
    const padR = endLabels.length
      ? Math.max(24, ...endLabels.map((t) => Math.ceil(chartLabelWidth(t, 10.5)) + 16))
      : singleCallout
        ? Math.min(126, Math.max(66, Math.ceil(chartLabelWidth(singleCallout.valueLabel + unit, 16)) + 20))
        : 20;

    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);
    const validVals = rows.flatMap((r) => (r.y === null ? [] : [r.y]));
    const yDom = nicePlotExtent(validVals, definition.type === "area", compact ? 3 : 4);
    const sx = (xi: number) =>
      xDomain.length <= 1 ? padL + plotW / 2 : padL + (xi / (xDomain.length - 1)) * plotW;
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;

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
    const labelStep = xDomain.length > 9 ? Math.ceil(xDomain.length / 6) : 1;
    xDomain.forEach((xv, xi) => {
      if (xi % labelStep !== 0 && xi !== xDomain.length - 1) return;
      els.push(
        `<text x="${sx(xi).toFixed(2)}" y="${padT + plotH + 17}" fill="${paint.muted}" font-size="10.5" text-anchor="middle">${escapeSvgXml(fitChartLabel(xv, 72, 10.5))}</text>`
      );
    });

    categories.forEach((cat, idx) => {
      const col = chartSchemeColor(colorMap[cat] ?? palette[idx % palette.length]!, scheme);
      const sRows = rows.filter((r) => r.category === cat);
      const pts: Array<Point2D & { row: (typeof rows)[number] }> = [];
      sRows.forEach((r) => {
        if (r.y === null) return;
        const xi = xDomain.indexOf(r.xLabel);
        if (xi < 0) return;
        pts.push({ x: sx(xi), y: sy(r.y), row: r });
      });
      if (pts.length === 0) return;

      if (definition.type === "area" || (idx === 0 && pts.length > 1)) {
        const gradId = `lnArea-${idx}`;
        const topAlpha = definition.type === "area" ? (dark ? 0.28 : 0.22) : dark ? 0.15 : 0.11;
        defs.push(
          `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${col}" stop-opacity="${topAlpha}"/><stop offset="100%" stop-color="${col}" stop-opacity="0.01"/></linearGradient>`
        );
        const baseY = sy(Math.max(yDom[0], Math.min(0, yDom[1])));
        const botPts = pts.map((p) => ({ x: p.x, y: definition.type === "area" ? baseY : padT + plotH }));
        els.push(`<path d="${monotoneAreaSvgPath(pts, botPts)}" fill="url(#${gradId})"/>`);
      }

      const dash = multiSeries && definition.type === "line" ? chartIdentityLineDash(cat) : [];
      const dashAttr = dash.length ? ` stroke-dasharray="${dash.join(" ")}"` : "";
      els.push(
        `<path d="${monotoneCubicSvgPath(pts)}" fill="none" stroke="${col}" stroke-width="${definition.type === "area" ? 1.9 : 2.35}" stroke-linecap="round" stroke-linejoin="round"${dashAttr}/>`
      );

      const last = pts.at(-1)!;
      const lastCol = useSemanticRowColor ? pickRowColor(last.row, col) : col;
      if (definition.type === "line") {
        els.push(
          `<circle cx="${last.x.toFixed(2)}" cy="${last.y.toFixed(2)}" r="8" fill="${lastCol}" fill-opacity="${dark ? 0.24 : 0.18}"/>`
        );
      }
      const showIntermediate = useSemanticRowColor || (categories.length <= 5 && pts.length <= plotW / 16);
      pts.forEach((pt, pi) => {
        const isLast = pi === pts.length - 1;
        const ptCol = useSemanticRowColor ? pickRowColor(pt.row, col) : col;
        if (showIntermediate || isLast) {
          els.push(
            `<circle cx="${pt.x.toFixed(2)}" cy="${pt.y.toFixed(2)}" r="${isLast ? 3.8 : 2.8}" fill="${paint.surface}" stroke="${ptCol}" stroke-width="${isLast ? 2.1 : 1.6}"/>`
          );
        }
        hotspots.push({
          id: `ln-${idx}-${pi}`,
          shape: "circle",
          x: pt.x,
          y: pt.y,
          r: 9,
          title: pt.row.xLabel,
          color: ptCol,
          items: [
            {
              name: multiSeries ? cat : (definition.yLabel ?? primaryField?.name ?? "数值"),
              value: pt.row.valueLabel + unit,
            },
          ],
          summaryText: `${pt.row.xLabel} · ${cat}：${pt.row.valueLabel}${unit}`,
        });
      });

      if (singleCallout && idx === 0) {
        els.push(
          `<text x="${(last.x + 12).toFixed(2)}" y="${(last.y + 4).toFixed(2)}" fill="${paint.ink}" font-size="16" font-weight="600">${escapeSvgXml(fitChartLabel(singleCallout.valueLabel + unit, padR - 14, 16))}</text>`,
          `<text x="${(last.x + 12).toFixed(2)}" y="${(last.y + 19).toFixed(2)}" fill="${paint.muted}" font-size="10.5">${escapeSvgXml(fitChartLabel(singleCallout.xLabel, padR - 14, 10.5))}</text>`
        );
      }
    });

    if (endRows.length > 0) {
      const placedY = chartEndLabelValues(
        endRows.map((r) => r.y!),
        yDom,
        plotH
      );
      const endX = sx(xDomain.length - 1);
      endRows.forEach((r, i) => {
        const col = chartSchemeColor(colorMap[r.category] ?? palette[0]!, scheme);
        els.push(
          `<text x="${(endX + 8).toFixed(2)}" y="${(sy(placedY[i]!) + 3.5).toFixed(2)}" fill="${col}" font-size="10.5" font-weight="600">${escapeSvgXml(endLabels[i]!)}</text>`
        );
      });
    }

    return {
      kind: definition.type,
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  throw new Error(`Unsupported series chart type: ${definition.type}`);
}
