import { check, unique } from "./Contracts.js";
import { disposition, uncertain } from "./FactStatus.js";
import type { Observation } from "./Evidence.js";
import type { Analysis, Candidate } from "./Reasoning.js";
import { parsedAmounts, requested } from "./Obligations.js";
import { isSelfCommitment } from "./SelfCommitments.js";

// A short internal text has no delivery target. Do not treat a request to confirm,
// forward, approve or attend as a request to write the document it mentions.
const form =
  /周报|月报|通知|简讯|简报|纪要|通告|公告|快讯|\b(?:weekly report|monthly report|status update|announcement|notice|memo|brief)\b/i;
const compose =
  /撰写|写一|编写|草拟|拟定|拟写|拟一|整理|起草|准备|编制|出一|汇总|制作|写份|拟份|\b(?:draft|write|prepare|compile|summarize)\b/i;
const noDraft =
  /(?:先别|暂不|无需|不用|不必|不要|不得|尚未要求|是否|能否|假如|如果|等到|待确认|例如|示例|\b(?:do not draft|no need to write|if needed|example)\b)/i;
const highImpact =
  /投标|竞标|标书|合同|法律意见|对外|公开发布|投资者|监管披露|财务报表|经营分析|签署|报价|审计报告|解聘|\b(?:contract|legal opinion|public release|investor|financial statement|audit report|rfp|bid)\b/i;

export function writingForm(ask: Observation, wanted?: string) {
  const text = requested(ask);
  if (noDraft.test(text)) return;
  for (const clause of text.split(/[，,。；;！？\n]/)) {
    const writer = compose.exec(clause);
    const name = clause.match(form)?.[0];
    if (name && isSelfCommitment(ask) && /提交|报送/.test(clause) && !/代交|转交|转发/.test(clause))
      return name;
    if (!writer) continue;
    const rest = clause.slice(writer.index + writer[0].length);
    if (name && (form.test(rest.slice(0, 26)) || /(?:请你|由你|负责)/.test(clause.slice(0, writer.index))))
      return wanted ? (form.test(wanted) && text.includes(wanted) ? wanted : undefined) : name;
    // Unknown formats require an explicit request for a short piece of writing.
    if (!wanted && /写|草拟|起草/.test(writer[0])) {
      const short = rest.match(
        /^(?:一?[份则段篇封])?(?:简单|简短|简要|短篇)的?(?:内部)?([\p{Script=Han}]{2,12})$/u
      )?.[1];
      if (short && !/转发|审批|签发|回复|决定|是否|联系人|名单|附件|表格|数据/.test(short)) return short;
    }
  }
}

// Normalize before checking action-specific targets. Evidence must still be
// cited and owner responsibility checked by the ordinary S3 path.
export function preparation(c: Candidate, ask: Observation, hasMaterial = true): Candidate {
  // The model sometimes echoes a schema example. Use the verified assignment
  // for the visible title, without bringing in other sentences from the source.
  if (c.kind === "plan" && c.title === "本人要完成的工作") {
    const { subject, topic } = ask.claim;
    const sentence = requested(ask).trim();
    const action = (subject && sentence.startsWith(subject) ? sentence.slice(subject.length) : sentence)
      .replace(/^[，,：: ]*请(?:您|你)?/, "")
      .replace(/[。；！;!]$/, "")
      .trim();
    const title =
      action.length <= 56 &&
      action.includes(topic) &&
      /^(?:汇总|整理|收集|编制|统筹|准备|分析|编写|设计|制作|核对|起草|撰写)[\p{L}\p{N}、与和 ]+$/u.test(
        action
      )
        ? action
        : topic + "工作方案";
    return { ...c, title };
  }
  if (c.kind === "decision" || c.kind === "plan") return c;
  // S3 and the preview guard validate the narrow purpose separately. A request
  // to prepare a costly report can still justify a low-cost collection message.
  if (
    c.kind === "document" &&
    c.artifact &&
    c.cost === "low" &&
    ["催交", "澄清"].includes(c.artifact.purpose)
  )
    return c;
  const text = requested(ask);
  const writing = writingForm(ask);
  const preparing = c.kind !== "todo" || !!writing || /编制|起草|撰写|编写|制作|准备/.test(text);
  const substantial =
    highImpact.test(text) &&
    (writing || /编制|起草|撰写|编写|制作|准备|生成|出具|设计|整理|分析|拟写|草拟|拟定/.test(text));
  if (preparing && (c.cost === "high" || substantial)) {
    const { artifact, ...rest } = c;
    return { ...rest, kind: "plan", target: 0, cost: "high" };
  }
  // The owner still owes the work even when no report can be grounded.
  // Never turn that gap into a separate request for the owner to fill a form.
  if (!hasMaterial && writing && isSelfCommitment(ask) && (c.kind === "todo" || c.kind === "document"))
    return { ...c, kind: "todo", target: 0 };
  if (writing && (c.kind === "draft" || c.kind === "todo") && !/回信|回复|答复/.test(text)) {
    return { ...c, kind: "document", target: 0 };
  }
  return c;
}

