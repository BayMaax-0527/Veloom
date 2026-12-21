const COMPACT_TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const COMPACT_TABLE_ROW_RE = /^\s*\|?.+\|.+\|?\s*$/;

/**
 * Ensure GFM tables immediately adjacent to lists or paragraphs inside compact
 * `\n\n`-free sections receive logical blank lines before AST parsing.
 */
export function separateCompactTables(source: string): string {
  if (!source.includes("|")) return source;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let inTable = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      inTable = false;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const startsTable =
      !inTable && trimmed.includes("|") && i + 1 < lines.length && COMPACT_TABLE_SEP_RE.test(lines[i + 1]!);
    if (startsTable) {
      const prev = out.at(-1);
      if (prev !== undefined && prev.trim().length > 0 && !/^#{1,6}\s/.test(prev.trim())) {
        out.push("");
      }
      inTable = true;
      out.push(line);
      continue;
    }
    if (inTable) {
      const isRow =
        trimmed.length > 0 && (COMPACT_TABLE_SEP_RE.test(line) || COMPACT_TABLE_ROW_RE.test(line));
      if (!isRow) {
        inTable = false;
        if (trimmed.length > 0) out.push("");
      }
      out.push(line);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}
