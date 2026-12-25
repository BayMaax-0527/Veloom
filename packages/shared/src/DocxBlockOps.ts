import { decodeXmlEntities, encodeXmlText } from "./OfficeXmlHelpers.js";

interface XmlSpan {
  start: number;
  end: number;
  xml: string;
}

function normalizeText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

function findBalancedSpans(source: string, tagName: string): XmlSpan[] {
  const escaped = tagName.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const tagRe = new RegExp(`<(\\/?)${escaped}(?=[\\s/>])[^>]*>`, "g");
  const spans: XmlSpan[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    tagRe.lastIndex = cursor;
    const open = tagRe.exec(source);
    if (!open) break;
    if (open[1] === "/") {
      cursor = tagRe.lastIndex;
      continue;
    }
    if (open[0].endsWith("/>")) {
      spans.push({ start: open.index, end: tagRe.lastIndex, xml: open[0] });
      cursor = tagRe.lastIndex;
      continue;
    }
    let depth = 1;
    let endIdx = -1;
    while (depth > 0) {
      const next = tagRe.exec(source);
      if (!next) break;
      if (next[0].endsWith("/>")) continue;
      if (next[1] === "/") {
        depth -= 1;
        if (depth === 0) endIdx = tagRe.lastIndex;
      } else {
        depth += 1;
      }
    }
    if (endIdx < 0) break;
    spans.push({ start: open.index, end: endIdx, xml: source.slice(open.index, endIdx) });
    cursor = endIdx;
  }
  return spans;
}

function extractBodyParagraphSpansOutsideTables(docXml: string): XmlSpan[] {
  const tables = findBalancedSpans(docXml, "w:tbl");
  const allParas = findBalancedSpans(docXml, "w:p");
  return allParas.filter((p) => !tables.some((tbl) => p.start >= tbl.start && p.end <= tbl.end));
}

export function extractWordParagraphText(paraXml: string): string {
  const stripped = paraXml.replace(/<w:txbxContent\b[^>]*>[\s\S]*?<\/w:txbxContent>/g, "");
  const parts: string[] = [];
  const tokenRe = /<w:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(stripped)) !== null) {
    if (m[1] !== undefined) parts.push(decodeXmlEntities(m[1]));
    else if (m[0].startsWith("<w:br")) parts.push("\n");
    else if (m[0].startsWith("<w:tab")) parts.push("\t");
  }
  return parts.join("");
}

function buildRunsWithStyle(text: string, rPrXml: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line, idx) => {
      const br = idx > 0 ? "<w:br/>" : "";
      return `<w:r>${rPrXml}${br}<w:t xml:space="preserve">${encodeXmlText(line)}</w:t></w:r>`;
    })
    .join("");
}

function updateParagraphStyle(pPrXml: string, headingLevel?: 0 | 1 | 2 | 3): string {
  if (headingLevel === undefined) return pPrXml;
  const styleTag = headingLevel > 0 ? `<w:pStyle w:val="Heading${headingLevel}"/>` : "";
  if (!pPrXml) {
    return styleTag ? `<w:pPr>${styleTag}</w:pPr>` : "";
  }
  const hasStyle = /<w:pStyle\b[^>]*\/?>/.test(pPrXml);
  if (hasStyle) {
    return pPrXml.replace(/<w:pStyle\b[^>]*\/?>/, styleTag);
  }
  return styleTag ? pPrXml.replace(/<w:pPr\b[^>]*>/, (m) => `${m}${styleTag}`) : pPrXml;
}

function rewriteParagraphPreservingStyle(
  paraXml: string,
  newText: string,
  headingLevel?: 0 | 1 | 2 | 3
): string {
  const openMatch = /^<w:p\b[^>]*>/.exec(paraXml);
  const openTag = openMatch ? openMatch[0] : "<w:p>";
  const pPrMatch = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/.exec(paraXml);
  const nextPPr = updateParagraphStyle(pPrMatch ? pPrMatch[0] : "", headingLevel);
  const rPrMatch = /<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/.exec(paraXml);
  const rPrXml = rPrMatch ? rPrMatch[0] : "";
  const runs = buildRunsWithStyle(newText, rPrXml);
  return `${openTag}${nextPPr}${runs}</w:p>`;
}

export function buildDocxParagraphXml(text: string, headingLevel?: 1 | 2 | 3): string {
  const pPr = headingLevel ? `<w:pPr><w:pStyle w:val="Heading${headingLevel}"/></w:pPr>` : "";
  return `<w:p>${pPr}${buildRunsWithStyle(text, "")}</w:p>`;
}

function findMatchingParagraph(docXml: string, matchText: string, occurrence = 0): XmlSpan | null {
  const needle = normalizeText(matchText);
  if (!needle) return null;
  const targetOcc = Math.max(0, Math.floor(occurrence));
  const paras = extractBodyParagraphSpansOutsideTables(docXml);
  let seen = 0;
  for (const span of paras) {
    const plain = normalizeText(extractWordParagraphText(span.xml));
    if (plain === needle) {
      if (seen === targetOcc) return span;
      seen += 1;
    }
  }
  return null;
}

