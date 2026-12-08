/** Give the shared revision viewer a unique context when a literal passage occurs several times. */
export function makeLoomRevisionTarget(body: string, original: string, replacement: string, start?: number) {
  const first = body.indexOf(original);
  if (!original || first < 0) throw new Error("文档内容已变化，请重新选中目标片段。");
  if (body.indexOf(original, first + 1) < 0) return { originalText: original, replacement };
  if (start === undefined || body.slice(start, start + original.length) !== original) {
    throw new Error("无法唯一定位这段文字，请重新选中目标片段。");
  }
  let left = start;
  let right = start + original.length;
  let context = original;
  while (body.indexOf(context) !== body.lastIndexOf(context)) {
    left = Math.max(0, left - 16);
    right = Math.min(body.length, right + 16);
    context = body.slice(left, right);
  }
  return { originalText: context, replacement: body.slice(left, start) + replacement + body.slice(start + original.length, right) };
}
