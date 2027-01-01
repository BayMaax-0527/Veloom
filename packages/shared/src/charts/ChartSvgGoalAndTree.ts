import {
  chartPaletteForScheme,
  chartSchemeColor,
  chartStatusColors,
  chartTintedSurface,
  mixHex,
  plotPaint,
  type ChartDataScheme,
} from "./ChartColors.js";
import {
  chartCategoryLabel,
  chartPlotNumber,
  chartRichNumberFormat,
  chartValueSuffix,
  escapeSvgXml,
  fitChartLabel,
  ratioPercentString,
  sumExactValues,
} from "./ChartFormat.js";
import {
  layoutTreemapRects,
  normalizeChartRows,
  type ChartInteractiveHotspot,
  type RenderedChartScene,
} from "./ChartLayout.js";
import { computeVeloomChartCategoryColors, type VeloomChartBlock } from "./ChartSchema.js";

function polarArcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const sweepDeg = Math.max(0, Math.min(359.99, endDeg - startDeg));
  if (sweepDeg <= 0.05) return "";
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const x1 = cx + r * Math.cos(rad(startDeg));
  const y1 = cy + r * Math.sin(rad(startDeg));
  const x2 = cx + r * Math.cos(rad(startDeg + sweepDeg));
  const y2 = cy + r * Math.sin(rad(startDeg + sweepDeg));
  const largeArc = sweepDeg > 180 ? 1 : 0;
  return `M${x1.toFixed(2)},${y1.toFixed(2)} A${r.toFixed(2)},${r.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)},${y2.toFixed(2)}`;
}

