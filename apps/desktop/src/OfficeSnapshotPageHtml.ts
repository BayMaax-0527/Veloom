import { escapeSvgXml } from "@veloom/shared/charts/ChartFormat.js";
import { OfficeWorkbookPackage } from "@veloom/shared/OfficeWorkbookPackage.js";
import {
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import type JSZip from "jszip";
import { renderSnapshotChart } from "./OfficeSnapshotChart.js";
import { chartRanges } from "./OfficeSnapshotSheetData.js";
import { attrRelId, directChild, findZipEntry, parseXmlDoc, readPartRelations } from "./PptxXmlColor.js";

export { escapeSvgXml as escapeText };

// Quoted CSS names are document data, never arbitrary CSS. Preserve non-Latin typefaces.
export function fontCss(family?: string) {
  const names = family
    ?.split(",")
    .map((name) => name.trim())
    .filter((name) => name && !/['"\\;\x00-\x1f<>]/.test(name));
  return names?.length
    ? `font-family:${[...new Set(names)].map((name) => `'${escapeSvgXml(name)}'`).join(",")},sans-serif;`
    : "";
}

export function pageHtml(width: number, height: number, content: string, style: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;overflow:hidden}
    body{position:relative;width:${width}px;height:${height}px;background:white}
    p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
    table{table-layout:fixed;border-collapse:collapse;width:100%}
    ${style}
  </style></head><body>${content}</body></html>`;
}

export interface PageChart {
  zip: JSZip;
  tracker: ZipByteTracker;
  part: string;
  theme?: Record<string, string>;
  width: number;
  height: number;
}

export async function pageChart({ zip, tracker, part, width, height, theme }: PageChart) {
  const file = findZipEntry(zip, part);
  const root = file && parseXmlDoc(await readBoundedZipText(file, tracker));
  if (!root) return { html: "", warnings: ["图表部件缺失或无效，未绘制。"], facts: {} };
  const embedded = attrRelId(directChild(root, "externalData"));
  let ranges: Awaited<ReturnType<typeof chartRanges>> | undefined;
  let warning: string | undefined;
  if (embedded) {
    // Only follow local package relationships. The chart cache remains useful if an
    // external spreadsheet isn't part of the document.
    const rel = (await readPartRelations(zip, part, tracker)).get(embedded);
    const entry = rel && findZipEntry(zip, rel.target);
    if (entry) {
      const data = await readBoundedZipBuffer(entry, tracker);
      try {
        ranges = await chartRanges(await OfficeWorkbookPackage.load(data), root);
      } catch {
        warning = "图表内嵌数据表无法读取，使用文件内的图表缓存。";
      }
    } else warning = "图表数据表不在当前文件内，仅使用图表缓存。";
  }
  try {
    const chart = renderSnapshotChart(root, width, height, { theme, ranges });
    if (warning) chart.warnings.push(warning);
    return chart;
  } catch (error) {
    // A damaged chart shouldn't hide the rest of the page.
    const detail = error instanceof Error ? error.message : String(error);
    return { html: "", warnings: [`未能绘制图表（${detail}）。`], facts: {} };
  }
}
