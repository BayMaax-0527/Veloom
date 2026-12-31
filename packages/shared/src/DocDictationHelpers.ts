/**
 * Pure helpers for Markdown inline live dictation ("边录边写").
 * Standard Markdown + hidden sibling `.assets/` audio files; zero Electron/React dependencies.
 */

export const DOC_AUDIO_COMMENT_RE = /<!--\s*veloom-audio:\s*([^\r\n>]+?)\s*-->/gi;
export const DOC_TIMESTAMP_TOKEN_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

const FRONTMATTER_BLOCK_RE = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const LEADING_AUDIO_COMMENTS_RE = /^(?:[ \t]*<!--\s*veloom-audio:\s*[^\r\n>]+?\s*-->[ \t]*(?:\r?\n|$))+/i;
const DOC_AUDIO_LINE_RE = /^[ \t]*<!--\s*veloom-audio:\s*[^\r\n>]+?\s*-->[ \t]*(?:\r?\n)?/gim;

function isTranscriptHeading(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === "## 实时转写" ||
    trimmed === "## Live Transcript" ||
    trimmed === "## 音频转写" ||
    trimmed === "## Audio Transcript"
  );
}

export function stripDocAudioComments(markdown: string): string {
  if (!markdown || !markdown.includes("veloom-audio:")) return markdown;
  return markdown.replace(DOC_AUDIO_LINE_RE, "").replace(/^\r?\n/, "");
}

/**
 * Splits leading metadata (optional YAML frontmatter + leading `<!-- veloom-audio: ... -->`
 * comments) from the editable body so WYSIWYG editors never render or escape audio links.
 */
export function splitLeadingDocMetaPrefix(
  markdown: string,
  includeFrontmatter: boolean
): { prefix: string; body: string } {
  let offset = 0;
  if (includeFrontmatter) {
    const fm = FRONTMATTER_BLOCK_RE.exec(markdown);
    if (fm) offset = fm[0].length;
  }
  const restAfterFm = markdown.slice(offset);
  const leadingComments = LEADING_AUDIO_COMMENTS_RE.exec(restAfterFm);
  if (leadingComments) {
    offset += leadingComments[0].length;
    const afterBlank = /^\r?\n/.exec(markdown.slice(offset));
    if (afterBlank) offset += afterBlank[0].length;
  }
  return {
    prefix: markdown.slice(0, offset),
    body: markdown.slice(offset),
  };
}

export function formatDocTimestamp(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function parseTimestampToSeconds(raw: string): number | null {
  const clean = raw.trim().replace(/^\[|\]$/g, "");
  const parts = clean.split(":").map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts;
    if (s! >= 60) return null;
    return m! * 60 + s!;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    if (m! >= 60 || s! >= 60) return null;
    return h! * 3600 + m! * 60 + s!;
  }
  return null;
}

