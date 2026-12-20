import { chartContentColors, type ChartDataScheme } from "./ChartColors.js";
import { escapeSvgXml, fitChartLabel } from "./ChartFormat.js";
import type { RenderedChartScene } from "./ChartLayout.js";
import {
  CHART_CATALOG_SPECS,
  assertVeloomChartData,
  type VeloomChartBlock,
  type VeloomChartType,
} from "./ChartSchema.js";
import { renderCartesianChartBody } from "./ChartSvgCartesian.js";
import { renderSeriesChartBody } from "./ChartSvgSeries.js";
import { renderDistributionChartBody } from "./ChartSvgDistribution.js";
import { renderGoalAndTreeChartBody } from "./ChartSvgGoalAndTree.js";
import { renderPartAndFlowChartBody } from "./ChartSvgPartAndFlow.js";

export interface RenderVeloomChartOptions {
  scheme?: ChartDataScheme;
  width?: number;
  uidPrefix?: string;
}

const PART_AND_FLOW_TYPES = new Set<VeloomChartType>(["pie", "donut", "ranking", "funnel", "waterfall"]);

const GOAL_AND_TREE_TYPES = new Set<VeloomChartType>(["treemap", "progress"]);
const SERIES_TYPES = new Set<VeloomChartType>(["line", "area", "combo"]);

const DISTRIBUTION_TYPES = new Set<VeloomChartType>(["heatmap", "pareto", "boxplot", "histogram", "radar"]);

const SVG_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Inter', system-ui, sans-serif";

function scopeSvgGradientIds(svgBody: string, prefix: string): string {
  const safe = prefix.replace(/[^A-Za-z0-9_-]/g, "_");
  return svgBody
    .replace(/\bid="([A-Za-z0-9_-]+)"/g, `id="${safe}_$1"`)
    .replace(/url\(#([A-Za-z0-9_-]+)\)/g, `url(#${safe}_$1)`);
}

export function buildStandaloneChartCardSvg(
  block: VeloomChartBlock,
  body: Omit<RenderedChartScene, "fullSvg">
): string {
  const colors = chartContentColors[body.scheme];
  const spec = CHART_CATALOG_SPECS.find((s) => s.type === block.definition.type);
  const padX = 20;
  const headerTop = 18;
  const hasSubtitle = Boolean(block.subtitle?.trim());
  const hasSource = Boolean(block.sourceNote?.trim());
  const headerH = hasSubtitle ? 52 : 34;
  const footerH = hasSource ? 26 : 12;
  const cardW = body.width + padX * 2;
  const cardH = headerTop + headerH + body.height + footerH;

  const badgeLabel = spec?.label ?? block.definition.type;
  const badgeW = Math.min(132, badgeLabel.length * 11 + 18);

  const chrome: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${cardW}" height="${cardH}" viewBox="0 0 ${cardW} ${cardH}" font-family="${SVG_FONT_FAMILY}">`,
    `<rect x="0.5" y="0.5" width="${cardW - 1}" height="${cardH - 1}" rx="14" fill="${colors.surface}" stroke="${colors.line}" stroke-width="1"/>`,
    `<text x="${padX}" y="${headerTop + 16}" fill="${colors.ink}" font-size="15" font-weight="600">${escapeSvgXml(fitChartLabel(block.title, body.width - badgeW - 12, 15))}</text>`,
    `<rect x="${cardW - padX - badgeW}" y="${headerTop + 1}" width="${badgeW}" height="21" rx="6" fill="${colors.subtle}" stroke="${colors.line}" stroke-width="1"/>`,
    `<text x="${cardW - padX - badgeW / 2}" y="${headerTop + 15}" fill="${colors.secondary}" font-size="10.5" font-weight="500" text-anchor="middle">${escapeSvgXml(badgeLabel)}</text>`,
  ];

  if (hasSubtitle) {
    chrome.push(
      `<text x="${padX}" y="${headerTop + 36}" fill="${colors.muted}" font-size="11.5">${escapeSvgXml(fitChartLabel(block.subtitle!.trim(), body.width - 8, 11.5))}</text>`
    );
  }

  chrome.push(`<g transform="translate(${padX}, ${headerTop + headerH})">${body.svgBody}</g>`);

  if (hasSource) {
    chrome.push(
      `<text x="${padX}" y="${cardH - 10}" fill="${colors.faint}" font-size="10.5">来源：${escapeSvgXml(fitChartLabel(block.sourceNote!.trim(), body.width - 40, 10.5))}</text>`
    );
  }

  chrome.push("</svg>");
  return chrome.join("");
}

export function renderVeloomChartScene(
  block: VeloomChartBlock,
  options: RenderVeloomChartOptions = {}
): RenderedChartScene {
  assertVeloomChartData(block);
  const scheme: ChartDataScheme = options.scheme ?? "light";
  const width = Math.max(260, Math.min(1400, Math.round(options.width ?? 620)));
  const type = block.definition.type;

  const rawBody = PART_AND_FLOW_TYPES.has(type)
    ? renderPartAndFlowChartBody(block, scheme, width)
    : GOAL_AND_TREE_TYPES.has(type)
      ? renderGoalAndTreeChartBody(block, scheme, width)
      : DISTRIBUTION_TYPES.has(type)
        ? renderDistributionChartBody(block, scheme, width)
        : SERIES_TYPES.has(type)
          ? renderSeriesChartBody(block, scheme, width)
          : renderCartesianChartBody(block, scheme, width);

  const scopedBody = {
    ...rawBody,
    svgBody: scopeSvgGradientIds(rawBody.svgBody, options.uidPrefix ?? block.id),
  };

  return {
    ...scopedBody,
    fullSvg: buildStandaloneChartCardSvg(block, scopedBody),
  };
}
