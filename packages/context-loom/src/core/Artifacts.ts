import { z } from "zod";
import { check, key, unique } from "./Contracts.js";
import type { Observation } from "./Evidence.js";
import { replyRequest, requested } from "./Obligations.js";
import { isSelfCommitment } from "./SelfCommitments.js";
import { revisedDeadline } from "./RevisedDeadlines.js";
import type { Analysis, Candidate, Context } from "./Reasoning.js";
import { writingForm } from "./Writing.js";
import { gapProgress, returnedMaterial, type Progress } from "./ArtifactStatus.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

// A focus is a quoted audience or deliverable. It is deliberately independent
// of target, which is reserved for a host-verified file or original mail.
export const artifactSchema = z.strictObject({
  purpose: z.enum(["催交", "澄清", "方案", "周报", "月报", "通知"]),
  focus: z.string().trim().min(2).max(48),
  fact: z.number().int().positive(),
});
type Artifact = z.infer<typeof artifactSchema>;
export const isMessage = (a?: Artifact) => a?.purpose === "催交" || a?.purpose === "澄清";
export const artifactRules = [
  "outputs 是可供选择的附属成果，仅适用于列表中的 request。同一责任可以准备多份不同成果，只算一条待办。不要增加请本人审阅、检查进度等任务。",
  "汇总工作需要分析时先给一个 plan。另为仍缺材料的各对象分别准备一份催交消息，为口径不明的对象准备一份澄清邮件。只对有明确依据、本人需协调的对象准备，已完成、冲突或不确定时略过。",
  "与本人分工同一组织、期次和主题的提交进度可以用来询问进展。不要从缺口推算部门总数或名单，不能断言对方逾期。",
  "每个附属成果单独列入 actions。逐字复制对应的 artifact 对象，request 沿用同一编号，refs 只选该请求和该成果实际用到的依据，含 artifact.fact。target 必须为 0，options 为空。只供审阅，不绑定发送地址。",
  "催交、澄清和短文稿用 kind=document、cost=low，方案用 kind=plan。普通单份方案或原邮件直接回复仍按原规则，不加 artifact。不能把一件事按不同措辞重复列出。",
].join("\n");

const unsafe =
  /无需|不必|不用|无须|不再|请勿|暂停|不得|不要|禁止|如(?:果|有)|假设|也许|能否|是否|可能|猜测|据说|听说|传闻|示例|草案|假如|尚不确定|[?？]/;
const missing = /(?:尚未|仍未|未|还没|没有)(?:按时|按期)?(?:上报|报送|提交|补交|交齐|交付|交|填报|反馈)/;
const clarify = /(?:需(?:要)?|须|有待|待|仍待)(?:重新|进一步|再次)?(?:核实|核对|明确|澄清|确认)/;
const resolved =
  /(?:已(?:经)?|现已)(?:按时|按期|补充|重新)?(?:上报|报送|提交|交齐|交付|交|填报|反馈|补交|完成|确认|澄清|核对)|(?:提交|上报|填报|确认|澄清)(?:完毕|完成|成功|了)|不再需要|无须|不用|无需|取消/;
const ORGANIZING_TERMS = [
  "汇总",
  "统筹",
  "收集",
  "协调",
  "催交",
  "跟进",
  "催办",
  "汇集",
  "整理各",
  "核齐",
  "汇编",
] as const;
const unit =
  /^(?:[\p{L}\p{N}]{1,22}(?:部门|部|中心|团队|分公司|小组|大区|研究院|事业部|办公室|处|科|组)|[A-Za-z][A-Za-z0-9 &_-]{1,36}(?:Team|Dept|Department|Group|Center|Division|Office|Unit|Squad|Org|Ops|Engineering|Finance|Legal|Marketing|Sales|HR))$/iu;

function stale(analysis: Analysis, f: Observation) {
  return analysis.links.some(
    (l) =>
      (l.relation === "conflict" && (l.left === f.view.id || l.right === f.view.id)) ||
      (["revision", "correction"].includes(l.relation) && l.left === f.view.id)
  );
}
function sameScope(a: Observation, b: Observation) {
  return (
    a.original.domain === b.original.domain &&
    a.claim.topic === b.claim.topic &&
    a.claim.period === b.claim.period &&
    a.claim.group === b.claim.group
  );
}

