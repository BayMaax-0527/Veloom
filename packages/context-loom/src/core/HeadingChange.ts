function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}
// Only a complete, uniquely targeted Markdown heading can be promoted/demoted. A line
// resembling a heading inside a fenced example belongs to the example, not the outline.
export function requestedHeading(original: string, operation: string, file: string) {
  const headings: { line: string; depth: number; title: string }[] = [];
  let fence = "";
  for (const line of original.split(/\r\n?|\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const m = line.match(/^ {0,3}(#{1,6})[\t ]+(.+)$/);
    if (m && m[2].trim()) headings.push({ line, depth: m[1].length, title: m[2].trim() });
  }
  const quoted = [...operation.matchAll(/[「“『"《]([^」”』"》]+)[」”』"》]/g)]
    .map((m) => m[1])
    .filter((t) => t !== file && t !== file.replace(/\.[a-z0-9]+$/i, ""));
  const named = headings.filter((h) =>
    quoted.length ? quoted.includes(h.title) : operation.includes(h.title)
  );
  const allowed =
    quoted.length || named.length
      ? named
      : headings.length === 1
        ? headings
        : headings.filter((h) => h.depth === 1);
  return allowed.length === 1 ? allowed[0] : undefined;
}

export function headingDepth(operation: string) {
  const level = operation.match(/([一二三四五六1-6])级标题/)?.[1];
  return level ? Number(level) || "一二三四五六".indexOf(level) + 1 : undefined;
}

/** A fresh read may already contain the requested outline. The text proves only
 * this formatting condition, never who changed it or that a larger job is done. */
export function headingSatisfied(original: string, operation: string, file: string) {
  if (
    /加粗|斜体|缩进|列表|删除|新增|补充|改名|颜色|字[体号]|字号|排版|下划线|行距/.test(operation) ||
    (operation.match(/[一二三四五六1-6]级标题/g) ?? []).length !== 1
  )
    return false;
  const level = headingDepth(operation);
  return !!level && requestedHeading(original, operation, file)?.depth === level;
}

export function isFormatPatchRequest(operation: string): boolean {
  return includesAnyTerm(operation, ["格式", "排版", "标题", "加粗", "斜体", "缩进", "列表"]);
}

export function isContentPatchRequest(operation: string): boolean {
  if (isFormatPatchRequest(operation)) return false;
  if (/(?:先别|暂不|无需|不用|不必|不要|不得|是否|能否|假如|如果|[?？])/.test(operation)) return false;
  return /(?:修改|更新|改为|改成|更正为|更正|调整为|替换为|同步更新|同步到|写入|订正)/.test(operation);
}