// Reporting instructions constrain the draft. A standalone scope sentence
// cannot count as progress or appear as a result in the finished report.
function reportScope(f: Observation) {
  const s = requested(f).trim();
  return (
    /(?:月报|周报|简报|报告)(?:正文|内容)?(?:中)?(?:只需|仅需|仅|只|应|须|需要)(?:记录|列出|写明|说明|包括|涵盖|反映)/.test(
      s
    ) && !/[0-9]|已(?:经)?(?:完成|通过|核实)|[：:]/.test(s)
  );
}
export function writingFacts(analysis: Analysis, facts: Observation[], at: string) {
  const replaced = new Set(
    analysis.links.filter((l) => l.relation === "correction" || l.relation === "revision").map((l) => l.left)
  );
  return facts.filter(
    (f) =>
      f.original.category !== "sent" &&
      !replaced.has(f.view.id) &&
      !reportScope(f) &&
      ["fact", "decision", "result", "appointment", "change", "correction"].includes(f.claim.kind) &&
      disposition(f, at) === "原文" &&
      !uncertain.test(f.claim.quote)
  );
}

export function writingReady(analysis: Analysis, basis: Observation[], at: string) {
  const keys = new Set(basis.map((f) => f.view.id));
  return (
    !analysis.links.some((l) => l.relation === "conflict" && (keys.has(l.left) || keys.has(l.right))) &&
    writingFacts(analysis, basis, at).length > 0
  );
}

export const writingRules = [
  "审核与重做代价高、关键结论不稳或必须由本人定范围的材料，先做 plan，不生成试制成品。明确、已有事实且容易逐项复核时才生成文稿。",
  "明确交给本人起草一份简短的周报、月报或通知，且有可引用的进展或已定事项，用 document（cost=low、target=0），refs 包含原请求及相关进展。不能拿写作请求本身当作进展。没有材料时写明缺口，不建催问任务。",
].join("\n");

export const planRules = [
  "plan 在 body 只写四行。每行由固定标签、全角空格、简洁内容组成。依次为「目标」「路径」「需决定」「风险」，不加编号，合计不超过 640 字。",
  "路径说明如何用现有材料推进，需决定只列会影响结果的关键取舍。没有需拍板内容时写明暂无。风险指出具体缺口或错误后果。不可编写完整成品、试制稿或空模板，不得断言尚未作出的决定。",
].join("\n");

// A department count and a file count do not imply how many departments
// submitted. Keep source units attached to quantities in proposed work as well.
export function planQuantities(facts: Observation[], decisions: string[]) {
  return unique(
    [...facts.map((f) => f.claim.quote), ...decisions].flatMap(parsedAmounts).map((n) => n.amount + n.unit)
  );
}

export function checkPlanQuantities(body: string, allowed: string[]) {
  for (const n of parsedAmounts(body)) {
    check(allowed.includes(n.amount + n.unit), "方案须保留材料中的数量和单位，不可换算或推算缺口");
  }
}

export function concisePlan(body: string) {
  const rawRows = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const labels = ["目标", "路径", "需决定", "风险"];
  const labelPattern =
    /^(?:[-*•]|\d+[.、)]\s*)?(?:\*\*)?(目标|路径|需决定|待决定|待决策|待确认|关键决策|风险)(?:\*\*)?(?:[\s：:]+(?:\*\*)?(.*))?$/u;
  const merged: Array<{ rawLabel: string; text: string }> = [];
  for (const line of rawRows) {
    const m = line.match(labelPattern);
    if (m) {
      merged.push({ rawLabel: m[1], text: (m[2] ?? "").replace(/\*\*$/, "").trim() });
    } else if (merged.length > 0) {
      const prev = merged[merged.length - 1];
      const sep = !prev.text ? "" : /[。；;，,：:！!]$/.test(prev.text) ? "" : "；";
      prev.text = (prev.text + sep + line.replace(/^[-*•]\s*/, "").trim()).trim();
    } else {
      merged.push({ rawLabel: "", text: line });
    }
  }
  check(
    body.length <= 640 && merged.length === labels.length,
    "方案只需目标、路径、需决定、风险四行，合计不超过 640 字"
  );
  return merged
    .map((entry, i) => {
      const label = i === 2 && /决定|决策|确认/.test(entry.rawLabel) ? labels[i] : entry.rawLabel;
      const text = entry.text.trim();
      check(
        label === labels[i] && text && !/^(?:待填|略|待补充|\.{2,}|…+)$/.test(text),
        "方案请依次写目标、路径、需决定、风险四行，每行要有具体内容"
      );
      return label + "　" + text;
    })
    .join("\n");
}