// Read the owner's direction and explicit assignments before offering a slot
// to the model. Restrictions on one audience must not cancel unrelated drafts.
function held(
  ctx: Context,
  analysis: Analysis,
  ask: Observation,
  focus: string,
  purpose: Artifact["purpose"]
) {
  const others = ctx.matter.facts.filter(
    (f) => sameScope(f, ask) && !stale(analysis, f) && f.original.category !== "sent"
  );
  const names = unique(others.map((f) => f.claim.subject).filter((v) => unit.test(v)));
  const applicable = (line: string) => {
    if (
      line.startsWith(focus) &&
      includesAnyTerm(line, ["无需", "无须", "不用", "不再需要", "取消"]) &&
      (purpose === "催交"
        ? includesAnyTerm(line, ["提交", "补交", "报送", "上报", "填报"])
        : includesAnyTerm(line, ["澄清", "核对", "确认"]))
    )
      return true;
    if (!line.includes(focus) && names.some((name) => line.includes(name))) return false;
    const collection = includesAnyTerm(line, ["催", "跟进", "收集", "追交"]);
    const question = includesAnyTerm(line, ["澄清", "核对", "询问", "确认"]);
    if (collection !== question && collection !== (purpose === "催交")) return false;
    return (
      collection ||
      question ||
      /联系|打扰|发信|沟通|准备(?:草稿|消息)|本轮不含|不在.{0,6}范围|不纳入|排除/.test(line)
    );
  };
  const blocked =
    /(?:取消|暂停|不(?:再|必|得|要|用|许|准|宜|需要|含|在|纳入)|先别|暂缓|暂不|请勿|无需|无须|禁止|排除|移交|交由|另有专人)|由.{1,12}(?:负责|跟进)/;
  const directions = [ctx.me.rules, ...ctx.notes, ...ctx.decisions, ...others.map(requested)];
  // Preserve e.g. "物流部，不要催" while separating two named audiences.
  const clauses = (text: string) =>
    text.split(/[。；;！\n]/).flatMap((sentence) => {
      const parts: string[] = [];
      for (const part of sentence.split(/[，,]/)) {
        if (!parts.length || names.some((name) => part.trim().startsWith(name))) parts.push(part.trim());
        else parts[parts.length - 1] += "，" + part;
      }
      return parts;
    });
  return (
    directions.some((text) => clauses(text).some((line) => applicable(line) && blocked.test(line))) ||
    others.some(
      (o) =>
        o.claim.kind === "request" &&
        o.claim.subject &&
        o.claim.subject !== ctx.me.name &&
        o !== ask &&
        applicable(requested(o)) &&
        includesAnyTerm(requested(o), ["催交", "催办", "追交", "联系", "询问"])
    )
  );
}

// Keep the clause containing the named gap and any unnamed continuation.
// Never feed a sibling department's status to the writer of a reminder.
export function messageProof(f: Observation) {
  const text = requested(f),
    focus = f.claim.subject.trim();
  const parts = text.split(/[，,]/);
  const index = parts.findIndex((part) => part.includes(focus));
  if (
    index < 0 ||
    includesAnyTerm(parts.slice(0, index).join("，"), [
      "如果",
      "假如",
      "假设",
      "请确认",
      "听说",
      "据说",
      "传闻",
      "猜测",
    ])
  )
    return "";
  const first = parts[index].trim();
  if (
    !first.startsWith(focus) &&
    ![f.claim.topic, f.claim.period, f.claim.group].some(
      (prefix) => prefix && first.startsWith(prefix + focus)
    )
  )
    return "";
  const suffix = first.slice(first.indexOf(focus) + focus.length);
  if (/^(?:的)?(?:负责人|同事|员工|经理|主管|主任|[\p{Script=Han}]{2,4}(?:先生|女士|老师))/u.test(suffix))
    return "";
  const result = [first];
  for (const part of parts.slice(index + 1)) {
    if (
      /^[\p{L}\p{N}]{1,22}?(?:部门|部|中心|团队|分公司|小组|大区|研究院|事业部|办公室|处|科|组)/u.test(
        part.trim()
      )
    )
      break;
    result.push(part);
  }
  return result.join("，");
}

