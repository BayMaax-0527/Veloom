import {
  EVERCALC_COMPAT_FENCE_LANG,
  VELOOM_CHART_FENCE_LANG,
  parseVeloomChartBlock,
} from "./charts/ChartSchema.js";
import type { DocxSectionSpec, PptxGenerationInput, PptxSlideSpec } from "./OfficeDeliverables.js";

function stripInlineMd(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => stripInlineMd(c.trim()));
}

function isChartFenceLang(lang: string): boolean {
  const clean = lang.trim().toLowerCase();
  return clean === VELOOM_CHART_FENCE_LANG || clean === EVERCALC_COMPAT_FENCE_LANG;
}

export function markdownToDocxSections(markdown: string): DocxSectionSpec[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const sections: DocxSectionSpec[] = [];
  let current: DocxSectionSpec = { paragraphs: [], bullets: [] };
  const flushCurrent = () => {
    if (
      current.heading ||
      (current.paragraphs && current.paragraphs.length > 0) ||
      (current.bullets && current.bullets.length > 0) ||
      current.callout ||
      current.table ||
      current.chart ||
      current.image
    ) {
      sections.push(current);
    }
    current = { paragraphs: [], bullets: [] };
  };

  function beginBlock(kind: "paragraphs" | "bullets" | "table" | "callout" | "chart") {
    if (
      (kind !== "paragraphs" && current.paragraphs?.length) ||
      (kind !== "bullets" && current.bullets?.length) ||
      current.table ||
      current.callout ||
      current.chart ||
      current.image
    )
      flushCurrent();
  }

  let inFence = false;
  let fenceLang = "";
  let fenceLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^```([A-Za-z0-9_-]*)/.exec(line.trim());
    if (fenceMatch) {
      if (inFence) {
        if (fenceLines.length > 0) {
          const rawFence = fenceLines.join("\n");
          const parsedChart = isChartFenceLang(fenceLang) ? parseVeloomChartBlock(rawFence) : null;
          if (parsedChart) {
            beginBlock("chart");
            current.chart = parsedChart;
            flushCurrent();
          } else {
            beginBlock("callout");
            current.callout = rawFence;
          }
        }
        fenceLines = [];
        fenceLang = "";
        inFence = false;
      } else {
        inFence = true;
        fenceLang = fenceMatch[1] ?? "";
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushCurrent();
      current = {
        heading: stripInlineMd(headingMatch[2]!),
        level: Math.min(3, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3,
        paragraphs: [],
        bullets: [],
      };
      continue;
    }

    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!.trim())
    ) {
      const headers = splitMarkdownTableRow(trimmed);
      const rows: string[][] = [];
      i += 1;
      while (i + 1 < lines.length && lines[i + 1]!.trim().includes("|")) {
        i += 1;
        const cells = splitMarkdownTableRow(lines[i]!);
        if (cells.some(Boolean)) rows.push(cells);
      }
      beginBlock("table");
      current.table = { headers, rows };
      continue;
    }

    if (/^>\s*/.test(trimmed)) {
      const quoteText = stripInlineMd(trimmed.replace(/^>\s*/, ""));
      if (quoteText) {
        beginBlock("callout");
        current.callout = quoteText;
      }
      continue;
    }

    if (/^(?:[-*+]\s+|\d+\.\s+)/.test(trimmed)) {
      const bullet = trimmed.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "").trim();
      if (bullet) {
        beginBlock("bullets");
        current.bullets = current.bullets ?? [];
        current.bullets.push(bullet);
      }
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    beginBlock("paragraphs");
    current.paragraphs = current.paragraphs ?? [];
    current.paragraphs.push(trimmed);
  }
  if (inFence && fenceLines.length) {
    const rawFence = fenceLines.join("\n");
    const parsedChart = isChartFenceLang(fenceLang) ? parseVeloomChartBlock(rawFence) : null;
    if (parsedChart) {
      beginBlock("chart");
      current.chart = parsedChart;
    } else {
      beginBlock("callout");
      current.callout = rawFence;
    }
  }
  flushCurrent();
  return sections;
}

export function markdownToPptxSlides(markdown: string, fallbackTitle: string): PptxGenerationInput {
  const sections = markdownToDocxSections(markdown);
  const first = sections[0];
  const deckTitle = (first?.level === 1 && first.heading) || fallbackTitle || "演示文稿";
  let title = deckTitle;
  const slides: PptxSlideSpec[] = [];
  let points: string[] = [];
  function flushPoints() {
    for (let start = 0; start < points.length; start += 12) {
      const page = points.slice(start, start + 12);
      const mid = Math.ceil(page.length / 2);
      slides.push(
        page.length <= 6
          ? { layout: "bullets", title, bullets: page }
          : { layout: "two_column", title, leftBullets: page.slice(0, mid), rightBullets: page.slice(mid) }
      );
    }
    points = [];
  }
  for (const sec of sections) {
    if (sec.heading) {
      flushPoints();
      title = sec.heading;
    }
    if (sec.chart) {
      const accompanyingBullets = points.length > 0 && points.length <= 5 ? [...points] : undefined;
      if (accompanyingBullets) {
        points = [];
      } else {
        flushPoints();
      }
      const chartTitle =
        "title" in sec.chart && typeof sec.chart.title === "string" && sec.chart.title.trim()
          ? sec.chart.title.trim()
          : title;
      const chartSubtitle =
        "subtitle" in sec.chart && typeof sec.chart.subtitle === "string" ? sec.chart.subtitle : undefined;
      slides.push({
        layout: "chart",
        title: title !== deckTitle ? title : chartTitle,
        subtitle: chartSubtitle,
        ...(accompanyingBullets ? { bullets: accompanyingBullets } : {}),
        chart: sec.chart,
      });
    } else if (sec.table) {
      flushPoints();
      slides.push({ layout: "table", title, table: sec.table });
    } else {
      points.push(...(sec.paragraphs ?? []).map(stripInlineMd), ...(sec.bullets ?? []).map(stripInlineMd));
      if (sec.callout) points.push(sec.callout);
      if (sec.heading && sec !== first && !points.length) slides.push({ layout: "bullets", title });
    }
  }
  flushPoints();
  if (!sections.length)
    slides.push({ layout: "summary", title, bullets: ["暂无正文内容，请补充章节标题与要点。"] });
  return { title: deckTitle, date: new Date().toISOString().slice(0, 10), slides };
}
