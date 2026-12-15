import { check } from "./Contracts.js";
import type { Observation } from "./Evidence.js";
import type { Context } from "./Reasoning.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

/** Only the exact, dated, attributed sentence is historical. Nothing from the
 * excerpt enters the current fact list, arithmetic, deadline or draft support. */
export function currentText(ctx: Context, text: string, selected: Observation[], allowCitation = true) {
  const review = ctx.historyCheck;
  if (!review) return text;
  const ref = review.reference;
  if (ref && text.includes(ref.quote)) {
    check(
      allowCitation && selected.includes(ctx.matter.facts[review.fact - 1]) && text.includes(ref.citation),
      "引用历史原件须保留原期次、原句和本次核对问题"
    );
    text = text.replace(ref.citation, "历史记录");
    check(!text.includes(ref.quote), "不能把历史内容作为本期事实");
  }
  for (const clause of text.split(/[，。；！？\n]/)) {
    if (
      includesAnyTerm(clause, [
        "尚未",
        "无法确认",
        "不能",
        "不代表",
        "并未",
        "是否",
        "能否",
        "未必",
        "不足以",
        "待核",
        "没有",
        "需要确认",
        "不应",
        "不得",
      ])
    )
      continue;
    check(
      !/(?:本期|本次|本批|当前|据此|因此|所以|本轮).{0,12}(?:已(?:经)?(?:获|经)?(?:批准|审批|核准|授权|通过|同意)|可(?:以)?(?:直接)?(?:沿用|执行|照办|套用)|仍然?有效)|(?:此前|上期|上次|旧|历史).{0,16}(?:仍然?适用|自动生效|继续有效|可以直接沿用|适用于本期)/.test(
        clause
      ),
      "历史原件不能证明本期已获批准或可以沿用"
    );
  }
  return text;
}
