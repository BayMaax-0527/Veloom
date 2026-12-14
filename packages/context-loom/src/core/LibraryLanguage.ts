import { line, normal } from "./LibraryClaims.js";
import type { StoredClaim } from "./LibraryStorage.js";
import type { StoredOriginal } from "./Contracts.js";

const tidy = (s: string) => normal(s).replace(/[\p{P}\p{S}\s]/gu, "");
const boundaries = /[。！？!?\n；;]/;
const caveat =
  /试行|演练|例如|示例|假如|已经|明确|获批|否认|除非|暂停|例外|拒绝|从未|禁止|取消|拟|尚|不|未|无|没有|仅|需|须|传闻|听说|据说|猜|如果|才|可能|或许|是否|条件|即日|生效|起算|撤回|作废|尚待|改为|之前|之后|截至|期限|前提交|[?？]/;

// S1 may quote a literal substring while cutting off a negation or the end of
// its condition. The surrounding sentence is a read-only guard, never a new fact.
export function completeClaim(c: StoredClaim, original?: StoredOriginal) {
  const e = c.evidence;
  if (!original) return c;
  const before = original.text
    .slice(Math.max(0, e.start - 180), e.start)
    .split(boundaries)
    .at(-1)!
    .trim();
  const after = boundaries.test(e.quote.slice(-1))
    ? ""
    : original.text
        .slice(e.end, e.end + 180)
        .split(boundaries)[0]
        .trim();
  if ((!before && !after) || (!caveat.test(before + after) && !/\d/.test(before + after))) return c;
  return { ...c, evidence: { ...e, quote: before + e.quote + after } };
}

// A completed check belongs to its own clause. It cannot establish that a
// requested submission, upload or delivery happened.
export function unverifiedStatus(text: string, quotes: string) {
  return text.replace(
    /(核对|核验|复核|确认)已(?:经)?完成|已(?:经)?完成(核对|核验|复核|确认)/g,
    (phrase, left, right) => (quotes.includes("已" + (left || right)) ? "" : phrase)
  );
}

export function copied(text: string, source: string) {
  const result = tidy(text);
  return source.split(/[。！？!?\n；;]/).some((sentence) => {
    const s = tidy(sentence);
    return s.length >= 12 && result.includes(s);
  });
}

function clean(s: string) {
  return line(s).replace(/^[，,：:\s]+|[，,：:；;。！!\s]+$/g, "");
}
function active(value: string) {
  return value.replace(/^自/, "").replace(/(?:起|起执行|起生效|生效|施行|实施)$/, "");
}
const unit =
  "(?:每(?:人每|人|间|户|单|家|月|年|次|项|晚|日|天|小时|周|季度|批|台|笔|个|夜|件|公里|平方米){1,3})?";
const money =
  unit + String.raw`\s*[\d.]+\s*(?:万|亿)?(?:元|人|名|件|天|次|份|笔|台|小时|个|%|％)(?:[/／][\p{L}]{1,4})?`;
const maximum = new RegExp(
  "^(.{2,30}?)(?:的)?(上限|限额|最高金额|封顶金额|最高标准|额度上限|下限|最低标准)(?:为|是|：|:|不得超过|不超过)(" +
    money +
    ")$",
  "u"
);
const movement = new RegExp(
  "^(?:自|从)?(\\d{4}[年/-]\\d{1,2}[月/-]\\d{1,2}日?)(?:起|开始)[，,]?(.{2,44}?)(?:由|从)(" +
    money +
    ")(?:变为|调整为|改为|上调至|下调至|提高至|降至)(" +
    money +
    ")$",
  "u"
);
const limited =
  /^(.{2,26}?)仅(?:限|适用于)(.{2,24}?)[，,](.{0,25}?)(?:须|需|必须|应)(?:要)?(?:提供|交验|出示|提交)([^，。]{2,22})$/;
const cancel =
  /^(?:已|正式|决定|批准|确认|通过|确定|同意|经审议)+(?:撤回|取消|停止|终止|中止|叫停|撤销)([^，。；]{2,36})$/;
const unsure =
  /未经证实|尚未|未获|有待|尚待|待批准|拟任|传闻|据说|听说|拟于|提议|讨论|预计|或者|有可能|待确认|有意|考虑|可能|假如|要是|不能确定|不确定|未核实|[？?]/;

export function measureClause(quote: string) {
  const values = quote.split(boundaries).map(clean).filter(Boolean);
  const matches = values.flatMap((s) => {
    if (unsure.test(s) || /除外|例外|试行|暂行|原先|草案|不再/.test(s)) return [];
    const m = s.match(movement);
    if (m)
      return [
        { subject: m[2].replace(/^《[^》]{2,50}》/, ""), amount: m[4], previous: m[3], effective: m[1] },
      ];
    const cap = s.match(maximum);
    if (cap) return [{ subject: cap[1] + cap[2], amount: cap[3], previous: "", effective: "" }];
    return [];
  });
  if (matches.length === 1) return matches[0];
}

