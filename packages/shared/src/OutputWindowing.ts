import { safeSliceUtf16 } from "./OfficeXmlHelpers.js";

/**
 * Strips OSC, CSI, and single-char ANSI escape sequences from process output
 * so logs and LLM context stay clean and token-efficient.
 */
export function stripAnsiAndControls(raw: string): string {
  return (
    raw
      // OSC sequences (e.g. OSC-8 hyperlinks)
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      // CSI ANSI color/cursor sequences
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
      // Other single-char ESC sequences
      .replace(/\x1b[@-Z\\-_]/g, "")
  );
}

/**
 * Bounded head + rolling tail byte accumulator for subprocess stdout/stderr.
 * Never drops the trailing failure/summary lines of long builds or test runs.
 */
export class HeadTailBuffer {
  private readonly headCapBytes: number;
  private readonly tailCapBytes: number;
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  totalBytes = 0;
  overflowed = false;

  constructor(options?: { headCapBytes?: number; tailCapBytes?: number }) {
    this.headCapBytes = Math.max(0, Math.floor(options?.headCapBytes ?? 64 * 1024));
    this.tailCapBytes = Math.max(1024, Math.floor(options?.tailCapBytes ?? 448 * 1024));
  }

  get omittedBytes(): number {
    return Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
  }

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buf.length === 0) return;
    this.totalBytes += buf.length;

    let remaining = buf;
    if (this.headBytes < this.headCapBytes) {
      const need = this.headCapBytes - this.headBytes;
      if (remaining.length <= need) {
        this.headChunks.push(Buffer.from(remaining));
        this.headBytes += remaining.length;
        return;
      }
      this.headChunks.push(Buffer.from(remaining.subarray(0, need)));
      this.headBytes += need;
      remaining = remaining.subarray(need);
    }

    this.tailChunks.push(Buffer.from(remaining));
    this.tailBytes += remaining.length;
    if (this.tailBytes > this.tailCapBytes) {
      this.overflowed = true;
      let excess = this.tailBytes - this.tailCapBytes;
      while (excess > 0 && this.tailChunks.length > 0) {
        const first = this.tailChunks[0]!;
        if (first.length <= excess) {
          this.tailChunks.shift();
          this.tailBytes -= first.length;
          excess -= first.length;
        } else {
          this.tailChunks[0] = Buffer.from(first.subarray(excess));
          this.tailBytes -= excess;
          excess = 0;
        }
      }
    }
  }

  toString(): string {
    const head = this.headChunks.length ? Buffer.concat(this.headChunks).toString("utf8") : "";
    if (this.tailChunks.length === 0) return head;
    const rawTail = Buffer.concat(this.tailChunks);
    // Avoid starting tail in the middle of a multi-byte UTF-8 sequence after trimming.
    let start = 0;
    if (this.overflowed) {
      while (start < Math.min(4, rawTail.length) && (rawTail[start]! & 0xc0) === 0x80) {
        start += 1;
      }
    }
    const tail = rawTail.subarray(start).toString("utf8");
    const omitted = this.omittedBytes;
    if (omitted <= 0) return `${head}${tail}`;
    return `${head}\n...[omitted ${omitted} bytes from middle of stream]...\n${tail}`;
  }
}

export interface WindowCommandOutputResult {
  text: string;
  truncated: boolean;
  omittedChars: number;
}

/**
 * Strips ANSI control sequences and windows oversized command output with a
 * head + heavy-tail split (default 20% head / 80% tail) so compiler/test errors
 * printed at the end are preserved.
 */
