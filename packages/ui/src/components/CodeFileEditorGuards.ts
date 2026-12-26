export const LARGE_CODE_FILE_CHARS = 250_000;
export const LONG_CODE_LINE_CHARS = 10_000;
export const LARGE_JSON_TREE_CHARS = 200_000;
export const MAX_RENDERED_JSON_NODES = 2_000;

export interface CodeFilePerformanceAssessment {
  isLargeFile: boolean;
  hasVeryLongLine: boolean;
  disableJsonTree: boolean;
  disableHeavyHighlighting: boolean;
}

export function hasLineExceedingLength(text: string, maxLineLen = LONG_CODE_LINE_CHARS): boolean {
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    if (end - start > maxLineLen) return true;
    if (nl === -1) break;
    start = nl + 1;
  }
  return false;
}

export function assessCodeFilePerformance(value: string, ext: string): CodeFilePerformanceAssessment {
  const isLargeFile = value.length > LARGE_CODE_FILE_CHARS;
  const hasVeryLongLine = hasLineExceedingLength(value, LONG_CODE_LINE_CHARS);
  const lowerExt = ext.toLowerCase();
  const isJsonLike = lowerExt === ".json" || lowerExt === ".jsonc";
  const disableJsonTree = isJsonLike && (value.length > LARGE_JSON_TREE_CHARS || hasVeryLongLine);
  const disableHeavyHighlighting = isLargeFile || hasVeryLongLine;
  return {
    isLargeFile,
    hasVeryLongLine,
    disableJsonTree,
    disableHeavyHighlighting,
  };
}
