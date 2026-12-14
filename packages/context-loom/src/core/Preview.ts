import { orderCandidates } from "./DutyTiming.js";
import {
  checkDocument,
  checkPlanQuantities,
  planQuantities,
  concisePlan,
  documentRules,
  planRules,
  preparation,
  writingFacts,
  writingForm,
  writingReady,
} from "./Writing.js";
import {
  acceptsArtifact,
  collectionProgress,
  messageProof,
  artifactTitle,
  checkMessage,
  isMessage,
  messageRules,
} from "./Artifacts.js";
import { checkPlanProgress, progressRules } from "./ArtifactStatus.js";
import { checkCurrentDate, revisedDeadline } from "./RevisedDeadlines.js";
import { allowedCommitmentResult, taskIdentity } from "./DutyIdentity.js";
import {
  headingDepth,
  isContentPatchRequest,
  isFormatPatchRequest,
  requestedHeading,
} from "./HeadingChange.js";
import { z } from "zod";
import { disclosure } from "./Disclosure.js";
import type { CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { check, key, unique } from "./Contracts.js";
import {
  authorityFor,
  canDispatchPluginReply,
  decisionsFor,
  lacksBasis,
  obligation,
  parsedAmounts,
  requested,
  resolvedByAuthority,
  withoutAmounts,
} from "./Obligations.js";
import { prompt, type Observation } from "./Evidence.js";
import {
  type Analysis,
  type Candidate,
  type Context,
  type Judgment,
  cited,
  fact,
  grounded,
  supports,
} from "./Reasoning.js";

export interface Intent {
  candidate: Candidate;
  proposal: CoreProposal;
  target?: Observation;
}
export function prioritize(ctx: Context, analysis: Analysis, judgment: Judgment, busy = false): Intent[] {
  const taken = new Set<string>();
  const intents: Intent[] = [];
  const ordered = orderCandidates(
    ctx,
    judgment.candidates.filter(
      (c) =>
        c.priority !== "low" &&
        allowedCommitmentResult(fact(ctx.matter, c.request), c.kind, c.target, c.artifact)
    )
  );
  const { matter: m } = ctx;
  const deferred = new Set(
    ordered
      .filter((c) => busy && c.priority === "normal" && !c.due && c.kind === "plan")
      .map((c) => c.request)
  );
  const decisions = new Set(
    ordered.filter((a) => a.kind === "decision").map((a) => taskIdentity(ctx, fact(m, a.request)))
  );
  for (const candidate of ordered) {
    const request = fact(m, candidate.request);
    if (!acceptsArtifact(ctx, analysis, candidate)) continue;
    const a = candidate.artifact;
    // Other audience facts and broad summaries are not inputs to an individual
    // message. Trim over-citation before generating either the preview or seal.
    const change = a && isMessage(a) ? revisedDeadline(ctx, analysis, request) : undefined;
    const c = preparation(
      a && isMessage(a)
        ? {
            ...candidate,
            due: change?.due ?? candidate.due,
            refs: unique([candidate.request, a.fact, ...(change?.refs ?? [])]),
          }
        : candidate,
      request,
      writingReady(analysis, cited(m, candidate.refs), ctx.at)
    );
    const { kind } = c;
    if (
      c.priority === "low" ||
      (deferred.has(c.request) && c.priority === "normal" && !c.due && (kind === "plan" || isMessage(a)))
    )
      continue;
    if (
      kind === "document" &&
      !isMessage(a) &&
      (!writingForm(request, a?.purpose) || !writingReady(analysis, cited(m, c.refs), ctx.at))
    )
      continue;
    const target = (kind === "patch" || kind === "draft") && c.target ? fact(m, c.target) : undefined;
    const requestId = obligation(request);
    const taskId = taskIdentity(ctx, request);
    if (kind !== "decision" && decisions.has(taskId)) continue;
    if (kind === "draft" && lacksBasis(ctx, request, cited(m, c.refs))) continue;
    if (
      kind === "draft" &&
      !resolvedByAuthority(ctx, request) &&
      (/[?？]|是否/.test(requested(request)) ||
        (analysis.unknowns.length &&
          m.facts.some((f) => f.claim.kind === "open" && f.original.id === request.original.id)))
    )
      continue;
    const slot = a ? key(taskId, a.purpose, a.focus) : taskId;
    if (taken.has(slot)) continue;
    taken.add(slot);
    const id = a
      ? key(m.id, kind, requestId, "artifact", a.purpose, a.focus)
      : key(m.id, kind, requestId, target?.original.origin);
    const refs = unique([...c.refs, ...(c.target ? [c.target] : [])]).map((i) => fact(m, i).view.id);
    if (kind === "draft" && !decisionsFor(ctx, request).length) {
      const ruling = authorityFor(ctx, request);
      if (ruling && analysis.separate && ruling.original.id !== request.original.id) continue;
      if (ruling && !refs.includes(ruling.view.id)) refs.push(ruling.view.id);
    }
    const label = target
      ? kind === "draft"
        ? (canDispatchPluginReply(target.original)
            ? target.original.dispatch!.targetLabel?.trim() || target.original.locator
            : target.original.actor) +
          " · " +
          target.original.title +
          " · " +
          target.original.locator
        : target.original.locator
      : "";
    const material = [
      m.topic,
      c.title,
      c.why,
      ...c.options.flatMap((o) => [o.text, o.impact]),
      ...m.facts.filter((f) => refs.includes(f.view.id)).flatMap((f) => [f.claim.quote, f.original.title]),
    ].join("\n");
    const risk = c.risk.trim() || disclosure(material, ctx.me.rules, kind !== "patch");
    // A handover restricts routine work. It is not proof of a separate
    // decision. A locally authored commitment must cite its exact paragraph.
    const local = m.facts.flatMap((f) =>
      refs.includes(f.view.id) && f.localParagraph ? [f.localParagraph] : []
    );
    const documentRefs = ctx.documentRefs?.filter(
      (d) =>
        !ctx.memory?.routineAnchors?.includes(d.anchor) &&
        (!d.refs.length ||
          d.refs.some((r) => refs.includes(r)) ||
          local.some((p) => p.document === d.id && p.anchor === d.anchor))
    );
    const proposal: CoreProposal = {
      id,
      taskId,
      ...(documentRefs?.length ? { documentRefs } : {}),
      ...(a ? { artifact: { purpose: a.purpose, focus: a.focus, proof: fact(m, a.fact).view.id } } : {}),
      kind,
      request: requestId,
      title: artifactTitle(c),
      why: c.why,
      due: c.due,
      priority: c.priority,
      refs,
      options: c.options,
      target: label,
      targetRef: target?.view.id,
      risk,
      body: "",
      edited: false,
      state: "pending",
    };
    intents.push({ candidate: c, proposal, target });
  }
  return intents;
}
export function needsPreview(p: CoreProposal) {
  return ["patch", "draft", "document", "plan"].includes(p.kind);
}

export function draftRequest(ctx: Context, analysis: Analysis, intent: Intent) {
  const p = intent.proposal;
  const selected = cited(ctx.matter, intent.candidate.refs);
  const request = fact(ctx.matter, intent.candidate.request);
  const decisions = decisionsFor(ctx, request);
  // An approved response requires only the approved scope. Avoid offering unrelated quantities
  // or internal policy to S4 and subsequently rejecting the extra information it repeats.
  const ruling = !decisions.length && p.kind === "draft" ? authorityFor(ctx, request) : undefined;
  const approved = ruling ? requested(ruling) : undefined;
  const chosen = decisions.at(-1) ?? approved;
  const target = intent.target?.original;
  const operation = requested(request);
  const artifact = intent.candidate.artifact;
  if (artifact && isMessage(artifact)) {
    check(
      p.kind === "document" && !p.target && !p.targetRef && acceptsArtifact(ctx, analysis, intent.candidate),
      "分项草稿缺少当前依据"
    );
    return prompt(
      "S4",
      [
        'S4 仅生成目前可供本人审阅的文字。格式 {"body":"","before":"","after":"","risk":""}。不得执行任何动作。',
        messageRules,
        "可能泄密的位置和原因只写在 risk。没有风险填空串。",
      ].join("\n"),
      {
        kind: p.kind,
        form: artifact.purpose,
        focus: artifact.focus,
        subject: ctx.matter.topic,
        evidence: messageProof(fact(ctx.matter, artifact.fact)),
      }
    );
  }
  // Resolve a heading against the complete file locally. The model only needs
  // the matching line. For other formatting the cited passage is the boundary.
  const excerpt =
    p.kind !== "patch" || !target
      ? undefined
      : headingDepth(operation)
        ? requestedHeading(target.text, operation, target.title)?.line
        : intent.target?.claim.quote;
  const changes = p.kind === "plan" && !artifact ? collectionProgress(ctx, analysis, request) : [];
  const resolved = new Set(changes.map((c) => fact(ctx.matter, c.fact)));
  const change = p.kind === "patch" ? undefined : revisedDeadline(ctx, analysis, request);
  const hand = p.kind === "plan" && ctx.planEdit?.id === p.id ? ctx.planEdit : undefined;
  const contentPatch =
    p.kind === "patch" && !isFormatPatchRequest(operation) && isContentPatchRequest(operation);
  const inputs =
    p.kind === "document"
      ? {
          kind: p.kind,
          form: writingForm(request, artifact?.purpose),
          subject: ctx.matter.topic,
          period: ctx.matter.period,
          materials: unique(writingFacts(analysis, selected, ctx.at).map((f) => requested(f))),
        }
      : p.kind === "patch"
        ? contentPatch
          ? {
              kind: p.kind,
              task: operation,
              original: excerpt ?? "",
              materials: unique(selected.map((f) => f.claim.quote)),
              decisions,
            }
          : {
              kind: p.kind,
              task: operation,
              original: excerpt ?? "",
            }
        : p.kind === "draft" && chosen
          ? {
              kind: p.kind,
              subject: ctx.matter.topic,
              decisions,
              approved,
              requiredAmounts: unique(parsedAmounts(chosen).map((q) => q.amount + q.unit)),
            }
          : changes.length
            ? {
                kind: p.kind,
                task: p.title,
                subject: ctx.matter.topic,
                period: ctx.matter.period,
                materials: unique(selected.filter((f) => !resolved.has(f)).map((f) => f.claim.quote)),
                decisions,
                progress: changes.map(({ focus, status }) => ({ focus, status })),
              }
            : {
                kind: p.kind,
                task: p.title,
                purpose: p.why,
                subject: ctx.matter.topic,
                period: ctx.matter.period,
                materials: unique(selected.map((f) => f.claim.quote)),
                decisions,
                ...(artifact
                  ? { focus: artifact.focus }
                  : analysis.separate
                    ? {}
                    : { conclusion: analysis.summary, unresolved: analysis.unknowns }),
              };
  const quantities = p.kind === "plan" ? planQuantities(selected, decisions) : [];
  const rules = [
    'S4 仅生成目前可供本人审核的文字。格式 {"body":"","before":"","after":"","risk":""}。不得执行任何动作。',
    p.kind === "document"
      ? "只依据所给材料成文。敏感信息的位置和披露提醒只写在 risk，不能出现在正文中。"
      : "只使用所给材料。敏感信息的披露范围或可能泄密的位置单独写到 risk，禁止混入正文。本人规则和提醒只供内部判断，即使材料中出现也绝不可抄入回信。禁止列出姓名、通讯录、邮件地址、模板占位符、标题、解释、签名，或编造日期和承诺。遵循本人明示规则。",
    "risk 仅在实际涉及敏感信息、个人资料或限制披露的内容时填写。格式变更、未批准、业务分歧和一般注意事项不算泄密风险。无风险填空串。",
    ...(p.kind === "document" || p.kind === "plan"
      ? []
      : [
          "draft 只写简洁的原邮件答复正文。保留实际采纳的数量、各分项和纳入或排除口径。不得调换各分项与数量，不复述他人任务，不请求重新确认，不添加承诺。before 和 after 填空串。",
          "若有 decisions，它是本人已确认的回复口径。若有 approved，只转述其中已核准的口径，不代替审批者发言，不反推其他明细。优先逐字沿用其中关键短句，仅调整语气。requiredAmounts 中每个数字及单位都必须出现在 body，包括不计入或单列的分项数量。不得省略分项，也不能把数字移到 risk。",
          contentPatch
            ? "patch 做有依据的局部内容更新。before 必须为原文件中唯一且连续的最小原文，after 为依据 materials 或 decisions 更新后的对应文本，不得混入未核实的数字、日期或承诺。body 填空串。"
            : "patch 只做明确的格式调整。before 必须为原文件中唯一且连续的最小原文，after 为对应替换，不改变任何事实、数字或措辞。调整标题级别时只给已有标题的完整一行，只改开头井号的数量。body 填空串。",
        ]),
    ...(changes.length ? [progressRules] : []),
    ...(change
      ? [
          "currentDue 是已核实的当前期限，留空表示时间待核实。不要沿用原指派中的旧日期，也不要替本人承诺期限。",
        ]
      : []),
    ...(hand
      ? [
          "planEdit 是本人已保存的方案，before 是修改前的版本。沿用 planEdit.body，逐字保留不受影响的部分。只调整与本人这次修改直接相关的目标、路径、需决定或风险，不要把删掉的安排补回来。修改内容不构成外发、承诺或执行授权。",
          '输出可另附 planReasons 数组，逐项列出受影响的 section（四行之一）与 why（哪一处修改导致什么变化，限80字）。例如 [{"section":"路径","why":"范围已缩小，相应减少预算和排期。"}]。',
        ]
      : []),
    ...(p.kind === "plan"
      ? [planRules]
      : p.kind === "document"
        ? [
            inputs.form && !["周报", "月报", "通知"].includes(inputs.form)
              ? documentRules.replace("含周报、月报或通知", "含 form 所列文种")
              : documentRules,
          ]
        : []),
    ...(quantities.length
      ? [
          "只列拟采取的步骤，勿写成已完成或已提交。材料中的数字可以省略，引用时必须保留对应对象和原单位。不得给步骤编号、推算差额、换算单位或另行统计缺口。需协调的对象请直接列名称。",
          "可引用的数量和单位为" + quantities.join("、") + "。",
        ]
      : []),
    ...(p.kind === "plan" && artifact ? ["只为 focus 指定的工作做方案，目标行原样写明 focus。"] : []),
  ].join("\n");
  return prompt("S4", rules, {
    ...inputs,
    ...(change ? { currentDue: change.due } : {}),
    ...(hand ? { planEdit: { body: hand.body, before: hand.before } } : {}),
  });
}

const content = z.strictObject({
  body: z.string().trim().max(6000),
  before: z.string().max(4000),
  after: z.string().max(4000),
  risk: z.string().trim().max(320),
  planReasons: z
    .array(
      z.strictObject({
        section: z.enum(["目标", "路径", "需决定", "风险"]),
        why: z.string().trim().min(1).max(80),
      })
    )
    .max(4)
    .optional(),
});
const plain = (s: string) => s.replace(/[\s#*_>~\x60]/g, "");
const excluded = /不(?:计|含|包括|纳入|算|进入|在.{0,5}内)|排除|另列|单列|分开|单独|另行列/;

// Membership of the set of numbers is insufficient. Preserve the association with a
// particular subcategory and with separate reporting when the text makes either explicit.
function splitAmounts(text: string) {
  const parts: string[] = [];
  let remaining = parsedAmounts(text).length,
    begin = 0;
  if (remaining < 2) return [text];
  for (const join of text.matchAll(/以及|并且|另外|另有|其中|加上|且|和|与|加|\+/g)) {
    const left = text.slice(begin, join.index);
    const count = parsedAmounts(left).length;
    if (!count) continue; // A connector character can also belong to a label.
    parts.push(left);
    begin = join.index! + join[0].length;
    remaining -= count;
    if (remaining < 2) break;
  }
  return [...parts, text.slice(begin)];
}

function checkDistribution(chosen: string, body: string) {
  if (chosen.trim() === body.trim()) return;
  function segments(text: string) {
    return text
      .normalize("NFKC")
      .split(/[,。;:!、()\r\n]/)
      .flatMap(splitAmounts)
      .flatMap((part) => {
        const amounts = parsedAmounts(part);
        if (!amounts.length) return [];
        check(amounts.length === 1, "多个数量无法对应具体分项，请分别列明");
        const { amount, unit } = amounts[0];
        const labels = withoutAmounts(part.replace(/^.*(?:已批准|已核准|确认采用)/, "")).replace(
          /同意|确认|本批|本期|这次|本次|另有|只报|仅报|按|上报|提交|合计|总计|包含|包括|计入|排除|另列|单列|不含|不算|纳入|单独|分开|另行|其他|其中/g,
          " "
        );
        return [{ amount, unit, separate: excluded.test(part), labels }];
      });
  }
  const before = segments(chosen),
    after = segments(body);
  for (const item of before) {
    const different = (x: typeof item) => x.unit !== item.unit || x.amount !== item.amount;
    const peers = before.filter(different);
    if (!peers.length) continue;
    if (item.separate)
      check(
        after.some((x) => !different(x) && x.separate),
        "答复中未列明分项的单列或排除口径"
      );
    const labels: string[] = [];
    for (const word of item.labels.match(/[a-z]{3,}|[\u3400-\u9fff]{2,}/gi) ?? []) {
      for (let i = 0; i + 2 <= word.length; i++) {
        const label = word.slice(i, i + 2);
        if (!peers.some((x) => x.labels.includes(label))) labels.push(label);
      }
    }
    if (labels.length)
      check(
        after.some((x) => !different(x) && labels.some((l) => x.labels.includes(l))),
        "答复缺少分项名称，请核对" + item.amount + item.unit
      );
    for (const out of after.filter(different)) {
      const swapped = peers.some(
        (p) => p.amount === out.amount && p.unit === out.unit && !p.separate && item.separate && out.separate
      );
      check(!swapped, "答复中单列或排除的数量与本人决定不一致");
      check(
        !labels.some((label) => out.labels.includes(label)),
        "答复中分项与数量发生调换，请核对" + item.amount + item.unit
      );
    }
  }
}

export function validateDraft(ctx: Context, intent: Intent, raw: unknown, analysis?: Analysis): CoreProposal {
  const result = content.parse(raw);
  const { proposal: p, candidate: c } = intent;
  let body = result.body;
  const basis = cited(ctx.matter, c.refs);
  const request = fact(ctx.matter, c.request);
  if (c.artifact)
    check(
      analysis &&
        acceptsArtifact(ctx, analysis, c) &&
        !p.target &&
        !p.targetRef &&
        p.kind === c.kind &&
        p.id ===
          key(ctx.matter.id, c.kind, obligation(request), "artifact", c.artifact.purpose, c.artifact.focus),
      "分项草稿依据、对象或用途发生变化"
    );
  const decisions = decisionsFor(ctx, request);
  const ruling = !decisions.length && p.kind === "draft" ? authorityFor(ctx, request) : undefined;
  if (ruling) {
    check(p.refs.includes(ruling.view.id), "预览缺少批准依据");
    if (!basis.includes(ruling)) basis.push(ruling);
  }
  const sources = supports({ ...ctx, decisions }, basis);
  const hand = p.kind === "plan" && ctx.planEdit?.id === p.id ? ctx.planEdit : undefined;
  if (hand) sources.push(hand.body);
  if (result.planReasons) {
    check(hand, "只有联动调整的方案可附修改原因");
    for (const r of result.planReasons) grounded(r.why, [...sources, hand.before ?? ""]);
  }
  if (p.kind === "patch") {
    const { before, after } = result;
    const original = intent.target?.original.text;
    check(
      !body &&
        original &&
        before.trim() &&
        original.includes(before) &&
        original.indexOf(before) === original.lastIndexOf(before),
      "局部修改必须引用文件中唯一的原文"
    );
    const operation = requested(request);
    if (!isFormatPatchRequest(operation) && isContentPatchRequest(operation)) {
      check(
        before !== after && after.trim().length > 0 && before.length <= 2000 && after.length <= 2000,
        "内容更新必须提供明确且有界的替换文本"
      );
      grounded(after, [...sources, before]);
      const allowedAmounts = [...sources, before].flatMap(parsedAmounts);
      const beforeAmounts = parsedAmounts(before);
      for (const n of parsedAmounts(after)) {
        if (beforeAmounts.some((b) => b.amount === n.amount && b.unit === n.unit)) continue;
        check(
          allowedAmounts.some((a) => a.amount === n.amount && a.unit === n.unit),
          "文件更新不能混入材料中未核实的数量或变更单位"
        );
      }
      if (!result.risk) result.risk = "将修改工作区文件实质内容，签发前请核对差异";
    } else {
      check(
        before !== after && plain(before) === plain(after) && plain(before),
        "格式预览不能改动文字、数字或事实"
      );
      const level = headingDepth(operation);
      if (level) {
        const target = requestedHeading(original, operation, intent.target!.original.title);
        check(target && before === target.line, "必须引用唯一指定的完整标题行");
        check(
          after === before.replace(/^( {0,3})#+/, "$1" + "#".repeat(level)),
          "仅允许调整所要求的标题级别"
        );
      }
    }
    body = "− " + before + "\n+ " + after;
  } else {
    check(body && !result.before && !result.after, "缺少可审阅正文");
    const change = analysis && revisedDeadline(ctx, analysis, request);
    if (change) checkCurrentDate(body, change);
    if (p.kind === "plan") {
      body = concisePlan(body);
      if (analysis && !c.artifact) checkPlanProgress(body, collectionProgress(ctx, analysis, request));
      checkPlanQuantities(body, planQuantities(basis, hand ? [...decisions, hand.body] : decisions));
      if (c.artifact) check(body.split("\n")[0].includes(c.artifact.focus), "方案目标与所指工作不一致");
    }
    if (p.kind === "document" && c.artifact && isMessage(c.artifact)) {
      checkMessage(ctx, body, c.artifact);
      grounded(body, [ctx.matter.topic, c.artifact.focus]);
    } else if (p.kind === "document") {
      check(
        analysis && !p.target && !p.targetRef && c.cost === "low" && writingReady(analysis, basis, ctx.at),
        "文稿的写作范围或本期材料未核实"
      );
      const facts = writingFacts(analysis, basis, ctx.at);
      checkDocument(body, request, facts, c.artifact?.purpose);
      const excerpts = unique(facts.map((f) => requested(f)));
      grounded(body, [ctx.matter.topic, ctx.matter.period, ...excerpts]);
      checkDistribution(excerpts.join("\n"), body);
    } else grounded(body, sources);
    check(
      p.kind === "document" ||
        !/已(?:经)?(?:发送|提交|上报|答复|回复|完成|交付|上传|发出|通知|抄送|签发|更新|修改|为您)|确认发送|(?:发送|提交|上报|交付|上传)完毕/.test(
          body
        ),
      "预览不能声称已经执行"
    );
    if (p.kind === "draft") {
      const pluginReply = canDispatchPluginReply(request.original);
      const actor = request.original.actor.trim().toLowerCase();
      const standaloneMailReply =
        !pluginReply &&
        request.original.category === "mail" &&
        !request.original.mail?.direct &&
        !request.original.mail?.sentBySelf &&
        Boolean(actor) &&
        actor !== request.original.account.trim().toLowerCase();
      check(
        intent.target?.original.id === request.original.id &&
          p.targetRef === intent.target.view.id &&
          (pluginReply ||
            standaloneMailReply ||
            Boolean(
              request.original.mail?.direct &&
                !request.original.mail.sentBySelf &&
                request.original.mail.message &&
                request.original.actor
            )),
        "原线程或答复对象已失效"
      );
      check(
        !/将于|我(?:会|将)|我们(?:会|将)|保证|承诺|按时[提完]|届时|后续将|另行提交|尽快(?:补|安|提|回)|将[在尽按补]|会[在按补]/.test(
          body
        ),
        "答复不得添加新的承诺"
      );
      check(
        !/@|https?:|(?:^|[\s【[])(?:姓名|称呼|签名|日期|对方|收件人)|[【[{<]|名单(?:为|如下)|\d{11}/.test(
          body
        ),
        "请去掉地址、名单与模板占位符"
      );
      const persons = new Set(
        [
          ctx.me.name,
          ...ctx.matter.facts.flatMap((f) => {
            const named = f.claim.quote.matchAll(
              /(?:由|转交|交给)([\u3400-\u9fff]{2,4}?)(?:上传|负责|接替|提交|审核|签发)/g
            );
            const people = [...named].map((m) => m[1]);
            if (
              /^[\u3400-\u9fff]{2,4}$/.test(f.claim.subject) &&
              f.claim.kind === "request" &&
              /负责|由|先生|女士/.test(f.claim.quote) &&
              !/本批|人数|附件|文件|部门|公司|项目|方式/.test(f.claim.subject)
            )
              people.push(f.claim.subject);
            return people;
          }),
        ].filter((x) => x && x !== "本人" && x !== "我们")
      );
      check(
        ![...persons].some((name) => body.includes(name)) &&
          !/[\u3400-\u9fff](?:总|经理|主任|老师|先生|女士)[，。、：\s]/.test(body),
        "答复中不要夹带姓名或他人的任务"
      );
      const chosen = decisions.at(-1) ?? (ruling ? requested(ruling) : undefined);
      // Internal forwarding preferences inform S3 and the disclosure badge. They are not part of the answer.
      const authorized = chosen ?? basis.map((f) => f.claim.quote).join("\n");
      for (const rule of ctx.me.rules.split(/[，。；！\n]/)) {
        if (!/保密|实名|敏感|禁止|不发|机密|披露|公开|外发|外传|不准|隐私/.test(rule)) continue;
        for (let i = 0; i + 4 <= rule.length; i++) {
          const phrase = rule.slice(i, i + 4);
          check(
            !body.includes(phrase) || authorized.includes(phrase),
            "回信不应包含内部披露规则，请将提醒放在风险栏"
          );
        }
      }
      const dates =
        /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|下?周[一二三四五六日天]|(?:明|后)天|下月)/g;
      const allowedDates = new Set(
        [request.claim.quote, ...decisions, change?.due ?? ""].flatMap((s) => s.match(dates) ?? [])
      );
      check(
        [...(body.match(dates) ?? [])].every((s) => allowedDates.has(s)),
        "答复中不能补入其他日期"
      );
      check(
        !/(?:前|之前|当天|明天|下周)(?:将|再|一定|务必)?(?:交付|提交|完成|补充|补齐|上传|发送|发给|安排)/.test(
          body
        ),
        "答复不得添加新的承诺"
      );
      const selected = chosen
        ? [chosen]
        : basis.filter((f) => ["decision", "result"].includes(f.claim.kind)).map((f) => f.claim.quote);
      const adopted = selected.flatMap(parsedAmounts);
      const numbers = parsedAmounts(body);
      for (const n of numbers) {
        const relevant =
          chosen || adopted.some((a) => a.unit === n.unit) ? adopted : sources.flatMap(parsedAmounts);
        check(
          relevant.some((a) => a.amount === n.amount && a.unit === n.unit),
          "答复中不能混入未选择的数量或变更单位"
        );
      }
      if (!chosen) {
        const expected = parsedAmounts(requested(request)).filter((a) =>
          adopted.some((n) => n.unit === a.unit && n.amount === a.amount)
        );
        check(
          expected.every((a) => numbers.some((n) => n.unit === a.unit && n.amount === a.amount)),
          "须明确答复请求中已核准的数量和单位"
        );
      }
      if (chosen) {
        const missing = adopted.filter(
          (a) => !numbers.some((n) => n.unit === a.unit && n.amount === a.amount)
        );
        check(
          !missing.length,
          "答复正文遗漏已确认的分项，需保留 " +
            unique(missing.map((a) => a.amount + a.unit)).join("、") +
            " 及对应口径"
        );
        grounded(body, [chosen, ctx.matter.topic, ctx.matter.period]);
        checkDistribution(chosen, body);
        if (excluded.test(chosen)) check(excluded.test(body), "答复不能改变单列或排除口径");
        if (/含|包括|一并计入|合并计入|纳入本/.test(chosen) && !excluded.test(chosen)) {
          check(!excluded.test(body), "答复不能排除已采纳的部分");
        }
      }
      for (const number of chosen?.match(/\d+(?:\.\d+)?/g) ?? []) {
        check(
          (body.match(/\d+(?:\.\d+)?/g) ?? []).some((n) => n === number),
          "答复须包含已确认的数字"
        );
      }
    }
  }
  return {
    ...p,
    ...(result.planReasons ? { planReasons: result.planReasons } : {}),
    risk: unique([p.risk, result.risk].map((s) => s.replace(/。+$/, "")).filter(Boolean)).join("。"),
    body,
    state: "preview",
  };
}

/**
 * Strips polite conversational wrappers (opening salutations, closing sign-offs,
 * and first-person phrasing "我会按"/"我们将按" -> "按") produced by real LLMs on
 * `draft` outputs before strict `validateDraft` verification, without relaxing
 * any grounding, commitment, date, or quantity invariants.
 */
export function sanitizeModelDraftOutput(raw: unknown, kind: CoreProposal["kind"]): unknown {
  if (kind !== "draft" || !raw || typeof raw !== "object" || !("body" in raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (typeof record.body !== "string") return raw;
  const cleaned = record.body
    .trim()
    .replace(/^(?:尊敬的)?[^\n，,。:：!！]{0,16}(?:您好|你好)[，,:：!！]?\s*\n+/u, "")
    .replace(
      /^(?:尊敬的)?[\u3400-\u9fffA-Za-z0-9]{1,8}(?:总|经理|主任|老师|先生|女士|同学|同事)[，,:：]\s*\n+/u,
      ""
    )
    .replace(
      /^(?:尊敬的)?[\u3400-\u9fffA-Za-z0-9]{1,8}(?:总|经理|主任|老师|先生|女士|同学|同事)?[，,]\s*(?:您好|你好)[，,。:：!！]\s*/u,
      ""
    )
    .replace(
      /\n+\s*(?:此致\s*\n*\s*敬礼|顺颂商祺|顺祝商祺|祝好|祝工作顺利|谢谢|Best regards|Regards|Thanks)[，,。！!.\s]*$/iu,
      ""
    )
    .replace(/(?:我们|我)(?:会|将)按(照)?/gu, "按$1")
    .trim();
  return cleaned === record.body ? raw : { ...record, body: cleaned };
}
