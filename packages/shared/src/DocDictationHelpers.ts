/**
 * Pure helpers for Markdown inline live dictation ("边录边写").
 * Standard Markdown + hidden sibling `.assets/` audio files; zero Electron/React dependencies.
 */

export const DOC_AUDIO_COMMENT_RE = /<!--\s*veloom-audio:\s*([^\s>]+)\s*-->/gi;
export const DOC_TIMESTAMP_TOKEN_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

const FRONTMATTER_BLOCK_RE = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function hasTranscriptSection(markdown: string): boolean {
  return markdown.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === "## 实时转写" || trimmed === "## Live Transcript";
  });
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
    if (!/\.(?:wav|m4a|mp3|ogg|aac|flac|webm)$/i.test(cleaned)) return;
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
  const trimmedEnd = markdown.replace(/[ \t]+$/, "");
  if (hasTranscriptSection(trimmedEnd)) {
    const sep = trimmedEnd.endsWith("\n") ? "" : "\n";
    return `${trimmedEnd}${sep}${line}\n`;
  }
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
  return `.assets/${stem}_${stamp}.wav`;
}

export function resolveRelativeAudioPath(documentFilePath: string, relAudioPath: string): string {
  const cleanRel = relAudioPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/^(?:\/|[A-Za-z]:\/)/.test(cleanRel)) return cleanRel;
  const normDoc = documentFilePath.replaceAll("\\", "/");
  const lastSlash = normDoc.lastIndexOf("/");
  if (lastSlash < 0) return cleanRel;
  return `${normDoc.slice(0, lastSlash)}/${cleanRel}`;
}
