export function applyTextReplacement(content: string, original: string, replacement: string): string {
  if (!original) return replacement;
  const start = content.indexOf(original);
  if (start < 0 || content.indexOf(original, start + 1) >= 0) {
    throw new Error("草稿原文须在文档中唯一匹配，请核对后重新生成修订");
  }
  return content.slice(0, start) + replacement + content.slice(start + original.length);
}