export function windowCommandOutput(
  raw: string,
  options?: { maxChars?: number; headRatio?: number; spillPath?: string }
): WindowCommandOutputResult {
  const clean = stripAnsiAndControls(raw);
  const maxChars = Math.max(200, Math.floor(options?.maxChars ?? 20_000));
  if (clean.length <= maxChars) {
    return { text: clean, truncated: false, omittedChars: 0 };
  }
  const headRatio = Math.max(0.05, Math.min(0.6, options?.headRatio ?? 0.2));
  const spillSuffix = options?.spillPath ? `; full output spilled to ${options.spillPath}` : "";
  const markerBudget = 120 + spillSuffix.length;
  const usable = Math.max(120, maxChars - markerBudget);
  const headChars = Math.max(40, Math.floor(usable * headRatio));
  const tailChars = Math.max(60, usable - headChars);
  const head = safeSliceUtf16(clean, 0, headChars);
  const tail = safeSliceUtf16(clean, clean.length - tailChars, clean.length);
  const omittedChars = Math.max(0, clean.length - head.length - tail.length);
  const marker = `\n...[output truncated: omitted ${omittedChars} chars of ${clean.length}${spillSuffix}]...\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    omittedChars,
  };
}

export interface NumberedFileSliceOptions {
  startLine?: number;
  endLine?: number;
  lineNumbers?: boolean;
  offset?: number;
  maxChars?: number;
  maxLineChars?: number;
  maxLines?: number;
}

export interface NumberedFileSliceResult {
  text: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  nextStartLine: number | null;
  nextOffset: number | null;
}

function snapUtf16Start(text: string, rawOffset: number): number {
  let idx = Math.max(0, Math.min(text.length, Math.floor(rawOffset) || 0));
  if (idx > 0 && idx < text.length) {
    const code = text.charCodeAt(idx);
    const prev = text.charCodeAt(idx - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      idx -= 1;
    }
  }
  return idx;
}

/**
 * Slices file text for LLM tools.
 * - Line-numbered mode activates when `startLine`, `endLine`, or `lineNumbers: true` is supplied
 *   (1-based inclusive lines, default 400 lines / 32,000 chars, 2,000 chars/line cap).
 * - Legacy mode (no line options) preserves raw unnumbered output and exact pagination footer while
 *   still enforcing a safe default 32,000-char ceiling.
 */
export function formatNumberedFileSlice(
  content: string,
  options: NumberedFileSliceOptions = {}
): NumberedFileSliceResult {
  const hasLineMode =
    options.lineNumbers === true || options.startLine !== undefined || options.endLine !== undefined;

  if (!hasLineMode) {
    const maxChars = Math.max(1, Math.floor(Number(options.maxChars) || 32_000));
    const maxLineChars = Math.max(120, Math.floor(options.maxLineChars ?? 2_000));
    const startOffset = snapUtf16Start(content, Number(options.offset) || 0);
    const rawChunk = safeSliceUtf16(content, startOffset, startOffset + maxChars);
    const nextOffset = startOffset + rawChunk.length < content.length ? startOffset + rawChunk.length : null;
    const totalLines = content.length === 0 ? 0 : content.split("\n").length;
    const startLine = totalLines === 0 ? 1 : content.slice(0, startOffset).split("\n").length;
    const chunkLines = rawChunk.split("\n");
    const cappedChunk = chunkLines
      .map((line) => {
        const clean = line.replace(/\r$/, "");
        return clean.length > maxLineChars
          ? `${safeSliceUtf16(clean, 0, maxLineChars)}...[line truncated, ${clean.length} chars]`
          : line;
      })
      .join("\n");
    const endLine =
      totalLines === 0 ? 0 : Math.min(totalLines, startLine + Math.max(0, chunkLines.length - 1));
    const text =
      nextOffset !== null
        ? `${cappedChunk}\n…（已返回字符 ${startOffset}..${nextOffset} / 共 ${content.length}；如需继续读取，请传入 offset: ${nextOffset}）`
        : cappedChunk;
    return {
      text,
      totalLines,
      startLine,
      endLine,
      truncated: nextOffset !== null || cappedChunk !== rawChunk,
      nextStartLine: null,
      nextOffset,
    };
  }

  const lines = content.split("\n");
  const totalLines = content.length === 0 ? 0 : lines.length;
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? 400));
  const maxChars = Math.max(200, Math.floor(Number(options.maxChars) || 32_000));
  const maxLineChars = Math.max(120, Math.floor(options.maxLineChars ?? 2_000));

  if (totalLines === 0) {
    return {
      text: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      nextStartLine: null,
      nextOffset: null,
    };
  }

  const requestedStart = Number(options.startLine);
  if (Number.isFinite(requestedStart) && Math.floor(requestedStart) > totalLines) {
    const req = Math.floor(requestedStart);
    return {
      text: `[startLine ${req} exceeds totalLines ${totalLines}]`,
      totalLines,
      startLine: req,
      endLine: 0,
      truncated: false,
      nextStartLine: null,
      nextOffset: null,
    };
  }

  const startLine = Math.max(1, Math.min(totalLines, Math.floor(Number(options.startLine) || 1)));
  const reqEnd = Number(options.endLine);
  const hardEnd = Math.min(totalLines, startLine + maxLines - 1);
  const explicitCap = options.maxLines !== undefined ? maxLines : 1000;
  const endLimit =
    Number.isFinite(reqEnd) && reqEnd >= startLine
      ? Math.min(totalLines, Math.min(Math.floor(reqEnd), startLine + explicitCap - 1))
      : hardEnd;

  const out: string[] = [];
  let charCount = 0;
  let actualEnd = startLine - 1;
  let truncatedByBudget = false;
  for (let lineNo = startLine; lineNo <= endLimit; lineNo += 1) {
    const rawLine = (lines[lineNo - 1] ?? "").replace(/\r$/, "");
    const safeLine =
      rawLine.length > maxLineChars
        ? `${safeSliceUtf16(rawLine, 0, maxLineChars)}...[line truncated, ${rawLine.length} chars]`
        : rawLine;
    const formatted = `${lineNo} | ${safeLine}`;
    if (out.length > 0 && charCount + formatted.length + 1 > maxChars) {
      truncatedByBudget = true;
      break;
    }
    out.push(formatted);
    charCount += formatted.length + 1;
    actualEnd = lineNo;
  }

  const nextStartLine = actualEnd < totalLines ? actualEnd + 1 : null;
  const truncated = nextStartLine !== null || truncatedByBudget;
  const footer =
    nextStartLine !== null
      ? `\n...[lines ${startLine}..${actualEnd} of ${totalLines}; pass startLine: ${nextStartLine} to continue]`
      : "";

  return {
    text: `${out.join("\n")}${footer}`,
    totalLines,
    startLine,
    endLine: actualEnd,
    truncated,
    nextStartLine,
    nextOffset: null,
  };
}
