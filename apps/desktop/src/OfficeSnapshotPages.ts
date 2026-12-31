import { extname } from "node:path";
import type { PptBlockPreview, PptParagraphPreview, PptTextRunPreview } from "@veloom/shared/Types.js";
import type { SnapshotDocument, SnapshotOptions, SnapshotPage } from "./OfficeSnapshot.js";
import { escapeText, fontCss, pageChart, pageHtml } from "./OfficeSnapshotPageHtml.js";
import { snapshotWord } from "./OfficeSnapshotWord.js";
import { parseStyledPptxSlides } from "./PptxPreviewParser.js";

function runHtml(run: PptTextRunPreview) {
  const decoration = [run.underline && "underline", run.strike && "line-through"].filter(Boolean).join(" ");
  const style = [
    fontCss(run.fontFamily),
    run.fontSizePt && `font-size:${run.fontSizePt}pt;`,
    run.bold && "font-weight:bold;",
    run.italic && "font-style:italic;",
    run.color && `color:${run.color};`,
    decoration && `text-decoration:${decoration};`,
  ]
    .filter(Boolean)
    .join("");
  return `<span style="${style}">${escapeText(run.text)}</span>`;
}

function paragraphHtml(p: PptParagraphPreview) {
  const advance = p.lineHeightPt != null ? p.lineHeightPt + "pt" : (p.lineHeight ?? "normal");
  const style =
    `text-align:${p.align ?? "left"};line-height:${advance};font-size:${p.runs[0]?.fontSizePt ?? 16}pt;` +
    `margin:${p.spaceBeforePt ?? 0}pt 0 ${p.spaceAfterPt ?? 0}pt ${(p.level ?? 0) * 1.25}em`;
  const bullet = p.bullet ? runHtml({ ...p.runs[0], text: p.bullet + " " }) : "";
  const content = p.runs.some((run) => run.text) ? p.runs.map(runHtml).join("") : "<br>";
  return `<p style="${style}">${bullet}${content}</p>`;
}

function tableHtml(block: PptBlockPreview) {
  const cols = block.colWidths?.map((w) => `<col style="width:${w}%">`).join("") ?? "";
  const rows = (block.styledRows ?? []).map((row) => {
    const cells = row.map((cell) => {
      const style =
        `background:${cell.fill ?? "transparent"};color:${cell.color ?? "inherit"};font-weight:${cell.bold ? "bold" : "normal"};` +
        `font-size:${cell.fontSizePt ?? 13}pt;text-align:${cell.align ?? "left"}`;
      return `<td colspan="${cell.colSpan ?? 1}" rowspan="${cell.rowSpan ?? 1}" style="${style}">${escapeText(cell.text)}</td>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  return `<table><colgroup>${cols}</colgroup>${rows.join("")}</table>`;
}

function shapeHtml(block: PptBlockPreview, width: number, height: number) {
  const color = block.borderColor ?? "transparent";
  const line = block.borderWidthPt ?? 1;
  if (block.shapeKind === "line") {
    const length = Math.hypot(width, height);
    return `<div style="width:${length}px;border-top:${line}pt solid ${color};transform-origin:left top;transform:rotate(${Math.atan2(height, width)}rad)"></div>`;
  }
  if (block.kind === "table") return tableHtml(block);
  const radius = block.shapeKind === "ellipse" ? "50%" : block.shapeKind === "roundRect" ? "12px" : "0";
  const paint =
    `background:${block.fill ?? "transparent"};border-radius:${radius};` +
    (block.borderColor ? `border:${line}pt solid ${color};` : "");
  const image = block.imageDataUrl
    ? `<img src="${block.imageDataUrl}" style="object-fit:${block.objectFit ?? "contain"};border-radius:${radius}" alt="">`
    : "";
  const pad = block.paddingPt ?? [3.6, 7.2, 3.6, 7.2];
  const justify =
    block.verticalAlign === "middle"
      ? "center"
      : block.verticalAlign === "bottom"
        ? "flex-end"
        : "flex-start";
  const text = block.paragraphs?.map(paragraphHtml).join("") ?? "";
  return (
    `<div class="paint" style="${paint}">${image}</div>` +
    (text
      ? `<div class="text" style="padding:${pad.join("pt ")}pt;justify-content:${justify}">${text}</div>`
      : "")
  );
}

async function snapshotSlides(path: string, options: SnapshotOptions): Promise<SnapshotDocument> {
  const charts = new Map<string, Awaited<ReturnType<typeof pageChart>>>();
  const problems = new Map<number, Set<string>>();
  const result = await parseStyledPptxSlides(path, {
    pages: options.pages,
    signal: options.signal,
    onChart: async (id, source) => {
      const chart = await pageChart(source);
      charts.set(id, { ...chart, warnings: chart.warnings.map((detail) => source.part + " · " + detail) });
    },
    onWarning: (page, message) => {
      if (!problems.has(page)) problems.set(page, new Set());
      problems.get(page)?.add(message);
    },
  });
  const pages = result.slides.map((slide): SnapshotPage => {
    options.signal?.throwIfAborted();
    const width = slide.slideWidthPx ?? 1280;
    const height = slide.slideHeightPx ?? 720;
    const page = slide.slideNumber;
    const warnings = problems.get(page) ?? new Set<string>();
    const chartFacts: Record<string, unknown>[] = [];
    const content = slide.blocks.map((block) => {
      const box = block.box;
      if (!box) {
        warnings.add("有对象在幻灯片和版式中均无可用位置，未绘制。");
        return "";
      }
      const w = box.w * width;
      const h = box.h * height;
      const pos = `left:${box.x * width}px;top:${box.y * height}px;width:${w}px;height:${h}px;transform:rotate(${block.rotation ?? 0}deg)`;
      const chart = charts.get(block.id);
      let html: string;
      if (chart) {
        html = chart.html;
        for (const warning of chart.warnings) warnings.add(warning);
        chartFacts.push({
          ...chart.facts,
          boxPx: { x: box.x * width, y: box.y * height, width: w, height: h },
        });
      } else {
        html = shapeHtml(block, w, h);
      }
      return `<div class="object" style="${pos}">${html}</div>`;
    });
    if (slide.backgroundImageDataUrl) content.unshift(`<img src="${slide.backgroundImageDataUrl}" alt="">`);
    const html = pageHtml(
      width,
      height,
      content.join(""),
      `
      body{background:${slide.background ?? "white"};font-family:Calibri,Arial,sans-serif}
      .object,.paint,img,.text{position:absolute}
      .paint,img,.text{inset:0;width:100%;height:100%}
      .text{display:flex;flex-direction:column}
      p{flex:none}
      table{height:100%}
      td{white-space:pre-wrap;overflow-wrap:anywhere;padding:3.6pt 7.2pt;border:1px solid white}
    `
    );
    return {
      page,
      width,
      height,
      html,
      label: `第 ${page} 页`,
      warnings: [...warnings],
      facts: { title: slide.title, charts: chartFacts },
    };
  });
  return { pageCount: result.pageCount, pages, warnings: result.warnings };
}

export async function snapshotPages(path: string, options: SnapshotOptions): Promise<SnapshotDocument> {
  options.signal?.throwIfAborted();
  switch (extname(path).toLowerCase()) {
    case ".pptx":
      return snapshotSlides(path, options);
    case ".docx":
      return snapshotWord(path, options);
    default:
      throw new Error("按页快照支持 PPTX 和 DOCX 文件。");
  }
}