function messageState(ctx: Context, analysis: Analysis, ask: Observation) {
  const text = requested(ask);
  const progress: Array<Progress & { fact: number }> = [];
  const slots: Artifact[] = [];
  if (!includesAnyTerm(text, ORGANIZING_TERMS) || unsafe.test(text)) return { slots, progress };
  if (stale(analysis, ask)) {
    // An amended due date does not revoke the assignment to collect material.
    const change = revisedDeadline(ctx, analysis, ask);
    if (
      !change?.due ||
      stale(
        {
          ...analysis,
          links: analysis.links.filter(
            (l) =>
              l.relation !== "revision" ||
              !change.refs.some((n) => ctx.matter.facts[n - 1].view.id === l.right)
          ),
        },
        ask
      )
    )
      return { slots, progress };
  }
  const facts = ctx.matter.facts;
  const messages = new Map<string, Artifact>();
  const relevant = (f: Observation) =>
    sameScope(f, ask) && (!analysis.separate || f.original.id === ask.original.id);
  const others = facts.filter((f) => relevant(f) && !stale(analysis, f) && f.original.category !== "sent");
  for (const [i, f] of facts.entries()) {
    if (
      !relevant(f) ||
      f.original.category === "sent" ||
      !(Date.parse(f.original.when) <= Date.parse(ctx.at))
    )
      continue;
    const focus = f.claim.subject.trim();
    if (
      !unit.test(focus) ||
      f.original.text.slice(f.claim.start, f.claim.end) !== f.claim.quote ||
      /^(?:本|各|有关|相关|多个|某|所有|其他|其他各|部分|全体|若干|多个业务|\d+个)部门$/.test(focus)
    )
      continue;
    const reopen = returnedMaterial(ctx, f, focus) === "reopen";
    if (!reopen && !["fact", "open", "change", "correction"].includes(f.claim.kind)) continue;
    const statement = messageProof(f);
    if (unsafe.test(statement) || resolved.test(statement)) continue;
    const purpose = reopen || missing.test(statement) ? "催交" : clarify.test(statement) ? "澄清" : undefined;
    if (!purpose) continue;
    const id = key(focus, purpose);
    const prior = messages.get(id);
    if (!prior || Date.parse(facts[prior.fact - 1].original.when) < Date.parse(f.original.when))
      messages.set(id, { focus, purpose, fact: i + 1 });
  }
  for (const artifact of messages.values()) {
    const { fact, focus, purpose } = artifact;
    const gap = facts[fact - 1];
    if (purpose !== "催交" && purpose !== "澄清") continue;
    const change = gapProgress(ctx, ask, gap, focus, purpose, others);
    if (change) progress.push({ ...change, fact });
    else if (!stale(analysis, gap) && !held(ctx, analysis, ask, focus, purpose)) slots.push(artifact);
  }
  return { slots, progress };
}

function messageSlots(ctx: Context, analysis: Analysis, ask: Observation) {
  return messageState(ctx, analysis, ask).slots;
}

export function collectionProgress(ctx: Context, analysis: Analysis, ask: Observation) {
  return messageState(ctx, analysis, ask).progress;
}

