export interface TextPatchHunk {
  before: string;
  after: string;
}

export interface ResolvedTextHunk {
  index: number;
  start: number;
  end: number;
  matchedBefore: string;
  after: string;
}

export interface TolerantTextPatchOptions {
  maxHunks?: number;
  maxHunkLength?: number;
  maxOutputBytes?: number;
  allowWhitespaceNormalizedFallback?: boolean;
  enforceMarkdownHeadingBoundary?: boolean;
  enforceNumericEdgeBoundary?: boolean;
}

const DEFAULT_MAX_HUNKS = 8;
const DEFAULT_MAX_HUNK_LENGTH = 4000;
const DEFAULT_MAX_OUTPUT_BYTES = 256_000;
const HEADING_RE = /^ {0,3}#{1,6}[\t ]+/m;

function assertValid(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

interface NormalizedProjection {
  normalized: string;
  starts: number[];
  ends: number[];
}

/**
 * Projects CRLF (`\r\n`) to LF (`\n`) and `\u00A0` to `' '` while keeping exact
 * `[start, end)` character offsets into the original `source` string.
 */
function buildLineEndingProjection(source: string, stripTrailingLineSpaces: boolean): NormalizedProjection {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  let i = 0;
  while (i < source.length) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      if (stripTrailingLineSpaces) {
        while (chars.length > 0 && (chars[chars.length - 1] === " " || chars[chars.length - 1] === "\t")) {
          chars.pop();
          starts.pop();
          ends.pop();
        }
      }
      chars.push("\n");
      starts.push(i);
      ends.push(i + 2);
      i += 2;
      continue;
    }
    if (source[i] === "\n" && stripTrailingLineSpaces) {
      while (chars.length > 0 && (chars[chars.length - 1] === " " || chars[chars.length - 1] === "\t")) {
        chars.pop();
        starts.pop();
        ends.pop();
      }
    }
    const ch = source[i] === "\u00a0" ? " " : source[i]!;
    chars.push(ch);
    starts.push(i);
    ends.push(i + 1);
    i += 1;
  }

  if (stripTrailingLineSpaces) {
    while (chars.length > 0 && (chars[chars.length - 1] === " " || chars[chars.length - 1] === "\t")) {
      chars.pop();
      starts.pop();
      ends.pop();
    }
  }

  return { normalized: chars.join(""), starts, ends };
}

function normalizeNeedle(needle: string, stripTrailingLineSpaces: boolean): string {
  let next = needle.replaceAll("\r\n", "\n").replaceAll("\u00a0", " ");
  if (stripTrailingLineSpaces) {
    next = next
      .split("\n")
      .map((line) => line.replace(/[\t ]+$/g, ""))
      .join("\n");
  }
  return next;
}

function findUniqueSpan(
  text: string,
  before: string,
  allowTolerant: boolean
): { start: number; end: number; matchedBefore: string } {
  const exactPos = text.indexOf(before);
  if (exactPos >= 0) {
    assertValid(text.lastIndexOf(before) === exactPos, "未找到唯一匹配的原文");
    return { start: exactPos, end: exactPos + before.length, matchedBefore: before };
  }

  if (allowTolerant) {
    for (const stripTrailing of [false, true]) {
      const needle = normalizeNeedle(before, stripTrailing);
      if (!needle.trim()) continue;
      const proj = buildLineEndingProjection(text, stripTrailing);
      const pos = proj.normalized.indexOf(needle);
      if (pos < 0) continue;
      assertValid(proj.normalized.lastIndexOf(needle) === pos, "未找到唯一匹配的原文");
      const start = proj.starts[pos]!;
      let end = proj.ends[pos + needle.length - 1]!;
      // Include trailing horizontal spaces ONLY when they run all the way to EOL or EOF.
      if (stripTrailing) {
        let probe = end;
        while (
          probe < text.length &&
          (text[probe] === " " || text[probe] === "\t" || text[probe] === "\u00a0")
        ) {
          probe += 1;
        }
        if (probe === text.length || text[probe] === "\r" || text[probe] === "\n") {
          end = probe;
        }
      }
      return { start, end, matchedBefore: text.slice(start, end) };
    }
  }

  throw new Error("未找到唯一匹配的原文");
}

