import { type RuntimeI18nKey, t } from "./I18nRuntime.js";

const STAGE_PREFIX_MAP: ReadonlyArray<readonly [string, RuntimeI18nKey]> = [
  ["S1 · ", "rt.loomIssue.s1"],
  ["S2 · ", "rt.loomIssue.s2"],
  ["S3 · ", "rt.loomIssue.s3"],
  ["S4 · ", "rt.loomIssue.s4"],
];

const PHRASE_REPLACEMENTS: ReadonlyArray<readonly [string, RuntimeI18nKey]> = [
  [
    "照搬原句。必须改换句子结构、信息次序和谓语。相同状态合并说一次，不能把原话用标点串起来。",
    "rt.loomIssue.p0",
  ],
  ["请归纳意义，不能直接照搬原句", "rt.loomIssue.p1"],
  ["请用一个纯文本段落书写", "rt.loomIssue.p2"],
  ["请把不同负责人的期限分开写", "rt.loomIssue.p3"],
  ["请核对跨原件关系，无关或证据不足时引用各原件、说明原因并留空关系", "rt.loomIssue.p4"],
  ["存在所引材料没有的数字或时间", "rt.loomIssue.p5"],
  ["段落增加了原文没有的数字", "rt.loomIssue.p5"],
  ["段落漏掉关键数值的单位", "rt.loomIssue.p6"],
  ["段落漏掉关键数值", "rt.loomIssue.p7"],
  ["模型没有返回完整对象", "rt.loomIssue.p8"],
  ["模型返回了无效 JSON", "rt.loomIssue.p9"],
  ["The operation was aborted due to timeout", "rt.loomIssue.p10"],
];

export function formatUserFacingLoomIssue(raw: string): string {
  if (!raw) return "";
  let out = raw.trim();
  for (const [prefix, key] of STAGE_PREFIX_MAP) {
    if (out.startsWith(prefix)) {
      out = t(key) + out.slice(prefix.length);
      break;
    }
  }
  for (const [needle, key] of PHRASE_REPLACEMENTS) {
    if (out.includes(needle)) {
      out = out.split(needle).join(t(key));
    }
  }
  return out;
}