export function renderGoalAndTreeChartBody(
  block: VeloomChartBlock,
  scheme: ChartDataScheme,
  width: number
): Omit<RenderedChartScene, "fullSvg"> {
  const { definition, data } = block;
  const paint = plotPaint(scheme);
  const palette = chartPaletteForScheme(scheme);
  const { rows, fields } = normalizeChartRows(block);
  const colorMap = computeVeloomChartCategoryColors(block);
  const primaryY = definition.yFields[0]!;
  const primaryField = fields.get(primaryY.field);
  const precision = definition.precision ?? 2;
  const isPctField = primaryField?.type === "percentage";
  const unit = chartValueSuffix(definition.unit, primaryField?.type);
  const compact = width < 420;

  // === TREEMAP (1-level or 2-level Oklab Tinted Surface Subdivision) ===
  if (definition.type === "treemap") {
    const height = compact ? 236 : 268;
    const pad = 10;
    const valid = rows.filter((r) => r.y !== null && r.y > 0);
    const totalScaled = sumExactValues(valid.map((r) => r.rawValue));
    const hasHierarchy = Boolean(definition.parentField || definition.seriesField);

    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    if (valid.length === 0) {
      els.push(
        `<rect x="${pad}" y="${pad}" width="${width - pad * 2}" height="${height - pad * 2}" rx="8" fill="${paint.subtle}"/>`,
        `<text x="${width / 2}" y="${height / 2 + 4}" fill="${paint.muted}" font-size="11.5" text-anchor="middle">暂无正数面积数据</text>`
      );
      return { kind: "treemap", width, height, scheme, svgBody: els.join(""), hotspots };
    }

    if (!hasHierarchy) {
      const rects = layoutTreemapRects(
        valid.map((r) => ({ value: r.y!, payload: r })),
        pad,
        pad,
        width - pad,
        height - pad,
        3
      );
      rects.forEach((rc, idx) => {
        const w = rc.x1 - rc.x0;
        const h = rc.y1 - rc.y0;
        if (w < 2 || h < 2) return;
        const col = chartSchemeColor(colorMap[rc.payload.category] ?? palette[idx % palette.length]!, scheme);
        const surf = chartTintedSurface(col, scheme, 0);
        const pct = ratioPercentString(rc.payload.rawValue, totalScaled, 1);
        els.push(
          `<rect x="${rc.x0.toFixed(2)}" y="${rc.y0.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="6" fill="${surf.fill}" stroke="${surf.stroke}" stroke-width="1.1"/>`,
          `<rect x="${(rc.x0 + 6).toFixed(2)}" y="${(rc.y0 + 7).toFixed(2)}" width="3" height="${Math.min(14, Math.max(0, h - 14)).toFixed(2)}" rx="1.5" fill="${col}"/>`
        );
        if (w >= 46 && h >= 26) {
          els.push(
            `<text x="${(rc.x0 + 14).toFixed(2)}" y="${(rc.y0 + 18).toFixed(2)}" fill="${surf.ink}" font-size="11.5" font-weight="600">${escapeSvgXml(fitChartLabel(rc.payload.xLabel, w - 20, 11.5))}</text>`
          );
        }
        if (w >= 58 && h >= 44) {
          const sub = `${rc.payload.valueLabel}${unit}${pct ? ` · ${pct}` : ""}`;
          els.push(
            `<text x="${(rc.x0 + 14).toFixed(2)}" y="${(rc.y0 + 34).toFixed(2)}" fill="${surf.secondaryInk}" font-size="10.5" font-weight="500">${escapeSvgXml(fitChartLabel(sub, w - 20, 10.5))}</text>`
          );
        }
        hotspots.push({
          id: `tm-${idx}`,
          shape: "rect",
          x: rc.x0,
          y: rc.y0,
          width: w,
          height: h,
          title: rc.payload.xLabel,
          color: col,
          items: [
            { name: primaryY.label ?? primaryField?.name ?? "数值", value: rc.payload.valueLabel + unit },
            ...(pct ? [{ name: "占比", value: pct }] : []),
          ],
          summaryText: `${rc.payload.xLabel}：${rc.payload.valueLabel}${unit}${pct ? `（${pct}）` : ""}`,
        });
      });
    } else {
      const groupKeyField = definition.parentField ?? definition.seriesField!;
      const groupMap = new Map<string, typeof valid>();
      for (const r of valid) {
        const rawRow = data.rows[r.rowIndex]!;
        const gName = chartCategoryLabel(rawRow[groupKeyField]);
        const list = groupMap.get(gName) ?? [];
        list.push(r);
        groupMap.set(gName, list);
      }
      const groupNodes = [...groupMap.entries()].map(([gName, members]) => ({
        value: members.reduce((s, m) => s + (m.y ?? 0), 0),
        payload: { gName, members },
      }));
      const groupRects = layoutTreemapRects(groupNodes, pad, pad, width - pad, height - pad, 5);
      groupRects.forEach((gr, gi) => {
        const gw = gr.x1 - gr.x0;
        const gh = gr.y1 - gr.y0;
        if (gw < 4 || gh < 4) return;
        const col = chartSchemeColor(colorMap[gr.payload.gName] ?? palette[gi % palette.length]!, scheme);
        const outerSurf = chartTintedSurface(col, scheme, 1);
        els.push(
          `<rect x="${gr.x0.toFixed(2)}" y="${gr.y0.toFixed(2)}" width="${gw.toFixed(2)}" height="${gh.toFixed(2)}" rx="7" fill="${outerSurf.fill}" stroke="${outerSurf.stroke}" stroke-width="1"/>`
        );
        const showHeader = gw >= 56 && gh >= 44;
        const headerH = showHeader ? 20 : 4;
        if (showHeader) {
          els.push(
            `<circle cx="${(gr.x0 + 10).toFixed(2)}" cy="${(gr.y0 + 11).toFixed(2)}" r="3.2" fill="${col}"/>`,
            `<text x="${(gr.x0 + 17).toFixed(2)}" y="${(gr.y0 + 14.5).toFixed(2)}" fill="${outerSurf.ink}" font-size="10.5" font-weight="600">${escapeSvgXml(fitChartLabel(gr.payload.gName, gw - 22, 10.5))}</text>`
          );
        }
        const childRects = layoutTreemapRects(
          gr.payload.members.map((m) => ({ value: m.y!, payload: m })),
          gr.x0 + 3,
          gr.y0 + headerH,
          gr.x1 - 3,
          gr.y1 - 3,
          2.5
        );
        childRects.forEach((cr, ci) => {
          const cw = cr.x1 - cr.x0;
          const ch = cr.y1 - cr.y0;
          if (cw < 2 || ch < 2) return;
          const leafSurf = chartTintedSurface(col, scheme, 0);
          const pct = ratioPercentString(cr.payload.rawValue, totalScaled, 1);
          els.push(
            `<rect x="${cr.x0.toFixed(2)}" y="${cr.y0.toFixed(2)}" width="${cw.toFixed(2)}" height="${ch.toFixed(2)}" rx="4.5" fill="${leafSurf.fill}" stroke="${leafSurf.stroke}" stroke-width="0.9"/>`
          );
          if (cw >= 40 && ch >= 22) {
            els.push(
              `<text x="${(cr.x0 + 7).toFixed(2)}" y="${(cr.y0 + 14.5).toFixed(2)}" fill="${leafSurf.ink}" font-size="10.5" font-weight="500">${escapeSvgXml(fitChartLabel(cr.payload.xLabel, cw - 12, 10.5))}</text>`
            );
          }
          if (cw >= 48 && ch >= 36) {
            els.push(
              `<text x="${(cr.x0 + 7).toFixed(2)}" y="${(cr.y0 + 28).toFixed(2)}" fill="${leafSurf.secondaryInk}" font-size="10">${escapeSvgXml(fitChartLabel(cr.payload.valueLabel + unit, cw - 12, 10))}</text>`
            );
          }
          hotspots.push({
            id: `tm-${gi}-${ci}`,
            shape: "rect",
            x: cr.x0,
            y: cr.y0,
            width: cw,
            height: ch,
            title: `${gr.payload.gName} · ${cr.payload.xLabel}`,
            color: col,
            items: [
              { name: "所属分组", value: gr.payload.gName },
              { name: primaryY.label ?? primaryField?.name ?? "数值", value: cr.payload.valueLabel + unit },
              ...(pct ? [{ name: "总占比", value: pct }] : []),
            ],
            summaryText: `${gr.payload.gName} / ${cr.payload.xLabel}：${cr.payload.valueLabel}${unit}`,
          });
        });
      });
    }

    return { kind: "treemap", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === PROGRESS (1-item 224° Precision Arc Gauge vs Multi-item Gradient Pill Bars) ===
  const targetYField = definition.yFields[1];
  const progressItems = data.rows.map((rawRow, idx) => {
    const label = chartCategoryLabel(rawRow[definition.xField]);
    const curRaw = rawRow[primaryY.field] ?? null;
    const isPctString = typeof curRaw === "string" && curRaw.trim().endsWith("%");
    const rawCurVal = chartPlotNumber(curRaw) ?? 0;
    const targetRaw = targetYField ? (rawRow[targetYField.field] ?? null) : null;
    const explicitTarget =
      targetRaw !== null
        ? (chartPlotNumber(targetRaw) ?? 1)
        : definition.targetValue !== undefined
          ? definition.targetValue
          : isPctField
            ? 1
            : 100;
    const safeTarget = explicitTarget > 0 ? explicitTarget : 1;
    const scaleRawNumericPct =
      isPctField &&
      !isPctString &&
      targetRaw === null &&
      definition.targetValue === undefined &&
      Math.abs(rawCurVal) > 1.5;
    const curVal = scaleRawNumericPct ? rawCurVal / 100 : rawCurVal;
    const formatCurAsPct = isPctField && (isPctString || scaleRawNumericPct || safeTarget <= 1.5);
    const formatTargetAsPct = isPctField && safeTarget <= 1.5;
    const ratio = Math.max(0, curVal / safeTarget);
    const pctDisplay = chartRichNumberFormat(ratio, 1, "percent");
    const curFormatted =
      chartRichNumberFormat(
        scaleRawNumericPct ? curVal : curRaw,
        precision,
        formatCurAsPct ? "percent" : "number"
      ) + unit;
    const targetFormatted =
      chartRichNumberFormat(safeTarget, precision, formatTargetAsPct ? "percent" : "number") + unit;
    const col = chartSchemeColor(colorMap[label] ?? palette[idx % palette.length]!, scheme);
    return {
      idx,
      label,
      curVal,
      safeTarget,
      ratio,
      pctDisplay,
      curFormatted,
      targetFormatted,
      col,
    };
  });

  if (progressItems.length === 1) {
    const item = progressItems[0]!;
    const height = 216;
    const cx = width / 2;
    const cy = 118;
    const r = Math.min(82, width * 0.28);
    const startDeg = -202;
    const totalSweep = 224;
    const endDeg = startDeg + totalSweep;
    const clampedRatio = Math.min(1, item.ratio);
    const activeEndDeg = startDeg + totalSweep * clampedRatio;
    const toneCol = item.ratio >= 1 ? chartStatusColors[scheme].positive : palette[0]!;

    const defs = [
      `<linearGradient id="prgArcGrad" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${mixHex(paint.surface, toneCol, 0.72)}"/><stop offset="100%" stop-color="${toneCol}"/></linearGradient>`,
    ];
    const els: string[] = [
      `<defs>${defs.join("")}</defs>`,
      `<path d="${polarArcPath(cx, cy, r, startDeg, endDeg)}" fill="none" stroke="${paint.track}" stroke-width="13" stroke-linecap="round"/>`,
    ];

    // Subtle 0%, 50%, 100% outer ticks
    for (const f of [0, 0.5, 1]) {
      const deg = startDeg + totalSweep * f;
      const rad = (deg * Math.PI) / 180;
      const tx1 = cx + (r + 11) * Math.cos(rad);
      const ty1 = cy + (r + 11) * Math.sin(rad);
      const tx2 = cx + (r + 15) * Math.cos(rad);
      const ty2 = cy + (r + 15) * Math.sin(rad);
      els.push(
        `<line x1="${tx1.toFixed(2)}" y1="${ty1.toFixed(2)}" x2="${tx2.toFixed(2)}" y2="${ty2.toFixed(2)}" stroke="${paint.context}" stroke-width="1.3" stroke-linecap="round"/>`
      );
    }

    if (clampedRatio > 0.004) {
      els.push(
        `<path d="${polarArcPath(cx, cy, r, startDeg, activeEndDeg)}" fill="none" stroke="url(#prgArcGrad)" stroke-width="13" stroke-linecap="round"/>`
      );
      const tipRad = (activeEndDeg * Math.PI) / 180;
      const tipX = cx + r * Math.cos(tipRad);
      const tipY = cy + r * Math.sin(tipRad);
      els.push(
        `<circle cx="${tipX.toFixed(2)}" cy="${tipY.toFixed(2)}" r="9" fill="${toneCol}" fill-opacity="0.22"/>`,
        `<circle cx="${tipX.toFixed(2)}" cy="${tipY.toFixed(2)}" r="4.2" fill="#FFFFFF" stroke="${toneCol}" stroke-width="2.2"/>`
      );
    }

    els.push(
      `<text x="${cx}" y="${(cy - 2).toFixed(2)}" fill="${paint.ink}" font-size="24" font-weight="600" text-anchor="middle">${escapeSvgXml(item.pctDisplay)}</text>`,
      `<text x="${cx}" y="${(cy + 18).toFixed(2)}" fill="${paint.secondary}" font-size="11.5" font-weight="500" text-anchor="middle">${escapeSvgXml(fitChartLabel(item.label, r * 1.9, 11.5))}</text>`,
      `<text x="${cx}" y="${height - 18}" fill="${paint.muted}" font-size="11" text-anchor="middle">当前 <tspan fill="${paint.ink}" font-weight="600">${escapeSvgXml(item.curFormatted)}</tspan> / 目标 ${escapeSvgXml(item.targetFormatted)}</text>`
    );

    return {
      kind: "progress",
      width,
      height,
      scheme,
      svgBody: els.join(""),
      hotspots: [
        {
          id: "prg-gauge-0",
          shape: "circle",
          x: cx,
          y: cy,
          r: r + 14,
          title: item.label,
          color: toneCol,
          items: [
            { name: "达成率", value: item.pctDisplay },
            { name: "当前值", value: item.curFormatted },
            { name: "目标值", value: item.targetFormatted },
          ],
          summaryText: `${item.label}：达成率 ${item.pctDisplay}（${item.curFormatted} / ${item.targetFormatted}）`,
        },
      ],
    };
  }

  // Multi-item pill progress bars
  const rowH = 48;
  const padT = 10;
  const height = Math.max(120, padT + progressItems.length * rowH + 8);
  const maxRatio = Math.max(1, ...progressItems.map((it) => it.ratio));
  const scaleMax = maxRatio > 1 ? Math.min(1.5, maxRatio * 1.06) : 1;
  const barX = 16;
  const barW = Math.max(80, width - 32);

  const defs: string[] = [];
  const els: string[] = [];
  const hotspots: ChartInteractiveHotspot[] = [];

  progressItems.forEach((it, i) => {
    const y0 = padT + i * rowH;
    const toneCol = it.ratio >= 1 ? chartStatusColors[scheme].positive : it.col;
    const gradId = `prgPill-${i}`;
    defs.push(
      `<linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${mixHex(paint.surface, toneCol, 0.68)}"/><stop offset="100%" stop-color="${toneCol}"/></linearGradient>`
    );
    const trackY = y0 + 23;
    const trackH = 11;
    const fillRatio = Math.min(scaleMax, it.ratio) / scaleMax;
    const fillW = it.ratio > 0 ? Math.max(trackH, barW * fillRatio) : 0;

    els.push(
      `<text x="${barX}" y="${y0 + 15}" fill="${paint.ink}" font-size="11.5" font-weight="600">${escapeSvgXml(fitChartLabel(it.label, barW * 0.54, 11.5))}</text>`,
      `<text x="${barX + barW}" y="${y0 + 15}" fill="${paint.muted}" font-size="11" text-anchor="end">${escapeSvgXml(it.curFormatted)} / ${escapeSvgXml(it.targetFormatted)} · <tspan fill="${toneCol}" font-weight="600">${escapeSvgXml(it.pctDisplay)}</tspan></text>`,
      `<rect x="${barX}" y="${trackY}" width="${barW}" height="${trackH}" rx="5.5" fill="${paint.track}"/>`
    );
    if (fillW > 0) {
      els.push(
        `<rect x="${barX}" y="${trackY}" width="${fillW.toFixed(2)}" height="${trackH}" rx="5.5" fill="url(#${gradId})"/>`,
        `<circle cx="${(barX + fillW - 4.5).toFixed(2)}" cy="${(trackY + trackH / 2).toFixed(2)}" r="2.8" fill="#FFFFFF" fill-opacity="0.92"/>`
      );
    }
    if (scaleMax > 1) {
      const targetX = barX + (1 / scaleMax) * barW;
      els.push(
        `<line x1="${targetX.toFixed(2)}" y1="${trackY - 2.5}" x2="${targetX.toFixed(2)}" y2="${trackY + trackH + 2.5}" stroke="${paint.ink}" stroke-opacity="0.55" stroke-width="1.3"/>`
      );
    }

    hotspots.push({
      id: `prg-row-${i}`,
      shape: "rect",
      x: barX - 4,
      y: y0,
      width: barW + 8,
      height: rowH - 2,
      title: it.label,
      color: toneCol,
      items: [
        { name: "达成率", value: it.pctDisplay },
        { name: "当前值", value: it.curFormatted },
        { name: "目标值", value: it.targetFormatted },
      ],
      summaryText: `${it.label}：${it.pctDisplay}（${it.curFormatted} / ${it.targetFormatted}）`,
    });
  });

  return {
    kind: "progress",
    width,
    height,
    scheme,
    svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
    hotspots,
  };
}
