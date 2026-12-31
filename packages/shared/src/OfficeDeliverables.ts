import { Writable } from "node:stream";
import {
  BorderStyle,
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  WidthType,
} from "docx";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { rasterizeVeloomChartToPng } from "./ChartRasterizer.js";
import type { FlexibleChartInput, VeloomChartBlock } from "./charts/ChartSchema.js";
import { markdownToDocxSections } from "./OfficeMarkdown.js";

export { markdownToDocxSections, markdownToPptxSlides } from "./OfficeMarkdown.js";

export interface DocxSectionSpec {
  heading?: string;
  level?: 1 | 2 | 3;
  image?: {
    format: "png" | "jpg" | "gif" | "bmp";
    bytes: Uint8Array;
    width: number;
    height: number;
    alt: string;
  };
  chart?: VeloomChartBlock | FlexibleChartInput;
  paragraphs?: string[];
  bullets?: string[];
  callout?: string;
  table?: {
    headers: string[];
    rows: string[][];
  };
}

export interface DocxGenerationInput {
  title: string;
  subtitle?: string;
  author?: string;
  date?: string;
  includeCover?: boolean;
  includeToc?: boolean;
  markdown?: string;
  sections?: DocxSectionSpec[];
}

export type XlsxCellInput =
  string | number | boolean | null | undefined | { formula: string; result?: string | number };

export interface XlsxSheetSpec {
  name: string;
  columns?: Array<{ header: string; width?: number; numFmt?: string }>;
  headers?: string[];
  rows: XlsxCellInput[][];
  freezeHeader?: boolean;
  autoFilter?: boolean;
}

export interface XlsxGenerationInput {
  title?: string;
  creator?: string;
  sheets: XlsxSheetSpec[];
}

export interface PptxSlideSpec {
  layout?: "title" | "bullets" | "two_column" | "table" | "summary" | "chart";
  image?: {
    format: "png" | "jpg";
    bytes: Uint8Array;
    width: number;
    height: number;
    alt?: string;
  };
  chart?: VeloomChartBlock | FlexibleChartInput;
  title: string;
  subtitle?: string;
  bullets?: string[];
  leftTitle?: string;
  leftBullets?: string[];
  rightTitle?: string;
  rightBullets?: string[];
  table?: {
    headers: string[];
    rows: string[][];
  };
  notes?: string;
}

export interface PptxGenerationInput {
  title: string;
  subtitle?: string;
  author?: string;
  date?: string;
  theme?: "slate" | "ocean" | "emerald";
  slides: PptxSlideSpec[];
}

function parseInlineRuns(text: string, baseColor = "1F2937"): TextRun[] {
  const runs: TextRun[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      runs.push(new TextRun({ text: text.slice(last, match.index), color: baseColor, size: 22 }));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      runs.push(new TextRun({ text: token.slice(2, -2), bold: true, color: "111827", size: 22 }));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      runs.push(new TextRun({ text: token.slice(1, -1), font: "Menlo", color: "1D4ED8", size: 20 }));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      runs.push(new TextRun({ text: token.slice(1, -1), italics: true, color: baseColor, size: 22 }));
    }
    last = match.index + token.length;
  }
  if (last < text.length) {
    runs.push(new TextRun({ text: text.slice(last), color: baseColor, size: 22 }));
  }
  return runs.length > 0 ? runs : [new TextRun({ text, color: baseColor, size: 22 })];
}

export function maxColumnCount(headersLength: number, rows: readonly (readonly unknown[])[]): number {
  let maxCols = Math.max(headersLength, 1);
  for (let i = 0; i < rows.length; i += 1) {
    const len = rows[i]?.length ?? 0;
    if (len > maxCols) maxCols = len;
  }
  return maxCols;
}