function validateSpanBoundaries(
  text: string,
  start: number,
  end: number,
  matchedBefore: string,
  after: string,
  enforceHeading: boolean,
  enforceNumeric: boolean
): void {
  if (enforceHeading && (HEADING_RE.test(matchedBefore) || HEADING_RE.test(after))) {
    assertValid(
      (!start || text[start - 1] === "\n") && (end === text.length || /[\r\n]/.test(text[end] ?? "")),
      "标题修改须包含唯一完整的原行"
    );
  }
  if (enforceNumeric) {
    const edges = [matchedBefore, after];
    assertValid(
      !(/[\d.]/.test(text[start - 1] || "") && edges.some((s) => /^\s*[\d.*_]/.test(s))) &&
        !(/[\d.]/.test(text[end] || "") && edges.some((s) => /[\d.*_]\s*$/.test(s))),
      "修改边界涉及数量或运算，不能按格式提交"
    );
  }
}

export function resolveTolerantTextHunks(
  text: string,
  hunks: readonly TextPatchHunk[],
  options?: TolerantTextPatchOptions
): ResolvedTextHunk[] {
  const maxHunks = options?.maxHunks ?? DEFAULT_MAX_HUNKS;
  const maxHunkLength = options?.maxHunkLength ?? DEFAULT_MAX_HUNK_LENGTH;
  const allowTolerant = options?.allowWhitespaceNormalizedFallback !== false;
  const enforceHeading = options?.enforceMarkdownHeadingBoundary !== false;
  const enforceNumeric = options?.enforceNumericEdgeBoundary !== false;

  assertValid(
    Array.isArray(hunks) && hunks.length >= 1 && hunks.length <= maxHunks,
    "修改分段数量无效或超出上限"
  );

  const resolved: ResolvedTextHunk[] = [];
  for (let i = 0; i < hunks.length; i += 1) {
    const hunk = hunks[i]!;
    assertValid(
      typeof hunk?.before === "string" &&
        typeof hunk?.after === "string" &&
        hunk.before !== hunk.after &&
        hunk.before.trim().length > 0 &&
        hunk.before.length <= maxHunkLength &&
        hunk.after.length <= maxHunkLength &&
        !hunk.before.includes("\0") &&
        !hunk.after.includes("\0"),
      "修改范围不明确或超出可核验长度"
    );
    const span = findUniqueSpan(text, hunk.before, allowTolerant);
    validateSpanBoundaries(
      text,
      span.start,
      span.end,
      span.matchedBefore,
      hunk.after,
      enforceHeading,
      enforceNumeric
    );
    resolved.push({
      index: i,
      start: span.start,
      end: span.end,
      matchedBefore: span.matchedBefore,
      after: hunk.after,
    });
  }

  const ordered = [...resolved].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ordered.length; i += 1) {
    assertValid(ordered[i]!.start >= ordered[i - 1]!.end, "多处修改范围存在重叠，请合并后重试");
  }

  return ordered;
}

export function applyTolerantTextHunks(
  text: string,
  hunks: readonly TextPatchHunk[],
  options?: TolerantTextPatchOptions
): string {
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const ordered = resolveTolerantTextHunks(text, hunks, options);
  const pureCrlfFile = text.includes("\r\n") && !/(?<!\r)\n/.test(text);
  let next = text;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const h = ordered[i]!;
    const replacement =
      (h.matchedBefore.includes("\r\n") || pureCrlfFile) && !h.after.includes("\r\n")
        ? h.after.replaceAll("\n", "\r\n")
        : h.after;
    next = next.slice(0, h.start) + replacement + next.slice(h.end);
  }
  assertValid(new TextEncoder().encode(next).byteLength <= maxOutputBytes, "修改后的文件超出可核验范围");
  return next;
}

export function formatTextHunksPreview(hunks: readonly TextPatchHunk[]): string {
  return hunks.map((h) => "− " + h.before + "\n+ " + h.after).join("\n@@\n");
}
