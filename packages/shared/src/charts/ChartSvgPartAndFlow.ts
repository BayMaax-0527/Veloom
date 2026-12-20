import {
  FUNNEL_PALETTE_SLOTS,
  chartPaletteForScheme,
  chartSchemeColor,
  chartStatusColors,
  chartTintedSurface,
  mixHex,
  plotPaint,
  waterfallHatchSegments,
  type ChartDataScheme,
} from "./ChartColors.js";
import {
  chartLabelWidth,
  chartRichNumberFormat,
  chartValueSuffix,
  descendingChartValue,
  escapeSvgXml,
  fitChartLabel,
  ratioPercentString,
  scaledToNumber,
  sumExactValues,
} from "./ChartFormat.js";
import {
  niceLinearTicks,
  nicePlotExtent,
  normalizeChartRows,
  pieSliceSvgPath,
  topRoundedBarPath,
  type ChartInteractiveHotspot,
  type RenderedChartScene,
} from "./ChartLayout.js";
import {
  computeVeloomChartCategoryColors,
  isWaterfallTotalRow,
  type VeloomChartBlock,
} from "./ChartSchema.js";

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

export function renderPartAndFlowChartBody(
  block: VeloomChartBlock,
  scheme: ChartDataScheme,
  width: number
): Omit<RenderedChartScene, "fullSvg"> {
  const { definition, data } = block;
  const paint = plotPaint(scheme);
  const dark = scheme === "dark";
  const palette = chartPaletteForScheme(scheme);
  const { rows, fields } = normalizeChartRows(block);
  const colorMap = computeVeloomChartCategoryColors(block);
  const primaryY = definition.yFields[0]!;
  const primaryField = fields.get(primaryY.field);
  const precision = definition.precision ?? 2;
  const isPctField = primaryField?.type === "percentage";
  const unit = chartValueSuffix(definition.unit, primaryField?.type);
  const compact = width < 420;

  // === PIE & DONUT ===
  if (definition.type === "pie" || definition.type === "donut") {
    const isDonut = definition.type === "donut";
    const items = rows
      .filter((r) => r.y !== null && r.y >= 0)
      .sort((a, b) => descendingChartValue(a.rawValue, b.rawValue));
    const totalScaled = sumExactValues(items.map((it) => it.rawValue));
    const totalNum = Math.max(0, scaledToNumber(totalScaled));
    const totalFormatted =
      chartRichNumberFormat(totalNum, precision, isPctField ? "percent" : "number") + unit;

    const sideBySide = !compact && width >= 440;
    const ledgerRowH = 24;
    const maxLedgerRows = Math.min(items.length, 10);
    const ringAreaW = sideBySide ? Math.min(240, Math.floor(width * 0.44)) : width;
    const rOut = sideBySide ? Math.min(82, ringAreaW * 0.38) : Math.min(78, width * 0.28);
    const rIn = isDonut ? rOut * 0.62 : 0;
    const ringBlockH = Math.ceil(rOut * 2 + 32);
    const ledgerBlockH = maxLedgerRows * ledgerRowH + (items.length > maxLedgerRows ? 20 : 8);
    const height = sideBySide ? Math.max(ringBlockH, ledgerBlockH + 20) : ringBlockH + ledgerBlockH + 16;

    const cx = sideBySide ? Math.floor(ringAreaW * 0.5) : Math.floor(width * 0.5);
    const cy = sideBySide ? Math.floor(height * 0.5) : Math.floor(ringBlockH * 0.5);

    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    if (isDonut) {
      const outerGuideR = rOut + 7;
      els.push(
        `<circle cx="${cx}" cy="${cy}" r="${outerGuideR.toFixed(2)}" fill="none" stroke="${paint.fineGrid}" stroke-width="1"/>`
      );
      for (const deg of [0, 90, 180, 270]) {
        const rad = (deg * Math.PI) / 180;
        const x1 = cx + (outerGuideR - 2.5) * Math.cos(rad);
        const y1 = cy + (outerGuideR - 2.5) * Math.sin(rad);
        const x2 = cx + (outerGuideR + 2.5) * Math.cos(rad);
        const y2 = cy + (outerGuideR + 2.5) * Math.sin(rad);
        els.push(
          `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${paint.context}" stroke-width="1.2" stroke-linecap="round"/>`
        );
      }
    }

    if (totalNum <= 0 || items.length === 0) {
      els.push(
        `<circle cx="${cx}" cy="${cy}" r="${rOut.toFixed(2)}" fill="none" stroke="${paint.track}" stroke-width="${isDonut ? (rOut - rIn).toFixed(2) : rOut.toFixed(2)}"/>`,
        `<text x="${cx}" y="${cy + 4}" fill="${paint.muted}" font-size="11.5" text-anchor="middle">暂无占比数据</text>`
      );
    } else {
      let angle = -Math.PI / 2;
      items.forEach((it, idx) => {
        const val = Math.max(0, it.y ?? 0);
        const ratio = totalNum > 0 ? val / totalNum : 0;
        const sweep = ratio * Math.PI * 2;
        const nextAngle = angle + sweep;
        const col = chartSchemeColor(colorMap[it.category] ?? palette[idx % palette.length]!, scheme);
        const pctStr = ratioPercentString(it.rawValue, totalScaled, 1) || "0.0%";
        if (sweep > 0.002) {
          els.push(
            `<path d="${pieSliceSvgPath(cx, cy, rOut, rIn, angle, nextAngle)}" fill="${col}" stroke="${paint.surface}" stroke-width="${items.length > 1 ? 1.6 : 0}"/>`
          );
          const midA = angle + sweep / 2;
          const hr = isDonut ? (rOut + rIn) / 2 : rOut * 0.62;
          hotspots.push({
            id: `pie-slice-${idx}`,
            shape: "circle",
            x: cx + hr * Math.cos(midA),
            y: cy + hr * Math.sin(midA),
            r: Math.max(12, Math.min(26, rOut * 0.32)),
            title: it.xLabel,
            color: col,
            items: [
              { name: primaryY.label ?? primaryField?.name ?? "数值", value: it.valueLabel + unit },
              { name: "占比", value: pctStr },
            ],
            summaryText: `${it.xLabel}：${it.valueLabel}${unit}（${pctStr}）`,
          });
        }
        angle = nextAngle;
      });

      if (isDonut) {
        const innerMaxW = rIn * 1.65;
        els.push(
          `<text x="${cx}" y="${(cy - 6).toFixed(2)}" fill="${paint.muted}" font-size="10.5" font-weight="500" text-anchor="middle">合计</text>`,
          `<text x="${cx}" y="${(cy + 13).toFixed(2)}" fill="${paint.ink}" font-size="${chartLabelWidth(totalFormatted, 14.5) > innerMaxW ? 12 : 14.5}" font-weight="600" text-anchor="middle">${escapeSvgXml(fitChartLabel(totalFormatted, innerMaxW, 12.5))}</text>`
        );
      }
    }

    // 3-column ledger
    const ledgerX = sideBySide ? ringAreaW + 8 : 16;
    const ledgerW = sideBySide ? width - ledgerX - 14 : width - 32;
    const ledgerStartY = sideBySide ? Math.max(12, Math.floor((height - ledgerBlockH) / 2)) : ringBlockH + 6;
    const pctColW = 54;
    const valColW = Math.min(96, Math.floor(ledgerW * 0.34));
    const nameMaxW = Math.max(48, ledgerW - pctColW - valColW - 22);

    items.slice(0, maxLedgerRows).forEach((it, idx) => {
      const ry = ledgerStartY + idx * ledgerRowH;
      const cyRow = ry + ledgerRowH / 2;
      const col = chartSchemeColor(colorMap[it.category] ?? palette[idx % palette.length]!, scheme);
      const pctStr = ratioPercentString(it.rawValue, totalScaled, 1) || "0.0%";
      els.push(
        `<rect x="${ledgerX}" y="${(ry + 1).toFixed(2)}" width="${ledgerW}" height="${ledgerRowH - 2}" rx="5" fill="${idx % 2 === 0 ? paint.subtle : "none"}" fill-opacity="0.65"/>`,
        `<circle cx="${ledgerX + 9}" cy="${cyRow.toFixed(2)}" r="4" fill="${col}"/>`,
        `<text x="${ledgerX + 20}" y="${(cyRow + 4).toFixed(2)}" fill="${paint.ink}" font-size="11.5" font-weight="500">${escapeSvgXml(fitChartLabel(it.xLabel, nameMaxW, 11.5))}</text>`,
        `<text x="${ledgerX + ledgerW - pctColW - 6}" y="${(cyRow + 4).toFixed(2)}" fill="${paint.secondary}" font-size="11" font-weight="500" text-anchor="end">${escapeSvgXml(fitChartLabel(it.valueLabel + unit, valColW, 11))}</text>`,
        `<text x="${ledgerX + ledgerW - 6}" y="${(cyRow + 4).toFixed(2)}" fill="${paint.ink}" font-size="11" font-weight="600" text-anchor="end">${escapeSvgXml(pctStr)}</text>`
      );
      hotspots.push({
        id: `pie-row-${idx}`,
        shape: "rect",
        x: ledgerX,
        y: ry,
        width: ledgerW,
        height: ledgerRowH,
        title: it.xLabel,
        color: col,
        items: [
          { name: primaryY.label ?? primaryField?.name ?? "数值", value: it.valueLabel + unit },
          { name: "占比", value: pctStr },
        ],
        summaryText: `${it.xLabel}：${it.valueLabel}${unit}（${pctStr}）`,
      });
    });

    if (items.length > maxLedgerRows) {
      els.push(
        `<text x="${ledgerX + 20}" y="${ledgerStartY + maxLedgerRows * ledgerRowH + 13}" fill="${paint.muted}" font-size="10.5">其余 ${items.length - maxLedgerRows} 项已归入圆环切片</text>`
      );
    }

    return { kind: definition.type, width, height, scheme, svgBody: els.join(""), hotspots };
  }

  // === RANKING (Top-3 Podium Badges + Lollipop Stems + Glowing Dots) ===
  if (definition.type === "ranking") {
    const sorted = [...rows]
      .filter((r) => r.y !== null)
      .sort((a, b) => descendingChartValue(a.rawValue, b.rawValue));
    const rowH = 34;
    const padT = 10;
    const padB = 26;
    const height = Math.max(120, padT + sorted.length * rowH + padB);
    const badgeW = 28;
    const labelW = Math.min(
      Math.floor(width * 0.28),
      Math.max(64, ...sorted.map((r) => Math.ceil(chartLabelWidth(r.xLabel, 11.5)) + 12))
    );
    const readoutW = Math.min(
      108,
      Math.max(58, ...sorted.map((r) => Math.ceil(chartLabelWidth(r.valueLabel + unit, 11.5)) + 14))
    );
    const trackX = 10 + badgeW + labelW + 8;
    const trackW = Math.max(60, width - trackX - readoutW - 8);

    const vals = sorted.map((r) => r.y!);
    const minVal = Math.min(0, ...vals);
    const maxVal = Math.max(1e-9, ...vals);
    const dom = nicePlotExtent([minVal, maxVal], true, 3);
    const sx = (v: number) => trackX + ((v - dom[0]) / Math.max(1e-9, dom[1] - dom[0])) * trackW;
    const zeroX = sx(Math.max(dom[0], 0));

    const defs: string[] = [];
    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    for (const xt of niceLinearTicks(dom, compact ? 3 : 4)) {
      const px = sx(xt);
      els.push(
        `<line x1="${px.toFixed(2)}" y1="${padT}" x2="${px.toFixed(2)}" y2="${padT + sorted.length * rowH}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${px.toFixed(2)}" y="${height - 8}" fill="${paint.faint}" font-size="10" text-anchor="middle">${escapeSvgXml(chartRichNumberFormat(xt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }

    sorted.forEach((r, idx) => {
      const rank = idx + 1;
      const top = padT + idx * rowH;
      const cy = top + rowH / 2;
      const col = chartSchemeColor(colorMap[r.category] ?? palette[idx % palette.length]!, scheme);
      const gradId = `rkGrad-${idx}`;
      defs.push(
        `<linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${col}" stop-opacity="0.32"/><stop offset="100%" stop-color="${col}" stop-opacity="0.95"/></linearGradient>`
      );

      if (rank <= 3) {
        const tinted = chartTintedSurface(col, scheme, 0);
        els.push(
          `<rect x="10" y="${(cy - 9.5).toFixed(2)}" width="20" height="19" rx="6" fill="${tinted.fill}" stroke="${tinted.stroke}" stroke-width="1"/>`,
          `<text x="20" y="${(cy + 3.8).toFixed(2)}" fill="${col}" font-size="11" font-weight="600" text-anchor="middle">${rank}</text>`
        );
      } else {
        els.push(
          `<text x="20" y="${(cy + 3.8).toFixed(2)}" fill="${paint.muted}" font-size="11" font-weight="500" text-anchor="middle">${rank}</text>`
        );
      }

      els.push(
        `<text x="${10 + badgeW}" y="${(cy + 4).toFixed(2)}" fill="${paint.ink}" font-size="11.5" font-weight="${rank <= 3 ? 600 : 500}">${escapeSvgXml(fitChartLabel(r.xLabel, labelW - 6, 11.5))}</text>`,
        `<line x1="${trackX}" y1="${cy.toFixed(2)}" x2="${trackX + trackW}" y2="${cy.toFixed(2)}" stroke="${paint.track}" stroke-width="5" stroke-linecap="round"/>`
      );

      const vx = sx(r.y!);
      const xStart = Math.min(zeroX, vx);
      const xEnd = Math.max(zeroX, vx);
      if (xEnd - xStart > 0.5) {
        els.push(
          `<line x1="${xStart.toFixed(2)}" y1="${cy.toFixed(2)}" x2="${xEnd.toFixed(2)}" y2="${cy.toFixed(2)}" stroke="url(#${gradId})" stroke-width="5" stroke-linecap="round"/>`
        );
      }
      if (rank <= 3) {
        els.push(
          `<circle cx="${vx.toFixed(2)}" cy="${cy.toFixed(2)}" r="8" fill="${col}" fill-opacity="${dark ? 0.24 : 0.18}"/>`
        );
      }
      els.push(
        `<circle cx="${vx.toFixed(2)}" cy="${cy.toFixed(2)}" r="4.2" fill="${col}" stroke="${paint.surface}" stroke-width="1.6"/>`,
        `<text x="${width - 8}" y="${(cy + 4).toFixed(2)}" fill="${rank <= 3 ? paint.ink : paint.secondary}" font-size="11.5" font-weight="${rank <= 3 ? 600 : 500}" text-anchor="end">${escapeSvgXml(r.valueLabel + unit)}</text>`
      );

      hotspots.push({
        id: `rk-${idx}`,
        shape: "rect",
        x: 6,
        y: top,
        width: width - 12,
        height: rowH,
        title: `#${rank} ${r.xLabel}`,
        color: col,
        items: [
          { name: "排名", value: `第 ${rank} 名` },
          { name: primaryY.label ?? primaryField?.name ?? "数值", value: r.valueLabel + unit },
        ],
        summaryText: `第 ${rank} 名 ${r.xLabel}：${r.valueLabel}${unit}`,
      });
    });

    return {
      kind: "ranking",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === FUNNEL (Stepped Blue-Teal Bars + Bezier Flow Ribbons + Step & Overall Conversion) ===
  if (definition.type === "funnel") {
    const stages = rows.filter((r) => r.y !== null && r.y >= 0);
    const stageH = 38;
    const gapH = 12;
    const padT = 12;
    const footerH = stages.length >= 2 ? 32 : 12;
    const height = Math.max(
      130,
      padT + stages.length * stageH + Math.max(0, stages.length - 1) * gapH + footerH
    );

    const labelColW = Math.min(Math.floor(width * 0.24), compact ? 78 : 118);
    const statColW = compact ? 92 : 138;
    const funnelX = labelColW + 10;
    const funnelW = Math.max(80, width - funnelX - statColW - 10);
    const centerX = funnelX + funnelW / 2;
    const maxVal = Math.max(1e-9, ...stages.map((s) => s.y ?? 0));

    const stageRects = stages.map((st, idx) => {
      const val = Math.max(0, st.y ?? 0);
      const ratio = maxVal > 0 ? val / maxVal : 0;
      const bw = val > 0 ? Math.max(24, funnelW * ratio) : 4;
      const y0 = padT + idx * (stageH + gapH);
      const slotIdx = FUNNEL_PALETTE_SLOTS[idx % FUNNEL_PALETTE_SLOTS.length]!;
      const col = palette[slotIdx]!;
      return {
        st,
        idx,
        bw,
        x0: centerX - bw / 2,
        x1: centerX + bw / 2,
        y0,
        y1: y0 + stageH,
        col,
      };
    });

    const defs: string[] = [];
    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    // Draw translucent cubic Bezier ribbons between consecutive stages
    for (let i = 0; i < stageRects.length - 1; i++) {
      const cur = stageRects[i]!;
      const nxt = stageRects[i + 1]!;
      const midY = (cur.y1 + nxt.y0) / 2;
      const ribGrad = `fnRib-${i}`;
      defs.push(
        `<linearGradient id="${ribGrad}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${cur.col}" stop-opacity="${dark ? 0.22 : 0.16}"/><stop offset="100%" stop-color="${nxt.col}" stop-opacity="${dark ? 0.14 : 0.1}"/></linearGradient>`
      );
      const d = [
        `M${(cur.x0 + 3).toFixed(2)},${cur.y1.toFixed(2)}`,
        `C${(cur.x0 + 3).toFixed(2)},${midY.toFixed(2)} ${(nxt.x0 + 3).toFixed(2)},${midY.toFixed(2)} ${(nxt.x0 + 3).toFixed(2)},${nxt.y0.toFixed(2)}`,
        `L${(nxt.x1 - 3).toFixed(2)},${nxt.y0.toFixed(2)}`,
        `C${(nxt.x1 - 3).toFixed(2)},${midY.toFixed(2)} ${(cur.x1 - 3).toFixed(2)},${midY.toFixed(2)} ${(cur.x1 - 3).toFixed(2)},${cur.y1.toFixed(2)}`,
        "Z",
      ].join(" ");
      els.push(`<path d="${d}" fill="url(#${ribGrad})"/>`);
    }

    const firstRaw = stages[0]?.rawValue ?? null;
    stageRects.forEach((sr, idx) => {
      const barGrad = `fnBar-${idx}`;
      defs.push(
        `<linearGradient id="${barGrad}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${mixHex(paint.surface, sr.col, 0.78)}"/><stop offset="50%" stop-color="${sr.col}"/><stop offset="100%" stop-color="${mixHex(paint.surface, sr.col, 0.84)}"/></linearGradient>`
      );
      const cy = (sr.y0 + sr.y1) / 2;
      els.push(
        `<text x="${labelColW}" y="${(cy + 4).toFixed(2)}" fill="${paint.ink}" font-size="11.5" font-weight="500" text-anchor="end">${escapeSvgXml(fitChartLabel(sr.st.xLabel, labelColW - 8, 11.5))}</text>`,
        `<rect x="${funnelX}" y="${sr.y0.toFixed(2)}" width="${funnelW}" height="${stageH}" rx="7" fill="${paint.track}" fill-opacity="0.55"/>`,
        `<rect x="${sr.x0.toFixed(2)}" y="${sr.y0.toFixed(2)}" width="${sr.bw.toFixed(2)}" height="${stageH}" rx="7" fill="url(#${barGrad})"/>`
      );

      const stepPct = idx > 0 ? ratioPercentString(sr.st.rawValue, stages[idx - 1]!.rawValue, 1) : "100%";
      const overallPct =
        idx > 0 && firstRaw !== null ? ratioPercentString(sr.st.rawValue, firstRaw, 1) : "100%";

      if (sr.bw >= 64) {
        els.push(
          `<text x="${centerX.toFixed(2)}" y="${(cy + 4).toFixed(2)}" fill="#FFFFFF" font-size="11" font-weight="600" text-anchor="middle">${escapeSvgXml(fitChartLabel(sr.st.valueLabel + unit, sr.bw - 12, 11))}</text>`
        );
      }

      const rightX = funnelX + funnelW + 10;
      if (idx === 0) {
        els.push(
          `<text x="${rightX}" y="${(cy + 4).toFixed(2)}" fill="${paint.secondary}" font-size="11" font-weight="600">${escapeSvgXml(fitChartLabel(sr.st.valueLabel + unit, statColW - 6, 11))}</text>`
        );
      } else {
        const pillText = stepPct ? `转化 ${stepPct}` : "—";
        const pillW = Math.min(statColW - 6, Math.ceil(chartLabelWidth(pillText, 10.5)) + 14);
        els.push(
          `<rect x="${rightX}" y="${(cy - 9).toFixed(2)}" width="${pillW}" height="18" rx="6" fill="${paint.subtle}" stroke="${paint.grid}" stroke-width="1"/>`,
          `<text x="${(rightX + pillW / 2).toFixed(2)}" y="${(cy + 3.5).toFixed(2)}" fill="${sr.col}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeSvgXml(pillText)}</text>`
        );
      }

      hotspots.push({
        id: `fn-${idx}`,
        shape: "rect",
        x: 6,
        y: sr.y0,
        width: width - 12,
        height: stageH,
        title: sr.st.xLabel,
        color: sr.col,
        items: [
          { name: primaryY.label ?? primaryField?.name ?? "规模", value: sr.st.valueLabel + unit },
          ...(idx > 0 && stepPct ? [{ name: "上步转化率", value: stepPct }] : []),
          ...(idx > 0 && overallPct ? [{ name: "累计转化率", value: overallPct }] : []),
        ],
        summaryText: `${sr.st.xLabel}：${sr.st.valueLabel}${unit}${idx > 0 && stepPct ? `（上步转化 ${stepPct}）` : ""}`,
      });
    });

    if (stages.length >= 2 && firstRaw !== null) {
      const totalConv = ratioPercentString(stages.at(-1)!.rawValue, firstRaw, 1);
      if (totalConv) {
        const fy = height - 10;
        els.push(
          `<text x="${centerX.toFixed(2)}" y="${fy}" fill="${paint.muted}" font-size="11" font-weight="500" text-anchor="middle">整体转化率（${escapeSvgXml(stages[0]!.xLabel)} → ${escapeSvgXml(stages.at(-1)!.xLabel)}）：<tspan fill="${paint.ink}" font-weight="600">${escapeSvgXml(totalConv)}</tspan></text>`
        );
      }
    }

    return {
      kind: "funnel",
      width,
      height,
      scheme,
      svgBody: `<defs>${defs.join("")}</defs>${els.join("")}`,
      hotspots,
    };
  }

  // === WATERFALL (Running Cumulative Bars + 45° Diagonal Vector Hatch on Totals + Step Links) ===
  if (definition.type === "waterfall") {
    const height = compact ? 242 : 268;
    const padT = 24;
    const padB = 36;
    const padL = compact ? 46 : 58;
    const padR = 16;
    const plotW = Math.max(60, width - padL - padR);
    const plotH = Math.max(60, height - padT - padB);

    interface WaterfallBar {
      idx: number;
      label: string;
      delta: number;
      start: number;
      end: number;
      total: boolean;
      valueLabel: string;
    }

    const wfBars: WaterfallBar[] = [];
    let running = 0;
    rows.forEach((r, idx) => {
      const val = r.y ?? 0;
      const isTot = isWaterfallTotalRow(block, r.rowIndex);
      if (isTot) {
        const endVal = val !== 0 || idx === 0 ? val : running;
        wfBars.push({
          idx,
          label: r.xLabel,
          delta: endVal,
          start: 0,
          end: endVal,
          total: true,
          valueLabel: r.valueLabel,
        });
        running = endVal;
      } else {
        const start = running;
        const end = running + val;
        wfBars.push({
          idx,
          label: r.xLabel,
          delta: val,
          start,
          end,
          total: false,
          valueLabel: r.valueLabel,
        });
        running = end;
      }
    });

    const extentVals = wfBars.flatMap((b) => [b.start, b.end, 0]);
    const yDom = nicePlotExtent(extentVals, true, compact ? 3 : 4);
    const sy = (v: number) => padT + plotH - ((v - yDom[0]) / Math.max(1e-9, yDom[1] - yDom[0])) * plotH;
    const slot = plotW / Math.max(1, wfBars.length);
    const barW = Math.min(36, Math.max(10, slot * 0.58));

    const statusSet = chartStatusColors[scheme];
    const els: string[] = [];
    const hotspots: ChartInteractiveHotspot[] = [];

    for (const yt of niceLinearTicks(yDom, compact ? 3 : 4)) {
      const py = sy(yt);
      els.push(
        `<line x1="${padL}" y1="${py.toFixed(2)}" x2="${padL + plotW}" y2="${py.toFixed(2)}" stroke="${paint.fineGrid}" stroke-dasharray="2 3" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(2)}" fill="${paint.faint}" font-size="10.5" text-anchor="end">${escapeSvgXml(chartRichNumberFormat(yt, precision, isPctField ? "percent" : "number"))}</text>`
      );
    }
    const zeroY = sy(0);
    els.push(
      `<line x1="${padL}" y1="${zeroY.toFixed(2)}" x2="${padL + plotW}" y2="${zeroY.toFixed(2)}" stroke="${paint.grid}" stroke-width="1.1"/>`
    );

    const hatchInput: Array<{ x0: number; x1: number; yMin: number; yMax: number; total?: boolean }> = [];
    const labelStep = wfBars.length > 10 ? Math.ceil(wfBars.length / 7) : 1;

    wfBars.forEach((b, i) => {
      const cx = padL + (i + 0.5) * slot;
      const bx = cx - barW / 2;
      const yMin = Math.min(b.start, b.end);
      const yMax = Math.max(b.start, b.end);
      const pyTop = sy(yMax);
      const pyBot = sy(yMin);
      const bh = Math.max(2, pyBot - pyTop);
      const col = b.total ? statusSet.total : b.delta >= 0 ? statusSet.positive : statusSet.negative;

      // Step connector from previous bar end
      if (i > 0) {
        const prev = wfBars[i - 1]!;
        const prevCx = padL + (i - 0.5) * slot;
        const connY = sy(prev.end);
        els.push(
          `<line x1="${(prevCx + barW / 2).toFixed(2)}" y1="${connY.toFixed(2)}" x2="${bx.toFixed(2)}" y2="${connY.toFixed(2)}" stroke="${paint.context}" stroke-dasharray="3 2" stroke-width="1"/>`
        );
      }

      const roundBottom = !b.total && b.delta < 0;
      els.push(
        `<path d="${topRoundedBarPath(bx, pyTop, barW, bh, 4.5, roundBottom)}" fill="${col}" fill-opacity="${b.total ? (dark ? 0.78 : 0.86) : 0.9}"/>`
      );

      if (b.total) {
        hatchInput.push({
          x0: bx - padL,
          x1: bx - padL + barW,
          yMin,
          yMax,
          total: true,
        });
      }

      if (slot >= 34 && wfBars.length <= 12) {
        const prefix = !b.total && b.delta > 0 && !b.valueLabel.startsWith("+") ? "+" : "";
        const text = `${prefix}${b.valueLabel}`;
        const ly = !b.total && b.delta < 0 ? Math.min(padT + plotH - 2, pyBot + 13) : Math.max(12, pyTop - 6);
        els.push(
          `<text x="${cx.toFixed(2)}" y="${ly.toFixed(2)}" fill="${b.total ? paint.ink : col}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeSvgXml(text)}</text>`
        );
      }

      if (i % labelStep === 0 || i === wfBars.length - 1) {
        els.push(
          `<text x="${cx.toFixed(2)}" y="${padT + plotH + 17}" fill="${b.total ? paint.ink : paint.muted}" font-size="10.5" font-weight="${b.total ? 600 : 400}" text-anchor="middle">${escapeSvgXml(fitChartLabel(b.label, Math.max(28, slot * labelStep - 4), 10.5))}</text>`
        );
      }

      hotspots.push({
        id: `wf-${i}`,
        shape: "rect",
        x: bx,
        y: pyTop,
        width: barW,
        height: Math.max(12, bh),
        title: b.label,
        color: col,
        items: [
          {
            name: b.total ? "合计值" : "增减贡献",
            value: `${!b.total && b.delta > 0 && !b.valueLabel.startsWith("+") ? "+" : ""}${b.valueLabel}${unit}`,
          },
          ...(!b.total
            ? [
                {
                  name: "累计至当前",
                  value: chartRichNumberFormat(b.end, precision, isPctField ? "percent" : "number") + unit,
                },
              ]
            : []),
        ],
        summaryText: `${b.label}：${b.valueLabel}${unit}`,
      });
    });

    // Vector 45-degree hatch overlay on total bars
    const hatchSegs = waterfallHatchSegments(hatchInput, plotW, yDom, plotW, plotH, 6);
    for (const seg of hatchSegs) {
      els.push(
        `<line x1="${(padL + seg.x0).toFixed(2)}" y1="${sy(seg.y0).toFixed(2)}" x2="${(padL + seg.x1).toFixed(2)}" y2="${sy(seg.y1).toFixed(2)}" stroke="${paint.surface}" stroke-opacity="0.34" stroke-width="1.1" stroke-linecap="round"/>`
      );
    }

    return { kind: "waterfall", width, height, scheme, svgBody: els.join(""), hotspots };
  }

  throw new Error(`Unsupported part/flow chart type: ${definition.type}`);
}
