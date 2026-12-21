import { rasterizeVeloomChartToPng, type RasterizedVeloomChartPng } from "@veloom/shared/ChartRasterizer.js";
import {
  EVERCALC_COMPAT_FENCE_LANG,
  VELOOM_CHART_FENCE_LANG,
  parseVeloomChartBlock,
  type VeloomChartBlock,
} from "@veloom/shared/charts/ChartSchema.js";
import { hasCredential } from "@veloom/shared/LibraryAccess.js";
import type { LoomBriefExportInclude, LoomBriefExportMode } from "@veloom/shared/LoomBriefExportTypes.js";
import {
  generateDocxBuffer,
  markdownToDocxSections,
  type DocxSectionSpec,
} from "@veloom/shared/OfficeDeliverables.js";
import { redactSensitiveText } from "./BackupConfig.js";

export interface ExportableBodyBlock {
  id: string;
  turnId: string;
  createdAt: number;
  roleLabel: string;
  title: string;
  markdown: string;
}

export interface ExportableTable {
  id: string;
  title: string;
  headers: string[];
  rows: string[][];
}

export interface ExportableArtifact {
  id: string;
  title: string;
  kind: string;
  content: string;
}

export interface ExportableChart {
  id: string;
  title: string;
  block: VeloomChartBlock;
}

export interface ExportableEvent {
  id: string;
  title: string;
  startAt: string;
  endAt: string;
  location?: string;
  attendees?: string[];
}

export interface ExportableSource {
  id: string;
  title: string;
  locator: string;
  when?: string;
}

export interface ExportableReplyDraft {
  id: string;
  title: string;
  recipient?: string;
  subject?: string;
  bodyText: string;
}

export interface ResolvedBriefBundle {
  mode: LoomBriefExportMode;
  isCompiledDaily: boolean;
  title: string;
  dateLabel?: string;
  domain: "work" | "personal" | "mixed";
  versionDigest: string;
  sensitiveNotices: string[];
  redactedCredentialsCount: number;
  turnCount: number;
  bodies: ExportableBodyBlock[];
  tables: ExportableTable[];
  artifacts: ExportableArtifact[];
  charts: ExportableChart[];
  events: ExportableEvent[];
  sources: ExportableSource[];
  replyDrafts: ExportableReplyDraft[];
}

export interface RasterizedExportChart {
  chart: ExportableChart;
  png: RasterizedVeloomChartPng;
  dataHeaders: string[];
  dataRows: string[][];
}

const INTERNAL_PATH_RE =
  /(?:file:\/\/\/[^\s)'"`<>]+|(?:\/(?:Users|home|private|var|tmp|opt|etc|Volumes)\/[^\s)'"`<>]+)|(?:[A-Za-z]:\\(?:Users|Windows|ProgramData|Temp)[^\s)'"`<>]+))/g;

export function sanitizeExportText(raw: string): { text: string; redactedCount: number } {
  if (!raw) return { text: "", redactedCount: 0 };
  let redactedCount = 0;
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inPrivateKey = false;
  for (const line of lines) {
    if (/-----BEGIN (?:[A-Z\d ]+ )?PRIVATE KEY-----/i.test(line)) {
      inPrivateKey = true;
      redactedCount += 1;
      out.push("[已过滤私钥内容]");
      continue;
    }
    if (inPrivateKey) {
      if (/-----END (?:[A-Z\d ]+ )?PRIVATE KEY-----/i.test(line)) {
        inPrivateKey = false;
      }
      continue;
    }
    let clean = redactSensitiveText(line);
    if (clean !== line) redactedCount += 1;
    if (hasCredential(clean)) {
      redactedCount += 1;
      clean = "[已过滤敏感凭据行]";
    }
    clean = clean.replace(INTERNAL_PATH_RE, "[已隐藏本机路径]");
    out.push(clean);
  }
  return { text: out.join("\n"), redactedCount };
}

export function extractChartsFromMarkdown(
  markdown: string,
  idPrefix: string
): { cleanedMarkdown: string; charts: ExportableChart[] } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  const charts: ExportableChart[] = [];
  let inFence = false;
  let fenceLang = "";
  let fenceLines: string[] = [];

  for (const line of lines) {
    const match = /^```([A-Za-z0-9_-]*)/.exec(line.trim());
    if (match) {
      if (inFence) {
        const cleanLang = fenceLang.trim().toLowerCase();
        const isChart = cleanLang === VELOOM_CHART_FENCE_LANG || cleanLang === EVERCALC_COMPAT_FENCE_LANG;
        const rawBlock = fenceLines.join("\n");
        const parsed = isChart ? parseVeloomChartBlock(rawBlock) : null;
        if (parsed) {
          charts.push({
            id: `${idPrefix}:chart:${charts.length + 1}`,
            title: parsed.title || `图表 ${charts.length + 1}`,
            block: parsed,
          });
        } else {
          kept.push("```" + fenceLang, ...fenceLines, "```");
        }
        inFence = false;
        fenceLang = "";
        fenceLines = [];
      } else {
        inFence = true;
        fenceLang = match[1] ?? "";
        fenceLines = [];
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
    } else {
      kept.push(line);
    }
  }
  if (inFence) {
    kept.push("```" + fenceLang, ...fenceLines);
  }
  return { cleanedMarkdown: kept.join("\n").trim(), charts };
}