export function replaceDocxBlockText(
  docXml: string,
  matchText: string,
  newText: string,
  occurrence = 0,
  headingLevel?: 0 | 1 | 2 | 3
): { xml: string; changed: boolean } {
  const found = findMatchingParagraph(docXml, matchText, occurrence);
  if (!found) return { xml: docXml, changed: false };
  const nextPara = rewriteParagraphPreservingStyle(found.xml, newText, headingLevel);
  return {
    xml: `${docXml.slice(0, found.start)}${nextPara}${docXml.slice(found.end)}`,
    changed: true,
  };
}

export function appendDocxParagraphXml(docXml: string, paraXml: string): string {
  const bodyCloseIdx = docXml.lastIndexOf("</w:body>");
  if (bodyCloseIdx < 0) {
    throw new Error("word/document.xml 缺少 </w:body> 结束标签");
  }
  const beforeBodyClose = docXml.slice(0, bodyCloseIdx);
  const lastBlockClose = Math.max(
    beforeBodyClose.lastIndexOf("</w:p>"),
    beforeBodyClose.lastIndexOf("</w:tbl>"),
    beforeBodyClose.lastIndexOf("</w:sdt>")
  );
  const trailingSectIdx = beforeBodyClose.indexOf("<w:sectPr", Math.max(0, lastBlockClose));
  const insertAt = trailingSectIdx >= 0 ? trailingSectIdx : bodyCloseIdx;
  return `${docXml.slice(0, insertAt)}${paraXml}${docXml.slice(insertAt)}`;
}

export function insertDocxParagraphAfter(
  docXml: string,
  text: string,
  opts?: { afterMatchText?: string; occurrence?: number; headingLevel?: 1 | 2 | 3 }
): { xml: string; inserted: boolean; matchedAnchor: boolean } {
  const paraXml = buildDocxParagraphXml(text, opts?.headingLevel);
  if (opts?.afterMatchText?.trim()) {
    const anchor = findMatchingParagraph(docXml, opts.afterMatchText, opts.occurrence ?? 0);
    if (anchor) {
      return {
        xml: `${docXml.slice(0, anchor.end)}${paraXml}${docXml.slice(anchor.end)}`,
        inserted: true,
        matchedAnchor: true,
      };
    }
    return {
      xml: appendDocxParagraphXml(docXml, paraXml),
      inserted: true,
      matchedAnchor: false,
    };
  }
  return {
    xml: appendDocxParagraphXml(docXml, paraXml),
    inserted: true,
    matchedAnchor: true,
  };
}

export function deleteDocxParagraph(
  docXml: string,
  matchText: string,
  occurrence = 0
): { xml: string; deleted: boolean } {
  const found = findMatchingParagraph(docXml, matchText, occurrence);
  if (!found) return { xml: docXml, deleted: false };
  return {
    xml: `${docXml.slice(0, found.start)}${docXml.slice(found.end)}`,
    deleted: true,
  };
}

export function updateDocxTableCell(
  docXml: string,
  tableIndex: number,
  rowIndex: number,
  colIndex: number,
  text: string
): { xml: string; changed: boolean } {
  const tables = findBalancedSpans(docXml, "w:tbl");
  const tbl = tables[tableIndex];
  if (!tbl) return { xml: docXml, changed: false };
  const rows = findBalancedSpans(tbl.xml, "w:tr");
  const row = rows[rowIndex];
  if (!row) return { xml: docXml, changed: false };
  const cells = findBalancedSpans(row.xml, "w:tc");
  const cell = cells[colIndex];
  if (!cell) return { xml: docXml, changed: false };

  const openMatch = /^<w:tc\b[^>]*>/.exec(cell.xml);
  const openTag = openMatch ? openMatch[0] : "<w:tc>";
  const tcPrMatch = /<w:tcPr\b[^>]*>[\s\S]*?<\/w:tcPr>/.exec(cell.xml);
  const tcPrXml = tcPrMatch ? tcPrMatch[0] : "";
  const firstPara = findBalancedSpans(cell.xml, "w:p")[0];
  const nextPara = firstPara
    ? rewriteParagraphPreservingStyle(firstPara.xml, text)
    : buildDocxParagraphXml(text);
  const nextCellXml = `${openTag}${tcPrXml}${nextPara}</w:tc>`;

  const absCellStart = tbl.start + row.start + cell.start;
  const absCellEnd = tbl.start + row.start + cell.end;
  return {
    xml: `${docXml.slice(0, absCellStart)}${nextCellXml}${docXml.slice(absCellEnd)}`,
    changed: true,
  };
}