export const documentRules = [
  "document 在 body 给出一份简短、可以直接审阅的文字。首行是含周报、月报或通知的标题，下面是可引用的本期进展、已定通知内容或实际结果，不超过 1200 字。",
  "保留关键结果、对应对象、数字、单位、时间、地点和否定词。逐句对应 materials，尽量用原句。禁止重复写作要求、虚构成果、增加计划或承诺、暴露内部规则、添加署名、外部联系方式和占位符。before 和 after 均为空。",
].join("\n");

// A parsed quantity and unit cannot distinguish "passed" from "not passed".
// Keep explicit outcomes bound to their clause, including pending work. Avoid
// applying this to manually edited text or trying to infer new facts from prose.
function outcomes(text: string) {
  const words =
    /(?:通过|完成|合格|达标|达成|获批|批准|签发|交付|上线|验收|完毕|发布|签署|上报|上传|提交|复核|核准|交接|结项)/g;
  return text
    .normalize("NFKC")
    .split(/[,。;!?\n]|另有|另外|其中/)
    .flatMap((clause) => {
      const numbers = parsedAmounts(clause).map((n) => n.amount + n.unit);
      return Array.from(clause.matchAll(words), (match) => {
        const prefix = clause.slice(0, match.index).replace(/\s+/g, "");
        const sign =
          /(?:没有|没能|未能|尚未|仍未|未|不|还没|没有全部|未全部|未能全部|无法)(?:正式|顺利|全部|如期|最终)?$/.test(
            prefix
          )
            ? "negative"
            : /(?:待|拟|将|计划|准备|预计|预期|需要|仍需|须|尚需|还需|正在)(?:进行)?$/.test(prefix)
              ? "pending"
              : "stated";
        return { word: match[0], sign, numbers };
      });
    });
}

function checkResults(wording: string, text: string) {
  const source = outcomes(wording);
  const output = outcomes(text);
  function supported(item: (typeof source)[number], alternatives: typeof source) {
    return alternatives.some(
      (a) =>
        a.word === item.word &&
        a.sign === item.sign &&
        item.numbers.every((number) => a.numbers.includes(number))
    );
  }
  check(
    output.every((o) => supported(o, source)) && source.every((o) => supported(o, output)),
    "核对原文中的结果、否定词、对应数量和待处理状态"
  );
  for (const modifier of text.match(
    /取消|延期|推迟|提前至|改至|改为|暂停|作废|不再|停止|禁止|不得|无需|不用/g
  ) ?? []) {
    check(wording.includes(modifier), "文稿不能自行取消或更改原安排");
  }
}

export function checkDocument(body: string, ask: Observation, facts: Observation[], wanted?: string) {
  const form = writingForm(ask, wanted);
  const [heading, ...lines] = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  check(
    form && heading.includes(form) && heading.length <= 100 && body.length <= 1200 && lines.length > 0,
    "短文稿需要单独的标题行、正文和明确的本期材料"
  );
  check(
    !/@|https?:|待填|请填写|请补充|\{\{|\[.*\]|我(?:们)?[将会]|保证|承诺|代为发送|已为您/.test(body),
    "文稿不能带占位符、联系方式或新承诺"
  );
  const text = lines.join("\n");
  const values = unique(facts.map((f) => f.claim.value));
  check(values.length && values.some((v) => v.length >= 2 && text.includes(v)), "文稿须体现可核对的本期事实");
  const wording = unique(facts.map((f) => requested(f))).join("\n");
  // For notices the day and venue can come from different selected claims.
  // Repeating just one of them cannot ground the other.
  if (form !== "周报" && form !== "月报") {
    const normalize = (s: string) =>
      s
        .normalize("NFKC")
        .replace(/\s+/g, "")
        .replace(/[。；;,.，]+$/, "");
    for (const value of values.map(normalize)) {
      if (value.length >= 2 && value.length <= 60 && normalize(wording).includes(value))
        check(normalize(text).includes(value), "通知缺少已选定的时间、地点或具体内容，请沿用材料中的原话");
    }
  }
  checkResults(wording, text);
  const amounts = (s: string) => new Set(parsedAmounts(s).map((n) => n.amount + n.unit));
  const quantities = amounts(wording),
    shown = amounts(text);
  check(
    [...quantities].every((v) => shown.has(v)) && [...amounts(body)].every((v) => quantities.has(v)),
    "保留选定进展中的关键数量与原单位，不得增加其他数值"
  );
  check(!/已(?:经)?(?:发送|通知|转发|代为|为您)|确认发送|发给|发送完毕/.test(body), "文稿不能声称已经执行");
  for (const phrase of body.match(
    /(?:已(?:经)?|顺利|全部)(?:完成|发布|通过|提交|上报|上传|发出|验收|批准|签发|签署|交付|上线|获批)/g
  ) ?? []) {
    check(wording.includes(phrase), "不能把未核实的结果写成完成");
  }
}
