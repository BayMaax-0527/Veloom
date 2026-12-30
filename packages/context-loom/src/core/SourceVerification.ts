import type { Binding } from "./Contracts.js";

const ISOLATED_WORKSPACE_GAP =
  /^(.+?) · (?:此格式暂未读取|不跟随链接|文件过大、链接或非常规文件|只读取了可提取的正文.*)$/;
const ISOLATED_MAIL_GAP =
  /^UID (\d+) (?:邮件过大，正文未读取|附件较大，已仅核实邮件正文部分|日期或正文不完整)$/;

export function allowsIsolatedNonTargetGaps(
  binding: Binding,
  gaps: readonly string[],
  citedObjects?: ReadonlySet<string>
): boolean {
  if (!gaps.length) return false;
  if (binding.category === "workspace") {
    return gaps.every((gap) => {
      const m = ISOLATED_WORKSPACE_GAP.exec(gap);
      return !!m && !citedObjects?.has(m[1]);
    });
  }
  if (binding.category === "mail") {
    return gaps.every((gap) => {
      const m = ISOLATED_MAIL_GAP.exec(gap);
      if (!m) return false;
      const uid = m[1];
      if (!citedObjects) return true;
      for (const obj of citedObjects) {
        if (obj === uid || obj.endsWith("/" + uid)) return false;
      }
      return true;
    });
  }
  return false;
}