export function filterExportBundle(
  bundle: ResolvedBriefBundle,
  include: LoomBriefExportInclude,
  selectedItemIds?: readonly string[]
): ResolvedBriefBundle {
  const selectedSet = selectedItemIds?.length ? new Set(selectedItemIds) : null;
  const pick = <T extends { id: string }>(enabled: boolean, list: T[]) => {
    if (!enabled) return [];
    if (!selectedSet) return list;
    return list.filter((item) => selectedSet.has(item.id));
  };
  return {
    ...bundle,
    bodies: pick(include.body, bundle.bodies),
    tables: pick(include.tables, bundle.tables),
    artifacts: pick(include.artifacts, bundle.artifacts),
    charts: pick(include.charts, bundle.charts),
    events: pick(include.events, bundle.events),
    sources: pick(include.sources, bundle.sources),
    replyDrafts: pick(include.replyDrafts, bundle.replyDrafts),
  };
}

export async function rasterizeExportCharts(
  charts: readonly ExportableChart[]
): Promise<RasterizedExportChart[]> {
  const out: RasterizedExportChart[] = [];
  for (const chart of charts) {
    const png = await rasterizeVeloomChartToPng(chart.block, { scale: 2, scheme: "light", width: 640 });
    const fields = chart.block.data.fields;
    const labelByField = new Map<string, string>();
    for (const yf of chart.block.definition.yFields ?? []) {
      if (yf.field && yf.label?.trim()) labelByField.set(yf.field, yf.label.trim());
    }
    const dataHeaders = fields.map((f) => {
      const displayName = f.name === f.id ? (labelByField.get(f.id) ?? f.name) : f.name;
      return f.unitLabel && !displayName.includes(f.unitLabel)
        ? `${displayName} (${f.unitLabel})`
        : displayName;
    });
    const dataRows = chart.block.data.rows.map((row) =>
      fields.map((f) => {
        const val = row[f.id];
        return val === null || val === undefined ? "" : String(val);
      })
    );
    out.push({ chart, png, dataHeaders, dataRows });
  }
  return out;
}