function buildDocxTable(headers: string[], rows: string[][]): Table {
  const colCount = maxColumnCount(headers.length, rows);
  const border = { style: BorderStyle.SINGLE, size: 4, color: "D1D5DB" };
  const borders = { top: border, bottom: border, left: border, right: border };

  const headerRow = new TableRow({
    tableHeader: true,
    children: Array.from({ length: colCount }, (_, idx) => {
      const text = headers[idx] ?? "";
      return new TableCell({
        shading: { type: ShadingType.SOLID, color: "F1F5F9", fill: "F1F5F9" },
        borders,
        margins: { top: 100, bottom: 100, left: 130, right: 130 },
        children: [
          new Paragraph({
            children: [new TextRun({ text, bold: true, color: "0F172A", size: 20 })],
          }),
        ],
      });
    }),
  });

  const dataRows = rows.map(
    (row, rIdx) =>
      new TableRow({
        children: Array.from({ length: colCount }, (_, cIdx) => {
          const text = row[cIdx] ?? "";
          return new TableCell({
            shading:
              rIdx % 2 === 1 ? { type: ShadingType.SOLID, color: "F8FAFC", fill: "F8FAFC" } : undefined,
            borders,
            margins: { top: 80, bottom: 80, left: 130, right: 130 },
            children: [new Paragraph({ children: parseInlineRuns(text, "334155") })],
          });
        }),
      })
  );

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [headerRow, ...dataRows],
  });
}

export async function generateDocxBuffer(input: DocxGenerationInput): Promise<Buffer> {
  const sections =
    input.sections && input.sections.length > 0
      ? input.sections
      : input.markdown
        ? markdownToDocxSections(input.markdown)
        : [];
  const children: Array<Paragraph | Table | TableOfContents> = [];

  if (input.includeCover !== false) {
    children.push(
      new Paragraph({
        spacing: { before: 120, after: 120 },
        children: [new TextRun({ text: input.title || "文档", bold: true, size: 44, color: "0F172A" })],
      })
    );
    const metaParts = [
      input.subtitle,
      input.author,
      input.date || new Date().toISOString().slice(0, 10),
    ].filter(Boolean);
    if (metaParts.length > 0) {
      children.push(
        new Paragraph({
          spacing: { after: 260 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: "CBD5E1" } },
          children: [new TextRun({ text: metaParts.join("  ·  "), size: 20, color: "64748B" })],
        })
      );
    }
  }

  if (input.includeToc) {
    children.push(
      new TableOfContents("目录", {
        hyperlink: true,
        headingStyleRange: "1-3",
      })
    );
  }

  for (const sec of sections) {
    if (sec.heading) {
      const heading =
        sec.level === 1
          ? HeadingLevel.HEADING_1
          : sec.level === 3
            ? HeadingLevel.HEADING_3
            : HeadingLevel.HEADING_2;
      children.push(
        new Paragraph({
          heading,
          spacing: { before: 240, after: 120 },
          children: [
            new TextRun({
              text: sec.heading,
              bold: true,
              color: "0F172A",
              size: sec.level === 1 ? 32 : sec.level === 3 ? 24 : 28,
            }),
          ],
        })
      );
    }

    const resolvedDocxImage =
      sec.image ??
      (sec.chart
        ? await rasterizeVeloomChartToPng(sec.chart, { width: 640, scale: 2 }).then((r) => ({
            format: "png" as const,
            bytes: r.pngBytes,
            width: r.width,
            height: r.height,
            alt: r.alt,
          }))
        : undefined);

    if (resolvedDocxImage) {
      const { format, bytes, width, height, alt } = resolvedDocxImage;
      const scale = Math.min(1, 580 / width, 740 / height);
      children.push(
        new Paragraph({
          spacing: { before: 120, after: 160 },
          children: [
            new ImageRun({
              type: format,
              data: bytes,
              transformation: {
                width: Math.max(1, Math.round(width * scale)),
                height: Math.max(1, Math.round(height * scale)),
              },
              altText: { name: alt, title: alt, description: alt },
            }),
          ],
        })
      );
    }

    if (sec.callout) {
      children.push(
        new Paragraph({
          spacing: { before: 80, after: 140 },
          indent: { left: 220, right: 160 },
          shading: { type: ShadingType.SOLID, color: "F1F5F9", fill: "F1F5F9" },
          border: { left: { style: BorderStyle.SINGLE, size: 18, color: "2563EB" } },
          children: parseInlineRuns(sec.callout, "1E293B"),
        })
      );
    }

    for (const para of sec.paragraphs ?? []) {
      children.push(
        new Paragraph({
          spacing: { after: 120, line: 320 },
          children: parseInlineRuns(para),
        })
      );
    }

    for (const bullet of sec.bullets ?? []) {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          spacing: { after: 80, line: 300 },
          children: parseInlineRuns(bullet),
        })
      );
    }

    if (sec.table && (sec.table.headers.length > 0 || sec.table.rows.length > 0)) {
      children.push(buildDocxTable(sec.table.headers, sec.table.rows));
      children.push(new Paragraph({ spacing: { after: 120 }, text: "" }));
    }
  }

  if (children.length === 0) {
    children.push(new Paragraph({ text: input.title || "" }));
  }

  const doc = new Document({
    creator: input.author || "Veloom",
    title: input.title,
    sections: [
      {
        properties: {
          page: { margin: { top: 1200, bottom: 1200, left: 1280, right: 1280 } },
        },
        children,
      },
    ],
  });

  const packed = await Packer.toBuffer(doc);
  return Buffer.from(packed);
}

