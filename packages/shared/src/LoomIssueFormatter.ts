const STAGE_PREFIX_MAP: ReadonlyArray<readonly [string, string]> = [
  ["S1 · ", "片段提取 · "],
  ["S2 · ", "记忆与关联 · "],
  ["S3 · ", "事项推演 · "],
  ["S4 · ", "文稿预备 · "],
];

const PHRASE_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  [
    "照搬原句。必须改换句子结构、信息次序和谓语。相同状态合并说一次，不能把原话用标点串起来。",
    "成文与原句过于接近，已暂缓写入并在下次更新时重新归纳",
  ],
  ["请归纳意义，不能直接照搬原句", "归纳结果与原句过于接近，已暂缓写入并在下次更新时重新提炼"],
  ["请用一个纯文本段落书写", "模型返回了非纯文本格式，已暂缓写入并在下次更新时重试"],
  ["请把不同负责人的期限分开写", "多责任人期限表述待进一步厘清，已暂缓写入"],
  ["请核对跨原件关系，无关或证据不足时引用各原件、说明原因并留空关系", "跨来源关联依据不足，暂缓合并判断"],
  ["存在所引材料没有的数字或时间", "模型输出了原文未出现的数字或时间，已自动拦截"],
  ["段落增加了原文没有的数字", "模型输出了原文未出现的数字，已自动拦截"],
  ["段落漏掉关键数值的单位", "模型归纳遗漏了数值单位，已暂缓写入"],
  ["段落漏掉关键数值", "模型归纳遗漏了关键数值，已暂缓写入"],
  ["模型没有返回完整对象", "模型输出被截断或未返回完整结果，下次更新将自动继续"],
  ["模型返回了无效 JSON", "模型返回格式异常，下次更新将自动重试"],
  ["The operation was aborted due to timeout", "模型单次响应超时，已保留当前断点"],
];

export function formatUserFacingLoomIssue(raw: string): string {
  if (!raw) return "";
  let out = raw.trim();
  for (const [prefix, friendly] of STAGE_PREFIX_MAP) {
    if (out.startsWith(prefix)) {
      out = friendly + out.slice(prefix.length);
      break;
    }
  }
  for (const [needle, friendly] of PHRASE_REPLACEMENTS) {
    if (out.includes(needle)) {
      out = out.split(needle).join(friendly);
    }
  }
  return out;
}