function parts(ask: Observation, request: number): Artifact[] {
  const text = requested(ask);
  if (
    unsafe.test(text) ||
    !includesAnyTerm(text, ["编制", "起草", "准备", "制作", "撰写", "设计", "编写", "拟定", "负责", "整理"])
  )
    return [];
  // "Prepare X, which needs Y and a cost estimate" describes one output.
  // Only a literal enumeration of independent deliverables opens more slots.
  const listed = Array.from(
    text.matchAll(
      /投标文件|竞标材料|标书|合同|经营分析报告|财务报表|审计报告|法律意见书|实施方案|预算方案|执行方案|周报|月报|通知/g
    )
  );
  if (
    listed.length < 2 ||
    !listed.slice(1).every((next, i) => {
      const prev = listed[i];
      return /^(?:、|以及|和|及|与|并)(?:另行|单独|分别)?(?:编制|起草|准备|制作|撰写|设计|编写|拟定|整理)?(?:一份)?$/.test(
        text.slice(prev.index + prev[0].length, next.index).trim()
      );
    })
  )
    return [];
  const forms = (["周报", "月报", "通知"] as const).filter((form) => writingForm(ask, form));
  const reports: Artifact[] = forms.map((form) => ({ purpose: form, focus: form, fact: request }));
  const plans = unique(listed.map((m) => m[0]).filter((name) => !/^(周报|月报|通知)$/.test(name)));
  for (const focus of plans) reports.push({ purpose: "方案", focus, fact: request });
  return reports.length > 1 ? reports : [];
}

export function artifactSlots(ctx: Context, analysis: Analysis, request: number) {
  const ask = ctx.matter.facts[request - 1];
  return [...messageSlots(ctx, analysis, ask), ...parts(ask, request)].map((artifact) => ({
    request,
    artifact,
  }));
}

// One identified collection with a few explicit gaps needs one judgment.
// The model selects evidence numbers, never addresses or independent actions.
export const coordinationRules = [
  "S3 判断。核实 myRequests 中本人收到的分工是否仍需办理，检查后续办结、撤回、角色转移、本人规则和反证。",
  '只返回 {"conclusion":"当前判断","refs":[1],"reasons":[],"actions":[],"messageFacts":[]}。结论简洁，refs 覆盖依据。不要另算数量、推断完成、逾期或作出承诺。',
  "判断、理由、标题和风险只写工作分工、缺口和影响，不要写事实序号、统计数量、日期或差额。各部门的核验、提交状态分别陈述，两种状态不能相减。原始数值已保存在文档中。",
  "没有本人责任、已解决或仅等待时 actions 和 messageFacts 均为空，在 reasons 说明原因。若汇总需分析或返工成本高，actions 只放一条 plan，refs 含本人请求、关键数据和实际缺口。不得直接生成成品。",
  '{"kind":"plan","title":"本人要完成的工作","why":"为何需要及影响","request":1,"refs":[1],"target":0,"due":"","priority":"high","cost":"high","risk":"","options":[]}',
  "request 填 myRequests 中的实际编号。优先级选 critical、high、normal 或 low。due 只填请求明示的期限。risk 只标可能泄密的内容和披露范围。",
  "逐条核对 outputs 中的对象，确需本人协调时，将仍缺材料或口径待澄清的 artifact.fact 编号放入 messageFacts。分工不明、已处理、存在冲突或无需联系的对象略过。不要另写这些消息的 actions。不绑定目标，不签发。",
].join("\n");

export function coordinatedSlots(ctx: Context, ask: Observation, slots: Artifact[]) {
  const { facts, topic, group, period } = ctx.matter;
  const pinned = (f: Observation) =>
    ctx.documentRefs?.some((r) => r.revision > 0 && r.digest && r.anchor && r.refs.includes(f.view.id));
  if (
    !group ||
    !period ||
    !topic ||
    group !== ask.claim.group ||
    period !== ask.claim.period ||
    topic !== ask.claim.topic ||
    !pinned(ask) ||
    isSelfCommitment(ask) ||
    replyRequest(ask) ||
    !requested(ask).includes(topic) ||
    !requested(ask).includes(ask.claim.subject) ||
    slots.length > 4 ||
    !/(?:汇总|统筹|收集|协调|汇集|核齐|汇编)/.test(requested(ask))
  )
    return [];
  return slots.filter((artifact) => {
    const { fact, focus } = artifact;
    const gap = facts[fact - 1],
      text = messageProof(gap);
    return (
      isMessage(artifact) &&
      pinned(gap) &&
      text.includes(topic) &&
      text.trim().startsWith(focus) &&
      !slots.some((s) => s !== artifact && s.focus === focus)
    );
  });
}