export function parseLinkedAudioPaths(markdown: string): string[] {
  if (!markdown) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const cleaned = candidate.trim().replace(/^["']|["']$/g, "");
    if (!cleaned || cleaned.includes("..")) return;
    if (/^(?:\/|\\|[A-Za-z]:[\\/])/.test(cleaned)) return;
    if (!/\.(?:wav|m4a|mp3|ogg|aac|flac|webm|mp4|mov|m4v|ogv|caf)$/i.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  for (const match of markdown.matchAll(DOC_AUDIO_COMMENT_RE)) {
    if (match[1]) add(match[1]);
  }

  const fmMatch = FRONTMATTER_BLOCK_RE.exec(markdown);
  if (fmMatch?.[1]) {
    const audioLine = /^audio:\s*(.+)$/m.exec(fmMatch[1]);
    if (audioLine?.[1]) add(audioLine[1]);
  }
  return out;
}

export function upsertLinkedAudioComment(markdown: string, relAudioPath: string): string {
  const normalized = relAudioPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized) return markdown;
  const existing = parseLinkedAudioPaths(markdown);
  if (existing.some((p) => p.replace(/^\.\//, "") === normalized)) {
    return markdown;
  }
  const commentLine = `<!-- veloom-audio: ${normalized} -->`;
  const fmMatch = FRONTMATTER_BLOCK_RE.exec(markdown);
  if (fmMatch) {
    const head = fmMatch[0];
    const rest = markdown.slice(head.length);
    const sep = head.endsWith("\n") ? "" : "\n";
    return `${head}${sep}${commentLine}\n${rest}`;
  }
  return markdown.length > 0 ? `${commentLine}\n\n${markdown}` : `${commentLine}\n`;
}

export function appendDictationSegmentToMarkdown(
  markdown: string,
  segmentText: string,
  offsetSec: number,
  headingTitle = "实时转写"
): string {
  const clean = segmentText.trim();
  if (!clean) return markdown;
  const line = `- [${formatDocTimestamp(offsetSec)}] ${clean}`;
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => isTranscriptHeading(l));
  if (headingIdx >= 0) {
    // Insert at the end of the transcript section (before any subsequent ## heading),
    // preserving user notes placed below the transcript section.
    let nextSectionIdx = -1;
    for (let i = headingIdx + 1; i < lines.length; i += 1) {
      if (/^#{1,2}\s+/.test(lines[i]!.trim())) {
        nextSectionIdx = i;
        break;
      }
    }
    if (nextSectionIdx >= 0) {
      let insertAt = nextSectionIdx;
      while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === "") {
        insertAt -= 1;
      }
      lines.splice(insertAt, 0, line);
      const joined = lines.join("\n");
      return joined.endsWith("\n") ? joined : `${joined}\n`;
    }
    const trimmedEnd = markdown.replace(/[ \t]+$/, "");
    const sep = trimmedEnd.endsWith("\n") ? "" : "\n";
    return `${trimmedEnd}${sep}${line}\n`;
  }
  const trimmedEnd = markdown.replace(/[ \t]+$/, "");
  const lead =
    trimmedEnd.length === 0
      ? ""
      : trimmedEnd.endsWith("\n\n")
        ? ""
        : trimmedEnd.endsWith("\n")
          ? "\n"
          : "\n\n";
  return `${trimmedEnd}${lead}## ${headingTitle}\n\n${line}\n`;
}

/**
 * Streams live partial speech directly into the document as a single in-place line
 * (real-time "typing" effect). Replaces `previousLine` at its last occurrence so edits
 * made above the live line stay intact; falls back to appending a new line when absent.
 */
export function upsertLiveDictationLine(
  markdown: string,
  previousLine: string | null,
  text: string,
  offsetSec: number,
  headingTitle = "实时转写"
): { markdown: string; line: string } {
  const clean = text.trim();
  if (!clean) {
    return { markdown, line: previousLine ?? "" };
  }
  const line = `- [${formatDocTimestamp(offsetSec)}] ${clean}`;
  if (previousLine) {
    const idx = markdown.lastIndexOf(previousLine);
    if (idx >= 0) {
      return {
        markdown: `${markdown.slice(0, idx)}${line}${markdown.slice(idx + previousLine.length)}`,
        line,
      };
    }
  }
  return {
    markdown: appendDictationSegmentToMarkdown(markdown, clean, offsetSec, headingTitle),
    line,
  };
}

export function removeLiveDictationLine(markdown: string, previousLine: string | null): string {
  if (!previousLine) return markdown;
  const idx = markdown.lastIndexOf(previousLine);
  if (idx < 0) return markdown;
  const before = markdown.slice(0, idx);
  const after = markdown.slice(idx + previousLine.length).replace(/^\r?\n/, "");
  return `${before}${after}`;
}

export function buildDocAudioRelativePath(documentFilePath: string, now = new Date()): string {
  const norm = documentFilePath.replaceAll("\\", "/");
  const baseName = norm.split("/").pop() || "note.md";
  const stem =
    baseName
      .replace(/\.[^.]+$/, "")
      .replace(/[\\/:*?"<>|\s]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "note";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `.assets/${stem}_${stamp}_${rand}.wav`;
}

export function resolveRelativeAudioPath(documentFilePath: string, relAudioPath: string): string {
  const cleanRel = relAudioPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/^(?:\/|[A-Za-z]:\/)/.test(cleanRel)) return cleanRel;
  const normDoc = documentFilePath.replaceAll("\\", "/");
  const lastSlash = normDoc.lastIndexOf("/");
  if (lastSlash < 0) return cleanRel;
  return `${normDoc.slice(0, lastSlash)}/${cleanRel}`;
}

/**
 * Extracts the nearest `[MM:SS]` / `[HH:MM:SS]` audio timestamp (in seconds) associated with a
 * citation quote inside a transcript document. Prefers a timestamp inside `quote` itself, then
 * the last timestamp on the same line (or closely preceding `quote`), avoiding mismatches from
 * earlier short lines.
 */
export function extractCitationAudioSeconds(rawText: string, quote?: string): number | undefined {
  if (!rawText) return undefined;
  const hasAudioMarker = rawText.includes("veloom-audio:");
  const findFirst = (s: string): number | undefined => {
    DOC_TIMESTAMP_TOKEN_RE.lastIndex = 0;
    const m = DOC_TIMESTAMP_TOKEN_RE.exec(s);
    if (!m?.[1]) return undefined;
    const sec = parseTimestampToSeconds(m[1]);
    return sec !== null ? sec : undefined;
  };
  const findLast = (s: string): number | undefined => {
    let last: number | undefined;
    for (const m of s.matchAll(DOC_TIMESTAMP_TOKEN_RE)) {
      if (!m[1]) continue;
      const sec = parseTimestampToSeconds(m[1]);
      if (sec !== null) last = sec;
    }
    return last;
  };

  if (quote) {
    const insideQuote = findFirst(quote);
    if (insideQuote !== undefined) return insideQuote;
    if (!hasAudioMarker) return undefined;
    const idx = rawText.indexOf(quote);
    if (idx >= 0) {
      const lineStart = rawText.lastIndexOf("\n", idx) + 1;
      const onSameLine = findLast(rawText.slice(lineStart, idx + quote.length));
      if (onSameLine !== undefined) return onSameLine;
      const lookbackStart = Math.max(0, idx - 240);
      const preceding = findLast(rawText.slice(lookbackStart, idx));
      if (preceding !== undefined) return preceding;
    }
  }
  if (!hasAudioMarker) return undefined;
  return findFirst(rawText.slice(0, 400));
}

export interface BuildMediaTranscriptMarkdownInput {
  title: string;
  relMediaPath: string;
  segments: ReadonlyArray<{ startSec: number; text: string }>;
  headingTitle?: string;
  fallbackText?: string;
}

/**
 * Formats an offline/cloud media transcription result into a standard companion Markdown file
 * that 100% reuses the inline dictation player (`<!-- veloom-audio: ... -->` + `- [MM:SS] ...`).
 */
export function buildMediaTranscriptMarkdown(input: BuildMediaTranscriptMarkdownInput): string {
  const normalizedRel = input.relMediaPath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
  const cleanTitle = input.title.replace(/[\r\n]+/g, " ").trim() || "Transcript";
  const heading = (input.headingTitle ?? "音频转写").trim() || "音频转写";
  const lines: string[] = [];
  if (normalizedRel) {
    lines.push(`<!-- veloom-audio: ${normalizedRel} -->`, "");
  }
  lines.push(`# ${cleanTitle}`, "", `## ${heading}`, "");
  const cleanSegments = input.segments
    .map((s) => ({ startSec: s.startSec, text: s.text.replace(/\s+/g, " ").trim() }))
    .filter((s) => s.text.length > 0);
  if (cleanSegments.length > 0) {
    for (const seg of cleanSegments) {
      lines.push(`- [${formatDocTimestamp(seg.startSec)}] ${seg.text}`);
    }
  } else {
    const fallback = (input.fallbackText ?? "").replace(/\s+/g, " ").trim();
    if (fallback) {
      lines.push(`- [00:00] ${fallback}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