export function groundedSentence(c: StoredClaim, prefix: string) {
  const { evidence: e } = c;
  const statements = e.quote
    .split(/[。！？!?\n；;]/)
    .map(clean)
    .filter((s) => s && s.includes(clean(e.value)));
  if (statements.length !== 1) return;
  const s = statements[0].replace(/^《[^》]{2,50}》/, "");
  const value = clean(e.value);
  if (!s || !value) return;
  const deadline = s.match(
    /^(.{2,20}?)(?:正式|已经)?(?:更正|纠正|修正)为((?:本周|下周|周|星期)[一二三四五六日天])$/
  );
  if (deadline && /截止|日期|期限|时间/.test(deadline[1]))
    return prefix + deadline[1] + "应为" + deadline[2] + "。";
  const replaced = s.match(
    /^(.{2,12}?)由([\p{Script=Han}]{2,4}?)(更正为|改为|变更为)([\p{Script=Han}]{2,4})$/u
  );
  if (replaced && /负责人|经办人|经理|主任|主管|协调人/.test(replaced[1]))
    return (
      prefix +
      replaced[1] +
      (replaced[3] === "更正为"
        ? "应为" + replaced[4] + "，先前记作" + replaced[2] + "有误"
        : "现由" + replaced[4] + "担任，此前为" + replaced[2]) +
      "。"
    );
  const reassignment = s.match(/^(.{2,12}?)(?:正式)?(?:改为|更正为|变更为)([\p{Script=Han}]{2,4})$/u);
  if (reassignment && /负责人|经办人|经理|主任|主管|协调人/.test(reassignment[1]))
    return prefix + reassignment[2] + "担任" + reassignment[1] + "。";
  if (e.type === "appointment" && e.subject && s.includes(e.subject)) {
    const post = s.match(/(?:担任|出任|任职为|任命为)([^，,。]{2,25})/)?.[1];
    if (!post) return;
    const who = e.subject;
    if (/(?:没有|未曾|并未|不再|否认|撤回|取消|未能|尚未)(?:正式)?任命/.test(s))
      return prefix + "目前不能据此认定" + who + "已担任" + post + "。";
    if (unsure.test(s) || /拟|任前|公示|候选/.test(s))
      return prefix + who + "出任" + post + "的说法尚未确认。";
    if (/明年|下月|下周/.test(e.effective))
      return prefix + who + "出任" + post + "的安排要到" + active(e.effective) + "才生效。";
  }
  if (e.type === "decision" && /批准.+例外/.test(s)) {
    const change = s.match(/改用(.{2,24})$/)?.[1];
    if (change && unsure.test(s)) return prefix + "改用" + change + "的例外申请尚未证实获批。";
    if (change && /^正式批准(?:本次|该次)例外[，,]改用/.test(s))
      return prefix + "本次获准例外处理，可改用" + change + "。";
  }
  if (!["decision", "fact", "change", "correction"].includes(e.type)) return;
  if (unsure.test(s) || /不再|除外|例外|不得|不适用|仍须|不含|假设|没有|且|同时|另行|特殊|[?？]/.test(s))
    return;
  const withdrawn = s.match(cancel);
  if (withdrawn) return prefix + withdrawn[1] + "的安排已被取消。";
  const scope = s.match(limited);
  if (
    scope &&
    !/[，,]/.test(scope[1] + scope[2]) &&
    (!scope[3] || (scope[3].endsWith("时") && scope[1].includes(scope[3].slice(0, -1))))
  )
    return prefix + "只有" + scope[2] + "适用" + scope[1] + "的规定，办理时须提交" + scope[4] + "。";
  const cap = s.match(maximum);
  if (cap && !/[，,]/.test(cap[1]))
    return prefix + cap[1] + (/下限|最低/.test(cap[2]) ? "最低为" : "最高为") + cap[3] + "。";
  const revision = s.match(movement);
  if (revision && e.type !== "correction")
    return (
      revision[1] +
      "起，" +
      revision[2].replace(/^《[^》]{2,50}》/, "") +
      "按" +
      revision[4] +
      "执行，调整前为" +
      revision[3] +
      "。"
    );
}

// Grouping quantities uses both the object and the named fields. Source offsets and
// changed values differentiate quotations, but do not define the lasting paragraph.
export function combinedIdentity(parts: string[]) {
  return [...parts].sort().join("/");
}