// A model can correctly identify the assignment but stop after the plan.
// Complete only a small, unequivocal set from the committed paragraphs. This
// never creates an assignment, an address, a deadline or permission to send.
export function supplementalMessages(ctx: Context, analysis: Analysis, candidates: Candidate[]) {
  const additions: Candidate[] = [];
  const [plan, ...more] = candidates.filter((c) => c.kind === "plan");
  if (
    !plan ||
    more.length ||
    plan.artifact ||
    plan.priority === "low" ||
    candidates.some((c) => c.request !== plan.request || (c !== plan && !isMessage(c.artifact)))
  )
    return additions;
  const { facts } = ctx.matter;
  const ask = facts[plan.request - 1];
  for (const artifact of coordinatedSlots(ctx, ask, messageSlots(ctx, analysis, ask))) {
    const { fact, focus, purpose } = artifact;
    if (
      (!plan.refs.includes(fact) && !analysis.support.includes(facts[fact - 1].view.id)) ||
      candidates.some((c) => c.artifact?.focus === focus)
    )
      continue;
    additions.push({
      kind: "document",
      title: focus + " · " + purpose,
      request: plan.request,
      why:
        purpose === "催交"
          ? "汇总所需材料仍有缺口，可先询问提交进度。"
          : "为避免汇总后返工，需要先核对口径。",
      target: 0,
      refs: [plan.request, fact],
      priority: plan.priority,
      cost: "low",
      due: "",
      risk: "",
      options: [],
      artifact,
    });
  }
  return additions;
}

// Some models name the exact message in the title and cite both facts but
// omit the optional structured descriptor. Never guess or correct one if
// supplied, and never infer a recipient or a destination.
export function completeDescriptor(
  ctx: Context,
  analysis: Analysis,
  c: Candidate,
  actions: Candidate[]
): Candidate {
  if (
    c.artifact ||
    c.kind !== "document" ||
    c.cost !== "low" ||
    c.target ||
    c.options.length ||
    c.priority === "low" ||
    c.refs.length !== 2 ||
    !c.refs.includes(c.request) ||
    /抄送|群发|转发|代发|发送|发给|周报|月报|通知|[@：:]/.test(c.title) ||
    actions.filter(
      (other) =>
        other.kind === "plan" &&
        !other.artifact &&
        other.request === c.request &&
        other.priority !== "low" &&
        other.target === 0
    ).length !== 1
  )
    return c;
  const facts = ctx.matter.facts,
    ask = facts[c.request - 1];
  if (
    !ask ||
    isSelfCommitment(ask) ||
    replyRequest(ask) ||
    !ask.claim.period ||
    !ask.claim.group ||
    !c.refs.every((n) => ctx.documentRefs?.some((r) => r.refs.includes(facts[n - 1]?.view.id)))
  )
    return c;
  const matches = messageSlots(ctx, analysis, ask).filter(
    (a) =>
      c.refs.includes(a.fact) &&
      c.title.includes(a.focus) &&
      c.title.includes(a.purpose) &&
      !c.title.includes(a.purpose === "催交" ? "澄清" : "催交") &&
      !facts.some(
        (f) =>
          f.claim.subject &&
          unit.test(f.claim.subject) &&
          f.claim.subject !== a.focus &&
          c.title.includes(f.claim.subject)
      )
  );
  return matches.length === 1 ? { ...c, artifact: matches[0] } : c;
}

export function acceptsArtifact(ctx: Context, analysis: Analysis, c: Candidate) {
  const a = c.artifact;
  if (!a) return true;
  if (
    c.target ||
    c.options.length ||
    !c.refs.includes(a.fact) ||
    (a.purpose === "方案" ? c.kind !== "plan" : c.kind !== "document" || c.cost !== "low")
  )
    return false;
  return artifactSlots(ctx, analysis, c.request).some(
    ({ artifact: b }) => b.focus === a.focus && b.purpose === a.purpose && b.fact === a.fact
  );
}

export function artifactTitle(c: Candidate) {
  const a = c.artifact;
  if (!a) return c.title;
  if (a.purpose === "催交") return a.focus + " · 催交消息草稿";
  if (a.purpose === "澄清") return a.focus + " · 澄清邮件草稿";
  return c.title.includes(a.focus) ? c.title : a.focus + " · " + c.title;
}

