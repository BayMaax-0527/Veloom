import type { SearchLocation } from "./Types.js";

export type ParsedCitationAnchor =
  | { kind: "pdf"; filePath: string; page: number; quote?: string }
  | { kind: "spreadsheet"; filePath: string; sheet: string; cellRange?: string }
  | { kind: "word"; filePath: string; blockIndex: number }
  | { kind: "ppt"; filePath: string; slideNumber: number }
  | { kind: "audio"; filePath: string; seconds: number }
  | { kind: "line"; filePath: string; startLine: number; endLine?: number };

function parseTimestampSeconds(raw: string): number | null {
  const clean = raw.trim();
  if (/^\d+(?:\.\d+)?s?$/i.test(clean)) {
    const n = Number.parseFloat(clean);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = clean.split(":").map((p) => Number.parseFloat(p));
  if (parts.length === 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    return parts[0]! * 60 + parts[1]!;
  }
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
    return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  }
  return null;
}

/**
 * Parses rich local citation anchors across all Veloom document formats:
 * - PDF: `#p3`, `#page=3`, `#p3&quote=...`
 * - Spreadsheet: `#sheet=Sales&cell=C10` or `#Sales!C10:D20`
 * - Word: `#block=12` or `#para=12`
 * - PowerPoint: `#slide=4`
 * - Audio/Transcript: `#t=125` or `#t=02:05`
 * - Code/Markdown: `#L42` or `#L42-L58`
 */
export function parseCitationAnchor(rawHref: string): ParsedCitationAnchor | null {
  const trimmed = (rawHref ?? "").trim();
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx < 0) return null;
  const filePath = trimmed.slice(0, hashIdx);
  const rawHash = trimmed.slice(hashIdx + 1).trim();
  if (!rawHash) return null;

  function decode(value: string) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  const decodedHash = decode(rawHash);

  // PDF: #p3, #page=3, #p3&quote=...
  const pdfMatch = /^(?:p|page=)(\d+)(?:&quote=([\s\S]*))?$/i.exec(decodedHash);
  if (pdfMatch && (filePath.toLowerCase().endsWith(".pdf") || /^page=/i.test(decodedHash) || pdfMatch[2])) {
    const page = Number.parseInt(pdfMatch[1]!, 10);
    if (page >= 1) {
      const quote = pdfMatch[2]?.trim() || undefined;
      return { kind: "pdf", filePath, page, ...(quote ? { quote } : {}) };
    }
  }

  // Spreadsheet: #sheet=Sales&cell=C10
  // Separate the cell suffix before decoding. An ampersand is legal in a sheet name.
  const sheetParamMatch = /^sheet=(.+?)(?:&cell=(.*))?$/i.exec(rawHash);
  if (sheetParamMatch) {
    const sheet = decode(sheetParamMatch[1]!).trim();
    const cellRange = sheetParamMatch[2] === undefined ? undefined : decode(sheetParamMatch[2]).trim();
    if (cellRange !== undefined && !/^\$?[a-z]+\$?[1-9]\d*(?::\$?[a-z]+\$?[1-9]\d*)?$/i.test(cellRange))
      return null;
    if (sheet)
      return {
        kind: "spreadsheet",
        filePath,
        sheet,
        ...(cellRange ? { cellRange: cellRange.replaceAll("$", "") } : {}),
      };
  }

  // Spreadsheet: #Sales!C10:D20
  const bangMatch = /^([^!#]+)!(\$?[A-Z]+\$?[1-9]\d*(?::\$?[A-Z]+\$?[1-9]\d*)?)$/i.exec(decodedHash);
  if (bangMatch) {
    return {
      kind: "spreadsheet",
      filePath,
      sheet: bangMatch[1]!.trim(),
      cellRange: bangMatch[2]!.replaceAll("$", "").toUpperCase(),
    };
  }

  // Word: #block=12 or #para=12
  const wordMatch = /^(?:block|para)=(\d+)$/i.exec(decodedHash);
  if (wordMatch) {
    const blockIndex = Number.parseInt(wordMatch[1]!, 10);
    if (blockIndex >= 1) return { kind: "word", filePath, blockIndex };
  }

  // PowerPoint: #slide=4
  const slideMatch = /^slide=(\d+)$/i.exec(decodedHash);
  if (slideMatch) {
    const slideNumber = Number.parseInt(slideMatch[1]!, 10);
    if (slideNumber >= 1) return { kind: "ppt", filePath, slideNumber };
  }

  // Audio/Transcript: #t=125 or #t=02:05
  const audioMatch = /^t=([0-9:.s]+)$/i.exec(decodedHash);
  if (audioMatch) {
    const seconds = parseTimestampSeconds(audioMatch[1]!);
    if (seconds !== null) return { kind: "audio", filePath, seconds };
  }

  // Line anchor: #L42 or #L42-L58 or #42
  const lineMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(decodedHash);
  if (lineMatch) {
    const startLine = Number.parseInt(lineMatch[1]!, 10);
    const endLine = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined;
    if (startLine >= 1) {
      return {
        kind: "line",
        filePath,
        startLine,
        ...(endLine !== undefined && endLine >= startLine ? { endLine } : {}),
      };
    }
  }

  return null;
}

export function resolveCitationLocation(
  path: string,
  anchor: string
): { line?: number; location?: SearchLocation } | undefined {
  const parsed = parseCitationAnchor(`${path.replaceAll("#", "%23")}#${anchor.replace(/^#/, "")}`);
  if (parsed) {
    if (parsed.kind === "pdf") {
      return { location: { kind: "pdf", page: parsed.page, quote: parsed.quote } };
    }
    if (parsed.kind === "spreadsheet") {
      let row = 1;
      let column = 1;
      if (parsed.cellRange) {
        const cellMatch = /^([A-Z]+)(\d+)/i.exec(parsed.cellRange.split(":")[0] ?? "");
        if (cellMatch) {
          let colNum = 0;
          for (const ch of cellMatch[1]!.toUpperCase()) {
            colNum = colNum * 26 + (ch.charCodeAt(0) - 64);
          }
          const rowNum = Number.parseInt(cellMatch[2]!, 10);
          if (colNum >= 1) column = colNum;
          if (Number.isFinite(rowNum) && rowNum >= 1) row = rowNum;
        }
      }
      return { location: { kind: "spreadsheet", sheet: parsed.sheet, row, column } };
    }
    if (parsed.kind === "word") {
      return {
        location: {
          kind: "word",
          block: parsed.blockIndex,
          ...(/^#?para=/i.test(anchor) ? { paragraph: true } : {}),
        },
      };
    }
    if (parsed.kind === "ppt") {
      return { location: { kind: "ppt", slide: parsed.slideNumber } };
    }
    if (parsed.kind === "audio") {
      return { location: { kind: "audio", seconds: parsed.seconds } };
    }
    if (parsed.kind === "line") {
      return { line: parsed.startLine };
    }
  }
}