function estimateDisplayWidth(value: unknown): number {
  const s = value == null ? "" : String(value);
  let w = 0;
  for (const ch of s) {
    w += ch.charCodeAt(0) > 255 ? 2 : 1;
  }
  return w;
}

export function needsStreamingWorkbook(input: XlsxGenerationInput): boolean {
  return (
    input.sheets.reduce((sum, sheet) => sum + sheet.rows.reduce((n, row) => n + row.length, 0), 0) >= 25000
  );
}
export async function generateXlsxBuffer(input: XlsxGenerationInput): Promise<Buffer> {
  const streamRows = needsStreamingWorkbook(input);
  const chunks: Buffer[] = [];
  const writer = streamRows
    ? new ExcelJS.stream.xlsx.WorkbookWriter({
        useStyles: true,
        useSharedStrings: true,
        stream: new Writable({
          write(chunk, _encoding, done) {
            chunks.push(chunk);
            done();
          },
        }),
      })
    : null;
  const workbook = writer ?? new ExcelJS.Workbook();
  workbook.creator = input.creator?.trim() || "Veloom";
  workbook.created = new Date();
  if (input.title) workbook.title = input.title;
  const sheets = input.sheets.length > 0 ? input.sheets : [{ name: "Sheet1", headers: ["项目"], rows: [] }];
  const usedNames = new Set<string>();

  for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
    const spec = sheets[sIdx];
    const rawSheetName = (spec.name || `Sheet${sIdx + 1}`)
      .replace(/[\\/*?:[\]]+/g, "_")
      .trim()
      .replace(/^'+|'+$/g, "")
      .trim()
      .slice(0, 28);
    const baseName =
      !rawSheetName || rawSheetName.toLowerCase() === "history" ? `Sheet${sIdx + 1}` : rawSheetName;
    let uniqueName = baseName;
    let suffix = 2;
    while (usedNames.has(uniqueName.toLowerCase())) {
      uniqueName = `${baseName.slice(0, 25)}_${suffix++}`;
    }
    usedNames.add(uniqueName.toLowerCase());

    const headers = spec.columns?.map((c) => c.header) ?? spec.headers ?? [];
    const colCount = maxColumnCount(headers.length, spec.rows);

    const ws = workbook.addWorksheet(
      uniqueName,
      headers.length && spec.freezeHeader !== false ? { views: [{ state: "frozen", ySplit: 1 }] } : {}
    );
    for (let c = 1; c <= colCount; c += 1) {
      const explicitWidth = spec.columns?.[c - 1]?.width;
      if (explicitWidth) {
        ws.getColumn(c).width = explicitWidth;
        continue;
      }
      let maxW = estimateDisplayWidth(headers[c - 1] ?? "");
      for (const row of spec.rows.slice(0, 200)) {
        const val = row[c - 1];
        const preview =
          val && typeof val === "object" && "formula" in val ? (val.result ?? val.formula) : val;
        maxW = Math.max(maxW, estimateDisplayWidth(preview));
      }
      ws.getColumn(c).width = Math.min(46, Math.max(12, maxW + 4));
    }

    if (headers.length > 0 && spec.autoFilter !== false && spec.rows.length > 0) {
      ws.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: spec.rows.length + 1, column: colCount },
      };
    }
    if (headers.length > 0) {
      const headerRow = ws.addRow(headers);
      headerRow.height = 24;
      headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: "FF0F172A" }, size: 11 };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
        cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
        cell.border = {
          top: { style: "thin", color: { argb: "FFCBD5E1" } },
          bottom: { style: "medium", color: { argb: "FF94A3B8" } },
          left: { style: "thin", color: { argb: "FFE2E8F0" } },
          right: { style: "thin", color: { argb: "FFE2E8F0" } },
        };
      });
      if (writer) headerRow.commit();
    }

    // ExcelJS caches style IDs by object identity. Reuse the final style
    // within a column, stripe, value alignment and effective number format
    // so auto-formatted Date cells and formula/text cells never clobber numFmt.
    const bodyStyles = new Map<string, Partial<ExcelJS.Style>>();
    spec.rows.forEach((rawRow, rIdx) => {
      const normalized = rawRow.map((val) => {
        if (val && typeof val === "object" && "formula" in val) {
          const cleanFormula = String(val.formula || "")
            .replace(/^=/, "")
            .trim();
          return cleanFormula ? { formula: cleanFormula, result: val.result } : "";
        }
        if (typeof val === "string") {
          const trimmed = val.trim();
          if (
            trimmed.length > 1 &&
            trimmed[0] === "=" &&
            trimmed[1] !== "=" &&
            trimmed.slice(1).trim().length > 0
          ) {
            return { formula: trimmed.slice(1).trim() };
          }
        }
        return val ?? "";
      });
      const row = ws.addRow(normalized);
      row.height = 21;
      row.eachCell((cell, colNumber) => {
        if (!writer && cell.formula) workbook.calcProperties.fullCalcOnLoad = true;
        const numeric = typeof cell.value === "number";
        const colSpec = spec.columns?.[colNumber - 1];
        const effectiveFmt = colSpec?.numFmt ?? (typeof cell.numFmt === "string" ? cell.numFmt : "");
        const styleKey = `${colNumber}:${rIdx % 2}:${numeric ? 1 : 0}:${cell.type}:${effectiveFmt}`;
        const style = bodyStyles.get(styleKey);
        if (style) {
          cell.style = style;
          return;
        }
        if (colSpec?.numFmt) cell.numFmt = colSpec.numFmt;
        cell.font = { color: { argb: "FF1E293B" }, size: 10.5 };
        cell.alignment = {
          vertical: "middle",
          horizontal: numeric ? "right" : "left",
          wrapText: true,
        };
        if (rIdx % 2 === 1) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
        }
        cell.border = {
          top: { style: "thin", color: { argb: "FFE2E8F0" } },
          bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
          left: { style: "thin", color: { argb: "FFE2E8F0" } },
          right: { style: "thin", color: { argb: "FFE2E8F0" } },
        };
        bodyStyles.set(styleKey, cell.style);
      });
      if (writer) row.commit();
    });

    if (writer) ws.commit();
  }
  if (writer) {
    await writer.commit();
    return Buffer.concat(chunks);
  }
  const arrBuf = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

function xmlEsc(text: string): string {
  return (
    String(text ?? "")
      // Strip illegal XML 1.0 control characters (e.g., vertical tab 0x0B from pasted Office text)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
  );
}

function buildTextShapeXml(opts: {
  id: number;
  name: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  paragraphs: Array<{
    text: string;
    size?: number;
    bold?: boolean;
    color?: string;
    bullet?: boolean;
    align?: "l" | "ctr";
  }>;
  fillHex?: string;
}): string {
  const fillXml = opts.fillHex
    ? `<a:solidFill><a:srgbClr val="${opts.fillHex}"/></a:solidFill>`
    : "<a:noFill/>";
  const pXml =
    opts.paragraphs.length > 0
      ? opts.paragraphs
          .map((p) => {
            const sz = p.size ?? 1800;
            const b = p.bold ? ' b="1"' : "";
            const clr = p.color ?? "1E293B";
            const algn = p.align ?? "l";
            const bulletPrefix = p.bullet ? "•  " : "";
            return `<a:p><a:pPr algn="${algn}" marL="${p.bullet ? 228600 : 0}" indent="${p.bullet ? -171450 : 0}"><a:spcAft><a:spcPts val="1000"/></a:spcAft></a:pPr><a:r><a:rPr lang="zh-CN" sz="${sz}"${b} dirty="0"><a:solidFill><a:srgbClr val="${clr}"/></a:solidFill><a:latin typeface="Helvetica Neue"/><a:ea typeface="PingFang SC"/></a:rPr><a:t>${xmlEsc(bulletPrefix + p.text)}</a:t></a:r></a:p>`;
          })
          .join("")
      : '<a:p><a:endParaRPr lang="zh-CN"/></a:p>';
  return `<p:sp><p:nvSpPr><p:cNvPr id="${opts.id}" name="${xmlEsc(opts.name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXml}</p:spPr><p:txBody><a:bodyPr wrap="square" lIns="120000" tIns="90000" rIns="120000" bIns="90000"/><a:lstStyle/>${pXml}</p:txBody></p:sp>`;
}

function buildPptTableXml(id: number, headers: string[], rows: string[][], accentHex: string): string {
  const colCount = maxColumnCount(headers.length, rows);
  const totalWidth = 10900000;
  const colWidth = Math.floor(totalWidth / colCount);
  const gridCols = Array.from({ length: colCount }, () => `<a:gridCol w="${colWidth}"/>`).join("");
  const allRows = [headers, ...rows];
  const trXml = allRows
    .map((row, rIdx) => {
      const isHeader = rIdx === 0;
      const fill = isHeader ? accentHex : rIdx % 2 === 1 ? "F8FAFC" : "FFFFFF";
      const txtClr = isHeader ? "FFFFFF" : "1E293B";
      const cells = Array.from({ length: colCount }, (_, cIdx) => {
        const val = row[cIdx] ?? "";
        return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="${isHeader ? 1400 : 1300}"${isHeader ? ' b="1"' : ""} dirty="0"><a:solidFill><a:srgbClr val="${txtClr}"/></a:solidFill></a:rPr><a:t>${xmlEsc(val)}</a:t></a:r></a:p></a:txBody><a:tcPr marL="91440" marR="91440" marT="68580" marB="68580"><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`;
      }).join("");
      return `<a:tr h="420000">${cells}</a:tr>`;
    })
    .join("");
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="640000" y="1650000"/><a:ext cx="${totalWidth}" cy="4400000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${trXml}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function buildPptPictureXml(opts: {
  id: number;
  name: string;
  descr: string;
  rId: string;
  boxX: number;
  boxY: number;
  boxCx: number;
  boxCy: number;
  imgW: number;
  imgH: number;
}): string {
  const aspect = opts.imgW > 0 && opts.imgH > 0 ? opts.imgW / opts.imgH : 16 / 10;
  let cx = opts.boxCx;
  let cy = Math.round(cx / aspect);
  if (cy > opts.boxCy) {
    cy = opts.boxCy;
    cx = Math.round(cy * aspect);
  }
  const x = opts.boxX + Math.max(0, Math.round((opts.boxCx - cx) / 2));
  const y = opts.boxY + Math.max(0, Math.round((opts.boxCy - cy) / 2));
  return `<p:pic><p:nvPicPr><p:cNvPr id="${opts.id}" name="${xmlEsc(opts.name)}" descr="${xmlEsc(opts.descr)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${opts.rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

function buildSlideXml(
  slide: PptxSlideSpec,
  index: number,
  total: number,
  accentHex: string,
  imageRelId?: string
): string {
  const shapes: string[] = [];
  let shapeId = 2;

  // Top accent bar
  shapes.push(
    `<p:sp><p:nvSpPr><p:cNvPr id="${shapeId++}" name="AccentBar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="95000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${accentHex}"/></a:solidFill></p:spPr></p:sp>`
  );

  if (slide.layout === "title") {
    shapes.push(
      buildTextShapeXml({
        id: shapeId++,
        name: "CoverTitle",
        x: 900000,
        y: 2050000,
        cx: 10392000,
        cy: 1500000,
        paragraphs: [
          { text: slide.title, size: 4000, bold: true, color: "0F172A" },
          ...(slide.subtitle ? [{ text: slide.subtitle, size: 2000, color: "475569" }] : []),
        ],
      })
    );
  } else {
    shapes.push(
      buildTextShapeXml({
        id: shapeId++,
        name: "SlideTitle",
        x: 640000,
        y: 360000,
        cx: 10900000,
        cy: 860000,
        paragraphs: [
          { text: slide.title, size: 2800, bold: true, color: "0F172A" },
          ...(slide.subtitle ? [{ text: slide.subtitle, size: 1500, color: "64748B" }] : []),
        ],
      })
    );

    if (imageRelId && slide.image) {
      const hasBullets = Boolean(slide.bullets && slide.bullets.length > 0);
      if (hasBullets) {
        shapes.push(
          buildTextShapeXml({
            id: shapeId++,
            name: "ChartBullets",
            x: 640000,
            y: 1480000,
            cx: 4160000,
            cy: 4680000,
            fillHex: "F8FAFC",
            paragraphs: (slide.bullets ?? []).map((b) => ({
              text: b,
              size: 1650,
              bullet: true,
              color: "1E293B",
            })),
          })
        );
        shapes.push(
          buildPptPictureXml({
            id: shapeId++,
            name: "SlideChart",
            descr: slide.image.alt || slide.title,
            rId: imageRelId,
            boxX: 5020000,
            boxY: 1440000,
            boxCx: 6530000,
            boxCy: 4740000,
            imgW: slide.image.width,
            imgH: slide.image.height,
          })
        );
      } else {
        shapes.push(
          buildPptPictureXml({
            id: shapeId++,
            name: "SlideChart",
            descr: slide.image.alt || slide.title,
            rId: imageRelId,
            boxX: 640000,
            boxY: 1400000,
            boxCx: 10900000,
            boxCy: 4820000,
            imgW: slide.image.width,
            imgH: slide.image.height,
          })
        );
      }
    } else if (slide.layout === "table" && slide.table) {
      shapes.push(buildPptTableXml(shapeId++, slide.table.headers, slide.table.rows, accentHex));
    } else if (slide.layout === "two_column") {
      shapes.push(
        buildTextShapeXml({
          id: shapeId++,
          name: "LeftColumn",
          x: 640000,
          y: 1520000,
          cx: 5250000,
          cy: 4600000,
          fillHex: "F8FAFC",
          paragraphs: [
            ...(slide.leftTitle ? [{ text: slide.leftTitle, size: 1900, bold: true, color: accentHex }] : []),
            ...(slide.leftBullets ?? []).map((b) => ({ text: b, size: 1650, bullet: true, color: "1E293B" })),
          ],
        })
      );
      shapes.push(
        buildTextShapeXml({
          id: shapeId++,
          name: "RightColumn",
          x: 6300000,
          y: 1520000,
          cx: 5250000,
          cy: 4600000,
          fillHex: "F8FAFC",
          paragraphs: [
            ...(slide.rightTitle
              ? [{ text: slide.rightTitle, size: 1900, bold: true, color: accentHex }]
              : []),
            ...(slide.rightBullets ?? []).map((b) => ({
              text: b,
              size: 1650,
              bullet: true,
              color: "1E293B",
            })),
          ],
        })
      );
    } else {
      const bullets = slide.bullets?.length ? slide.bullets : ["（暂无正文要点）"];
      shapes.push(
        buildTextShapeXml({
          id: shapeId++,
          name: "BodyBullets",
          x: 640000,
          y: 1500000,
          cx: 10900000,
          cy: 4700000,
          paragraphs: bullets.map((b) => ({ text: b, size: 1850, bullet: true, color: "1E293B" })),
        })
      );
    }
  }

  // Footer page indicator
  shapes.push(
    buildTextShapeXml({
      id: shapeId++,
      name: "Footer",
      x: 10400000,
      y: 6350000,
      cx: 1200000,
      cy: 340000,
      paragraphs: [{ text: `${index + 1} / ${total}`, size: 1100, color: "94A3B8", align: "ctr" }],
    })
  );

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    ${shapes.join("\n")}
  </p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

export async function generatePptxBuffer(input: PptxGenerationInput): Promise<Buffer> {
  const accentHex = input.theme === "ocean" ? "0284C7" : input.theme === "emerald" ? "059669" : "2563EB";
  const allSlides: PptxSlideSpec[] = [];
  const hasExplicitCover = input.slides[0]?.layout === "title";
  if (!hasExplicitCover) {
    allSlides.push({
      layout: "title",
      title: input.title || "演示文稿",
      subtitle: [input.subtitle, input.author, input.date || new Date().toISOString().slice(0, 10)]
        .filter(Boolean)
        .join("  ·  "),
    });
  }
  for (const slide of input.slides) {
    if (slide.layout !== "table" || !slide.table || slide.table.rows.length <= 10) {
      allSlides.push(slide);
      continue;
    }
    const { headers, rows } = slide.table;
    for (let start = 0; start < rows.length; start += 10) {
      allSlides.push({ ...slide, table: { headers, rows: rows.slice(start, start + 10) } });
    }
  }

  for (let i = 0; i < allSlides.length; i += 1) {
    const sl = allSlides[i]!;
    if (!sl.image && sl.chart) {
      const hasBullets = Boolean(sl.bullets && sl.bullets.length > 0);
      const rendered = await rasterizeVeloomChartToPng(sl.chart, {
        width: hasBullets ? 580 : 760,
        scale: 2,
      });
      allSlides[i] = {
        ...sl,
        image: {
          format: "png",
          bytes: rendered.pngBytes,
          width: rendered.width,
          height: rendered.height,
          alt: rendered.alt,
        },
      };
    }
  }

  const zip = new JSZip();
  let hasPngMedia = false;
  let hasJpgMedia = false;
  const slideContentTypes: string[] = [];
  const notesContentTypes: string[] = [];
  const presRels: string[] = [
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
  ];
  const sldIdLst: string[] = [];

  allSlides.forEach((slide, idx) => {
    const n = idx + 1;
    const rId = `rId${n + 1}`;
    slideContentTypes.push(
      `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );
    presRels.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`
    );
    sldIdLst.push(`<p:sldId id="${255 + n}" r:id="${rId}"/>`);
    const slideRels: string[] = [
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];
    let imageRelId: string | undefined;
    if (slide.image) {
      imageRelId = "rIdImg1";
      const mediaExt = slide.image.format === "jpg" ? "jpg" : "png";
      if (mediaExt === "jpg") hasJpgMedia = true;
      else hasPngMedia = true;
      zip.file(`ppt/media/slideImage${n}.${mediaExt}`, slide.image.bytes);
      slideRels.push(
        `<Relationship Id="${imageRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/slideImage${n}.${mediaExt}"/>`
      );
    }
    zip.file(`ppt/slides/slide${n}.xml`, buildSlideXml(slide, idx, allSlides.length, accentHex, imageRelId));
    if (slide.notes?.trim()) {
      notesContentTypes.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`
      );
      slideRels.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>`
      );
      zip.file(
        `ppt/notesSlides/notesSlide${n}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>${xmlEsc(slide.notes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`
      );
      zip.file(
        `ppt/notesSlides/_rels/notesSlide${n}.xml.rels`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${n}.xml"/></Relationships>`
      );
    }
    zip.file(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join("")}</Relationships>`
    );
  });

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasPngMedia ? '<Default Extension="png" ContentType="image/png"/>' : ""}
  ${hasJpgMedia ? '<Default Extension="jpg" ContentType="image/jpeg"/>' : ""}
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  ${slideContentTypes.join("\n  ")}
  ${notesContentTypes.join("\n  ")}
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`
  );

  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
  );

  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`
  );

  zip.file(
    "ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`
  );

  zip.file(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`
  );

  zip.file(
    "ppt/slideLayouts/slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`
  );

  zip.file(
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`
  );

  zip.file(
    "ppt/theme/theme1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Veloom"><a:themeElements><a:clrScheme name="Veloom"><a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="334155"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2><a:accent1><a:srgbClr val="${accentHex}"/></a:accent1><a:accent2><a:srgbClr val="0EA5E9"/></a:accent2><a:accent3><a:srgbClr val="10B981"/></a:accent3><a:accent4><a:srgbClr val="F59E0B"/></a:accent4><a:accent5><a:srgbClr val="8B5CF6"/></a:accent5><a:accent6><a:srgbClr val="EF4444"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme><a:fontScheme name="Veloom"><a:majorFont><a:latin typeface="Helvetica Neue"/><a:ea typeface="PingFang SC"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Helvetica Neue"/><a:ea typeface="PingFang SC"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Veloom"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
  );

  const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return Buffer.from(buf);
}