export const messageRules = [
  "只写供本人审阅的一小段消息，开头使用给定部门名称。催交只礼貌请求提交该事项的材料，澄清只礼貌询问需要核对的口径。包含原样的 subject。",
  "催交用“请提交”提出请求。澄清时用“请确认”或“请问”，只问引文中要核对的内容，保留其中的口径名称。",
  "不能提到其他部门、统计数量、未核实的期限、惩罚后果、内部规则、个人姓名、联系方式、格式占位符或已经完成的动作。不要增加承诺。before 和 after 均为空。",
].join("\n");

export function checkMessage(ctx: Context, body: string, a: Artifact) {
  const topic = ctx.matter.topic;
  check(
    isMessage(a) && body.length <= 360 && body.startsWith(a.focus) && body.includes(topic),
    "草稿须针对所引部门和同一工作，保留原文主题"
  );
  const text = body.slice(a.focus.length).replaceAll(topic, "");
  check(
    !/@|https?:|[【[{<]|待填|请填写|我(?:们)?[将会]|保证|承诺|代为发送|已(?:经)?(?:通知|发送|发给|确认|完成|提交|上报|催促|澄清)|未交|尚未|逾期|追责|考核|务必|处罚|转发|抄送|保密|敏感|禁止|内部规则|\d|今天|明[日天]|后天|下周|本周|月底|周[一二三四五六日天]|(?:上午|下午|晚上)|点前|截止/.test(
      text
    ) &&
      !includesAnyTerm(text, [
        "发给",
        "发到",
        "发至",
        "发送",
        "转交",
        "转达",
        "实名",
        "私信",
        "薪酬",
        "身份证",
        "银行",
        "地址",
        "电话",
        "名单",
        "联系方式",
        "附件",
        "密码",
        "口令",
        "单独联系",
        "另请",
        "另外",
        "并请",
        "审批",
        "签发",
        "盖章",
        "付款",
        "转账",
        "汇款",
        "授权",
        "下单",
        "签约",
        "合同签署",
        "准予",
        "代办",
      ]),
    "草稿不能添加披露规则、期限、数量、联系方式、承诺或处理结果"
  );
  // S1 can split an adjustment into a department and a metric from the
  // same sentence. A quoted metric is not an addressee. Keep the name and
  // organization checks for every other subject, including the owner.
  const proof = requested(ctx.matter.facts[a.fact - 1]);
  const metric =
    /^(?:(?:统计|编制|核算|汇总|计算|取数|报送|填报|核验|数据|预算|费用)?口径|预算数据|年度预算|统计范围|统计周期)$/;
  check(
    !ctx.matter.facts.some((f) => {
      const name = f.claim.subject;
      return (
        name &&
        name !== a.focus &&
        name.length >= 2 &&
        text.includes(name) &&
        !(metric.test(name) && proof.includes(name) && f.claim.kind !== "request")
      );
    }) &&
      (!ctx.me.name || !body.includes(ctx.me.name)) &&
      !/[\p{L}]{1,16}(?:部门|部|中心|团队|大区|分公司|事业部|研究院|小组|办公室|处|科|组)(?:[，。！：:、]|同事|负责)/u.test(
        text
      ),
    "草稿混入其他收件对象"
  );
  const collection = /(?:请|麻烦|烦劳).{0,36}(?:提交|报送|上报|补交|填报|提供)/.test(body);
  const question =
    /(?:请|麻烦|烦劳|能否).{0,36}(?:核实|核对|澄清|明确|确认|说明|告知|指明|解释)|请问|请教|如何|哪(?:一|种|个|项|版)|以何为准/.test(
      body
    );
  check(
    a.purpose === "催交"
      ? collection
      : question &&
          (!proof.includes("口径") || body.includes("口径")) &&
          !includesAnyTerm(text, ["提交", "报送", "上报", "补交", "填报"]),
    "草稿用途与对应部门的实际缺口不一致"
  );
}