function escapeMdCell(cell: string): string {
  return cell.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function renderMdTable(headers: string[], rows: string[][]): string {
  if (!headers.length) return "";
  const head = `| ${headers.map(escapeMdCell).join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${headers.map((_, i) => escapeMdCell(row[i] ?? "")).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

export function renderBriefMarkdown(
  filtered: ResolvedBriefBundle,
  chartAssets: Array<{ item: RasterizedExportChart; relativeImagePath: string }>
): string {
  const lines: string[] = [];
  const exportedAt = new Date().toLocaleString("zh-CN");
  lines.push(`# ${filtered.title}`, "");
  if (filtered.isCompiledDaily) {
    lines.push(
      `> 【汇编日报】本文件由 ${filtered.dateLabel ?? "当日"} 已选可见记录按时间顺序离线汇编，未调用模型重新生成。`,
      ""
    );
  } else {
    lines.push(`> 离线导出自 Veloom · 导出时间：${exportedAt} · 零模型调用`, "");
  }

  if (filtered.bodies.length > 0) {
    lines.push("## 正文内容", "");
    for (const body of filtered.bodies) {
      if (filtered.bodies.length > 1) {
        const ts = new Date(body.createdAt).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        });
        lines.push(`### ${body.roleLabel}（${ts}）`, "");
      }
      lines.push(body.markdown, "");
    }
  }

  if (filtered.tables.length > 0) {
    lines.push("## 数据表格", "");
    for (const table of filtered.tables) {
      lines.push(`### ${table.title}`, "", renderMdTable(table.headers, table.rows), "");
    }
  }

  if (chartAssets.length > 0) {
    lines.push("## 图表与数据", "");
    for (const { item, relativeImagePath } of chartAssets) {
      lines.push(`### ${item.chart.title}`, "");
      lines.push(`![${item.png.alt.replace(/[[\]]/g, "")}](${relativeImagePath})`, "");
      if (item.dataHeaders.length > 0 && item.dataRows.length > 0) {
        lines.push(renderMdTable(item.dataHeaders, item.dataRows), "");
      }
    }
  }

  if (filtered.artifacts.length > 0) {
    lines.push("## 文稿成果", "");
    for (const art of filtered.artifacts) {
      lines.push(`### ${art.title}`, "", art.content, "");
    }
  }

  if (filtered.events.length > 0) {
    lines.push("## 日程安排", "");
    for (const ev of filtered.events) {
      const detail = [
        `${ev.startAt} – ${ev.endAt}`,
        ev.location ? `地点：${ev.location}` : "",
        ev.attendees?.length ? `参与人：${ev.attendees.join("、")}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- **${ev.title}**：${detail}`);
    }
    lines.push("");
  }

  if (filtered.replyDrafts.length > 0) {
    lines.push("## 回信草稿（未发送）", "");
    for (const draft of filtered.replyDrafts) {
      lines.push(`### 【未发送】${draft.title}`, "");
      lines.push("> 状态：未发送草稿（仅供审阅，尚未对外发出）", "");
      if (draft.recipient) lines.push(`- **收件人**：${draft.recipient}`);
      if (draft.subject) lines.push(`- **主题**：${draft.subject}`);
      if (draft.recipient || draft.subject) lines.push("");
      lines.push(draft.bodyText, "");
    }
  }

  if (filtered.sources.length > 0) {
    lines.push("## 依据来源", "");
    for (const src of filtered.sources) {
      const meta = [src.locator, src.when].filter(Boolean).join(" · ");
      lines.push(`- ${src.title}${meta ? `（${meta}）` : ""}`);
    }
    lines.push("");
  }

  return (
    lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

export async function renderBriefDocxBuffer(
  filtered: ResolvedBriefBundle,
  charts: readonly RasterizedExportChart[]
): Promise<Buffer> {
  const sections: DocxSectionSpec[] = [];
  if (filtered.isCompiledDaily) {
    sections.push({
      callout: `【汇编日报】本文件由 ${filtered.dateLabel ?? "当日"} 已选可见记录按时间顺序离线汇编，未调用模型重新生成。`,
    });
  }

  if (filtered.bodies.length > 0) {
    sections.push({ heading: "正文内容", level: 1 });
    for (const body of filtered.bodies) {
      if (filtered.bodies.length > 1) {
        const ts = new Date(body.createdAt).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        });
        sections.push({ heading: `${body.roleLabel}（${ts}）`, level: 2 });
      }
      sections.push(...markdownToDocxSections(body.markdown));
    }
  }

  if (filtered.tables.length > 0) {
    sections.push({ heading: "数据表格", level: 1 });
    for (const table of filtered.tables) {
      sections.push({
        heading: table.title,
        level: 2,
        table: { headers: table.headers, rows: table.rows },
      });
    }
  }

  if (charts.length > 0) {
    sections.push({ heading: "图表与数据", level: 1 });
    for (const item of charts) {
      sections.push({
        heading: item.chart.title,
        level: 2,
        image: {
          format: "png",
          bytes: item.png.pngBytes,
          width: item.png.width,
          height: item.png.height,
          alt: item.png.alt,
        },
      });
      if (item.dataHeaders.length > 0 && item.dataRows.length > 0) {
        sections.push({
          table: { headers: item.dataHeaders, rows: item.dataRows },
        });
      }
    }
  }

  if (filtered.artifacts.length > 0) {
    sections.push({ heading: "文稿成果", level: 1 });
    for (const art of filtered.artifacts) {
      sections.push({ heading: art.title, level: 2 });
      sections.push(...markdownToDocxSections(art.content));
    }
  }

  if (filtered.events.length > 0) {
    sections.push({
      heading: "日程安排",
      level: 1,
      bullets: filtered.events.map((ev) =>
        [
          `${ev.title}（${ev.startAt} – ${ev.endAt}）`,
          ev.location ? `地点：${ev.location}` : "",
          ev.attendees?.length ? `参与人：${ev.attendees.join("、")}` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      ),
    });
  }

  if (filtered.replyDrafts.length > 0) {
    sections.push({ heading: "回信草稿（未发送）", level: 1 });
    for (const draft of filtered.replyDrafts) {
      sections.push({
        heading: `【未发送】${draft.title}`,
        level: 2,
        callout: "状态：未发送草稿（仅供审阅，尚未对外发出）",
        paragraphs: [
          ...(draft.recipient ? [`收件人：${draft.recipient}`] : []),
          ...(draft.subject ? [`主题：${draft.subject}`] : []),
          ...draft.bodyText.split(/\n+/).filter(Boolean),
        ],
      });
    }
  }

  if (filtered.sources.length > 0) {
    sections.push({
      heading: "依据来源",
      level: 1,
      bullets: filtered.sources.map((src) => {
        const meta = [src.locator, src.when].filter(Boolean).join(" · ");
        return `${src.title}${meta ? `（${meta}）` : ""}`;
      }),
    });
  }

  if (!sections.length) {
    sections.push({ paragraphs: ["（当前所选范围内无可导出的正文或成果）"] });
  }

  return generateDocxBuffer({
    title: filtered.title,
    subtitle: filtered.isCompiledDaily
      ? "Veloom 离线汇编日报 · 零模型调用"
      : "Veloom 离线成果导出 · 零模型调用",
    sections,
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdownHtml(raw: string): string {
  const segments = raw.split(/(`[^`\n]+`)/g);
  return segments
    .map((seg) => {
      if (seg.length >= 2 && seg.startsWith("`") && seg.endsWith("`")) {
        return `<code>${escapeHtml(seg.slice(1, -1))}</code>`;
      }
      let safe = escapeHtml(seg);
      safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      safe = safe.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
      return safe;
    })
    .join("");
}

function parsePipeRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isPipeSeparatorLine(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function markdownTextToHtmlParagraphs(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(4, heading[1]!.length + 1);
      out.push(`<h${level}>${renderInlineMarkdownHtml(heading[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isPipeSeparatorLine(lines[i + 1] ?? "")) {
      const headers = parsePipeRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(parsePipeRow(rowLine));
        i += 1;
      }
      out.push(renderHtmlTable(headers, rows));
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push(renderInlineMarkdownHtml((lines[i] ?? "").trim().replace(/^>\s?/, "")));
        i += 1;
      }
      out.push(`<blockquote>${quoteLines.join("<br>")}</blockquote>`);
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push(`<li>${renderInlineMarkdownHtml((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push(`<li>${renderInlineMarkdownHtml((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        /^(#{1,4})\s+/.test(cur) ||
        cur.startsWith(">") ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isPipeSeparatorLine(lines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push(renderInlineMarkdownHtml(cur));
      i += 1;
    }
    if (paraLines.length > 0) {
      out.push(`<p>${paraLines.join("<br>")}</p>`);
    }
  }

  return out.join("\n");
}

function renderHtmlTable(headers: string[], rows: string[][]): string {
  const ths = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const trs = rows
    .map((row) => `<tr>${headers.map((_, i) => `<td>${escapeHtml(row[i] ?? "")}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
}

export function renderBriefPdfHtml(
  filtered: ResolvedBriefBundle,
  charts: readonly RasterizedExportChart[]
): string {
  const parts: string[] = [];
  parts.push(`<h1>${escapeHtml(filtered.title)}</h1>`);
  parts.push(
    `<div class="meta">${escapeHtml(
      filtered.isCompiledDaily
        ? `【汇编日报】${filtered.dateLabel ?? "当日"} 已选可见记录按时间顺序汇编 · 零模型调用`
        : `Veloom 离线导出 · ${new Date().toLocaleString("zh-CN")} · 零模型调用`
    )}</div>`
  );

  if (filtered.bodies.length > 0) {
    parts.push("<h2>正文内容</h2>");
    for (const body of filtered.bodies) {
      if (filtered.bodies.length > 1) {
        const ts = new Date(body.createdAt).toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        });
        parts.push(`<h3>${escapeHtml(body.roleLabel)}（${escapeHtml(ts)}）</h3>`);
      }
      parts.push(markdownTextToHtmlParagraphs(body.markdown));
    }
  }

  if (filtered.tables.length > 0) {
    parts.push("<h2>数据表格</h2>");
    for (const table of filtered.tables) {
      parts.push(`<h3>${escapeHtml(table.title)}</h3>`, renderHtmlTable(table.headers, table.rows));
    }
  }

  if (charts.length > 0) {
    parts.push("<h2>图表与数据</h2>");
    for (const item of charts) {
      const b64 = Buffer.from(item.png.pngBytes).toString("base64");
      parts.push(
        `<figure class="chart-card"><h3>${escapeHtml(item.chart.title)}</h3><img src="data:image/png;base64,${b64}" alt="${escapeHtml(item.png.alt)}" width="${item.png.width}" /></figure>`
      );
      if (item.dataHeaders.length > 0 && item.dataRows.length > 0) {
        parts.push(renderHtmlTable(item.dataHeaders, item.dataRows));
      }
    }
  }

  if (filtered.artifacts.length > 0) {
    parts.push("<h2>文稿成果</h2>");
    for (const art of filtered.artifacts) {
      parts.push(`<h3>${escapeHtml(art.title)}</h3>`, markdownTextToHtmlParagraphs(art.content));
    }
  }

  if (filtered.events.length > 0) {
    parts.push("<h2>日程安排</h2><ul>");
    for (const ev of filtered.events) {
      const detail = [
        `${ev.startAt} – ${ev.endAt}`,
        ev.location ? `地点：${ev.location}` : "",
        ev.attendees?.length ? `参与人：${ev.attendees.join("、")}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      parts.push(`<li><strong>${escapeHtml(ev.title)}</strong>：${escapeHtml(detail)}</li>`);
    }
    parts.push("</ul>");
  }

  if (filtered.replyDrafts.length > 0) {
    parts.push("<h2>回信草稿（未发送）</h2>");
    for (const draft of filtered.replyDrafts) {
      parts.push(
        `<section class="draft-box"><h3><span class="badge">未发送</span> ${escapeHtml(draft.title)}</h3>` +
          (draft.recipient ? `<div class="draft-meta">收件人：${escapeHtml(draft.recipient)}</div>` : "") +
          (draft.subject ? `<div class="draft-meta">主题：${escapeHtml(draft.subject)}</div>` : "") +
          markdownTextToHtmlParagraphs(draft.bodyText) +
          "</section>"
      );
    }
  }

  if (filtered.sources.length > 0) {
    parts.push("<h2>依据来源</h2><ul>");
    for (const src of filtered.sources) {
      const meta = [src.locator, src.when].filter(Boolean).join(" · ");
      parts.push(`<li>${escapeHtml(src.title)}${meta ? `（${escapeHtml(meta)}）` : ""}</li>`);
    }
    parts.push("</ul>");
  }

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(filtered.title)}</title><style>
    @page { size: A4; margin: 16mm; }
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif; color: #18181b; font-size: 13px; line-height: 1.6; }
    h1 { font-size: 20px; margin: 0 0 8px; break-after: avoid; }
    h2 { font-size: 15px; margin: 20px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #d4d4d8; break-after: avoid; }
    h3 { font-size: 13.5px; margin: 12px 0 6px; break-after: avoid; }
    p { margin: 6px 0 10px; }
    ul, ol { margin: 6px 0 10px; padding-left: 20px; }
    li { margin: 3px 0; }
    code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 12px; background: #f4f4f5; color: #1e40af; padding: 1px 4px; border-radius: 3px; }
    pre { margin: 8px 0 12px; padding: 10px 12px; background: #f4f4f5; border: 1px solid #e4e4e7; border-radius: 6px; overflow-x: auto; break-inside: avoid; }
    pre code { background: transparent; color: #18181b; padding: 0; }
    .meta { font-size: 12px; color: #52525b; padding: 8px 10px; background: #f4f4f5; border-radius: 6px; margin-bottom: 14px; }
    blockquote { margin: 8px 0; padding: 6px 12px; border-left: 3px solid #2563eb; background: #f8fafc; color: #334155; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0 14px; font-size: 12px; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { border: 1px solid #d4d4d8; padding: 6px 8px; text-align: left; vertical-align: top; word-break: break-word; }
    th { background: #f4f4f5; font-weight: 600; }
    figure.chart-card { margin: 12px 0; break-inside: avoid; }
    figure.chart-card img { max-width: 100%; height: auto; display: block; border: 1px solid #e4e4e7; border-radius: 6px; }
    .draft-box { border: 1px dashed #d97706; background: #fffbeb; border-radius: 6px; padding: 10px 12px; margin: 10px 0; break-inside: avoid; }
    .badge { display: inline-block; padding: 1px 6px; font-size: 11px; border-radius: 4px; background: #fef3c7; color: #92400e; border: 1px solid #f59e0b; margin-right: 4px; }
    .draft-meta { font-size: 12px; color: #52525b; margin-bottom: 4px; }
  </style></head><body>${parts.join("\n")}</body></html>`;
}
