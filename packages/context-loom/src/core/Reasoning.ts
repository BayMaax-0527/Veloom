import { currentText } from "./HistoricalCitation.js";
import { preparation, writingForm, writingReady, writingRules } from "./Writing.js";
import {
  acceptsArtifact,
  collectionProgress,
  completeDescriptor,
  coordinatedSlots,
  coordinationRules,
  artifactRules,
  artifactSchema,
  artifactSlots,
  isMessage,
  supplementalMessages,
} from "./Artifacts.js";
import { progressRules } from "./ArtifactStatus.js";
import { applyDeadline, revisedDeadline } from "./RevisedDeadlines.js";
import { isSelfCommitment } from "./SelfCommitments.js";
import { allowedCommitmentResult, inactiveAssignment, reviewOnly } from "./DutyIdentity.js";
import { headingSatisfied, isContentPatchRequest, isFormatPatchRequest } from "./HeadingChange.js";
import { awarenessPrompt, observedChanges } from "./Awareness.js";
import { z } from "zod";
import { check, unique } from "./Contracts.js";
import {
  canDispatchPluginReply,
  decisionsFor,
  lacksBasis,
  needsSentCheck,
  obligation,
  pendingChoice,
  receiptFor,
  replied,
  replyRequest,
  requested,
  repeatsRoutine,
  resolvedByAuthority,
  routineRequest,
  supportingRequest,
} from "./Obligations.js";
import { type Observation, prompt, responsible } from "./Evidence.js";
import {
  COMPACTION_NOTICE,
  compactMatterMaterial,
  MAX_PROMPT_INPUT_CHARS,
  MEMORY_CORRECTION_HEADROOM_CHARS,
} from "./PromptBudget.js";
export { disposition } from "./FactStatus.js";
import {
  analyze,
  analyzeRequest,
  checkCompletion,
  checkedAnalysis,
  cited,
  fact,
  grounded,
  material,
  readingRules,
  ref,
  refs,
  replyEvidence,
  short,
  supports,
  type Analysis,
  type Context,
} from "./ReasoningAnalysis.js";
export {
  analyze,
  analyzeRequest,
  checkedAnalysis,
  cited,
  fact,
  grounded,
  supports,
  type Analysis,
  type Context,
};

const choice = z.strictObject({ text: short, impact: short });
const judgmentSchema = z.strictObject({
  insights: z.unknown().optional(),
  messageFacts: z.array(ref).max(4).optional(),
  conclusion: short,
  refs,
  reasons: z.array(short).max(12),
  actions: z
    .array(
      z.strictObject({
        kind: z.enum(["decision", "draft", "document", "plan", "todo", "patch"]),
        title: short,
        why: short,
        request: ref,
        refs,
        target: z.number().int().nonnegative(),
        due: z.string().max(80),
        priority: z.enum(["critical", "high", "normal", "low"]),
        options: z.array(choice).max(8),
        cost: z.enum(["low", "high"]),
        risk: z.string().max(320),
        artifact: artifactSchema.optional(),
      })
    )
    .max(64),
});
export type Candidate = z.infer<typeof judgmentSchema>["actions"][number];
export interface Judgment {
  insights?: import("../../../shared/src/LoomCoreTypes.js").CoreInsight[];
  conclusion: string;
  reasons: string[];
  candidates: Candidate[];
  support: string[];
}

const actionRules = [
  "S3 推演。先找已办或不必做的理由，再按轻重缓急判断本人本次真正要做什么。输出",
  '{"conclusion":"最重要的判断","refs":[1],"reasons":["已处理或不行动理由"],"actions":[{"kind":"decision","title":"待本人作出的具体选择","why":"为什么现在处理及影响","request":1,"refs":[1,2],"target":0,"due":"","priority":"high","options":[{"text":"完整选项","impact":"选择后的影响"}],"cost":"low","risk":""}]}',
  "myRequests 是实名请求编号。answered 只列已核实回复的请求号，unchecked 表示尚不能核实是否已回复，decided 是本人已经选择过口径的请求号。不得把同线程回复其他事情、仅抄送、原邮件引文或泛泛的收到当成已处理。不要再建议处理已答复的同一义务，独立的新义务分别判断。不要提及无关的个人资料或规则。",
  "answered 只证明本人回复了原请求。准确表述为本人已回复确认的内容。确认打算怎么做，不证明已经按该口径上报、提交、上传或交付。执行结果必须有独立的明确依据。",
  "unchecked 非空时，所列请求是否获答复无法判断，结论和理由中都不要说仍需回复、仍未完成或催促处理。对应请求不能放进 actions。与回复无关的独立义务仍按事实判断。",
  "unchecked 为空说明已完成该范围核对，不要虚构已发送缺口。未列入 answered 的请求不能声称已获答复。缺失目录时只标缺口，不可推断已办、未办。对方问能否按某条件办理并非已经确认，材料不足以支持真实取舍时，请说明缺哪项依据，不创建决策或求证任务。",
  "missing 列出的请求没有可比较的事实依据。明确缺少核实该事实的明细、批准或口径。不要把核实工作推给用户，不建卡，不能把同意对方的数字与暂缓核实当作两个选项。",
  "request 只能填 myRequests 中对应的事实编号，refs 必须含 request 和必要事实。无人交办、抄送、仅供知情、已处理、一般讨论、他人负责、仅需核实或等待条件一律不建行动。无行动 actions=[]，写明原因。我的职责不等于别人也交给我。",
  "当一条邮件要求回复且其他资料要求作出同一决定时，优先用原邮件请求作为 request。若仅有对方问询，尚无可靠依据或本人决定，不得擅自确认或拟定具体答复。已批准的同一口径且有明确请求则直接准备待审回复。",
  "同一业务问题只保留一个行动。已有本人决定时不得再问。真实存在且确需本人决定的口径取舍才是 decision，给至少两个具体且互斥、含数字及口径的选项与影响。未决时不得同时给依赖该决定的草稿。选项只写本人可选的结论，保留每个分项的数量及口径。其他未采用的总数只在影响中作为对照。不能代加承诺。",
  "明确的简单邮件答复用 draft，target 填对应收件的事实编号。对方已收到本次答复时不再要求处理。不了解已发送情况则注明缺口，不催办。本人已拍板时直接预备答复。",
  writingRules,
  "明确的局部文件格式修改用 patch，target 填工作区目标文件中的事实编号，其他待定部分不阻止这项独立修改。高审核成本用 plan，线下必须本人执行才用 todo。非 draft/patch 的 target 一律填 0。非 decision 的 options 一律 []。",
  "due 只原样抄写有依据的最晚期限，无则留空。priority 只能为 critical、high、normal、low，考虑错过代价、准备时间和快速审阅的价值。cost 是审核与返工成本 low 或 high。risk 单列可能泄密的位置、理由与披露范围。只有相关材料涉及敏感信息时才填写，无关的个人规则、内容分歧和业务风险不要填。面向本人使用自然语言，结论和原因不写 JSON 字段名、工具名、内部编号或假设的新数字与期限。顶层 refs 必须覆盖 conclusion 中每一个数值和日期，包括作为对照的旧值。",
].join("\n");

function requestsForOwner(ctx: Context) {
  const policy = ctx.memory?.routine;
  const restrict = policy?.responsible === false || policy?.reminders === false;
  const myRequests: number[] = [],
    backgroundRequests: number[] = [];
  ctx.matter.facts.forEach((f, i) => {
    if (!responsible(f, ctx.me) || inactiveAssignment(ctx, f)) return;
    const background = restrict && routineRequest(f);
    (background ? backgroundRequests : myRequests).push(i + 1);
  });
  return { myRequests, backgroundRequests };
}

export function judgeRequest(ctx: Context, analysis: Analysis, maxInputChars?: number) {
  const { matter, me } = ctx;
  const { myRequests: assigned, backgroundRequests } = requestsForOwner(ctx);
  // Only collapse identical sets of collection messages. A deadline and a
  // decision or format restriction in the same sentence remain separate facts.
  const slots = new Map<number, ReturnType<typeof artifactSlots>>();
  const offered = new Set<string>();
  const myRequests = assigned.filter((n) => {
    const ask = fact(matter, n);
    if (isSelfCommitment(ask) || replyRequest(ask)) return true;
    const options = artifactSlots(ctx, analysis, n);
    slots.set(n, options);
    if (!options.length || !options.every((o) => isMessage(o.artifact))) return true;
    const id = JSON.stringify([ask.original.id, obligation(ask), options.map((o) => o.artifact)]);
    if (offered.has(id)) return false;
    offered.add(id);
    return true;
  });
  const selfCommitments = myRequests.filter((n) => isSelfCommitment(fact(matter, n)));
  const promises = selfCommitments.length
    ? "selfCommitments 是已核对作者与原句的本人承诺。不得当作本人已经办结。只允许无外发对象的 todo、plan 或 document，target 必须为 0，禁止代发和创建新的承诺。"
    : "";
  const answered = myRequests.filter((n) => replied(matter, fact(matter, n)));
  const unchecked = myRequests.filter((n) => needsSentCheck(ctx, fact(matter, n)));
  const decided = myRequests.filter((n) => decisionsFor(ctx, fact(matter, n)).length);
  const missing = myRequests.filter((n) => lacksBasis(ctx, fact(matter, n)));
  const outputs = myRequests
    .filter(
      (n) =>
        !selfCommitments.includes(n) &&
        !answered.includes(n) &&
        !unchecked.includes(n) &&
        !missing.includes(n)
    )
    .flatMap((n) => slots.get(n) ?? artifactSlots(ctx, analysis, n));
  const single =
    myRequests.length === 1 &&
    !backgroundRequests.length &&
    outputs.length &&
    !decided.length &&
    !missing.length &&
    !answered.length &&
    !unchecked.length
      ? fact(matter, myRequests[0])
      : undefined;
  const collection =
    single &&
    /分析|评估|测算|核算|对比|研判/.test(requested(single)) &&
    !/批准|审批|回复|签发|二选一|是否|格式|标题|决定|投票/.test(requested(single)) &&
    coordinatedSlots(
      ctx,
      single,
      outputs.map((o) => o.artifact)
    ).length === outputs.length;
  const progress = myRequests.flatMap((request) =>
    collectionProgress(ctx, analysis, fact(matter, request)).map((change) => ({ request, ...change }))
  );
  const deadlines = myRequests.flatMap((request) => {
    const change = revisedDeadline(ctx, analysis, fact(matter, request));
    return change ? [{ request, ...change }] : [];
  });
  const actions = collection
    ? coordinationRules
    : outputs.length
      ? actionRules.replace(
          "同一业务问题只保留一个行动。",
          "同一业务问题只建一条责任，附属成果可分别列出。"
        ) +
        "\n" +
        artifactRules
      : actionRules;
  const rules = myRequests.length
    ? actions
    : [
        "S3 仅判断实际现状与变化，解释为何无需本人处理。未查到本人义务，不能新增选择、催办、承诺或任务。",
        '只输出 {"conclusion":"判断","refs":[1,2],"reasons":["不行动的理由"],"actions":[]}，actions 必须为空。',
        "只用原文值表述判断。核算结果和差额已在正文单独列示，结论和理由不要再抄任何计算结果或另算差值。不得把基数变化当作派生金额的变化。",
        "分工与其他人的职责不代表已经完成。不能声称本人赞同了新安排。注意 status 为待核、尚未生效的信息不能改写当前事实。",
        "scope 是在每一份原文或标题中核对到的明确归属。按原文陈述任命范围、时间及决定。不要把无关规则和姓名填进结论。refs 要列明结论中所有数字、日期、口径和依据对应的事实号。用自然语言，不写字段名或内部编号。事实更正引发的复算不需要本人再拍板。事后变化不抹去历史时点。",
      ].join("\n");
  const guidance = backgroundRequests.length
    ? "backgroundRequests 是本人明确免除或不希望提醒的日常执行要求。只作背景，不建行动，不在结论或理由中催办。不能推定已完成、已转交或已更换负责人。保留独立的重大决定。"
    : ctx.memory?.routine
      ? "本人已更新日常工作的要求。按本次原文和 myRequests 判断，不沿用被本人更改的旧要求。"
      : "";
  const awareness = awarenessPrompt(ctx, myRequests.length > 0);
  const separate = analysis.separate
    ? "本组材料无可靠关联。各请求只能引用自身原件，不能借用其他材料安排工作、审批、制稿或催交。"
    : "";
  const timing =
    deadlines.length &&
    "deadlines 给出各 request 的正式改期。due 沿用其中的当前期限，若有冲突则留空，refs 含该责任与变更，previous 仅供说明沿革，不能放进待办标题。";
  const composition =
    myRequests.some((n) => {
      const ask = fact(matter, n),
        form = writingForm(ask);
      return (
        form &&
        (isSelfCommitment(ask) ||
          !["周报", "月报", "通知"].includes(form) ||
          /对外|公开发布/.test(requested(ask)))
      );
    }) &&
    "文种仅作参考。本人明确要写、或本人已承诺提交的简短内部文稿，材料完整且可逐句核对、审核返工成本低，可给无目标 document。对外发布、关键事实不确定或出错代价高时只给 plan，不能试制。";
  const pluginReply =
    myRequests.some((n) => {
      const ask = fact(matter, n);
      return canDispatchPluginReply(ask.original) && replyRequest(ask);
    }) &&
    "来自插件或群聊（source 为 cli 或 mcp）且明确要求回复或确认的请求同样可用 draft，target 填该请求所在的插件消息事实编号。";
  const contentPatch =
    myRequests.some((n) => {
      const ask = fact(matter, n);
      if (isSelfCommitment(ask) || !isContentPatchRequest(requested(ask))) return false;
      return matter.facts.some((f) => {
        if (
          f.original.category !== "workspace" ||
          !/\.(?:mdx?|txt|csv|tsv|rst|json)$/i.test(f.original.locator)
        )
          return false;
        const stem = f.original.title.replace(/\.[a-z0-9]+$/i, "");
        return Boolean(stem) && requested(ask).includes(stem);
      });
    }) &&
    "明确要求将工作区指定纯文本文件的内容或数值更新为已核实口径时，用 patch，target 填工作区目标文件中的事实编号。";
  const rawPayload = {
    ...material(ctx),
    ...(awareness && me.role ? { role: me.role } : {}),
    summary: analysis.summary,
    unknowns: analysis.unknowns,
    calculations: analysis.calculations.length
      ? "核算在正文单独展示。判断与理由只写有原文依据的数字，不写运算结果。"
      : "",
    myRequests,
    answered,
    unchecked,
    decided,
    missing,
    ...(selfCommitments.length ? { selfCommitments } : {}),
    ...(outputs.length ? { outputs } : {}),
    ...(progress.length ? { progress } : {}),
    ...(deadlines.length ? { deadlines } : {}),
    ...(backgroundRequests.length ? { backgroundRequests } : {}),
    rules: myRequests.length ? me.rules : undefined,
  };
  const pinned = new Set<number>([
    ...myRequests,
    ...backgroundRequests,
    ...answered,
    ...unchecked,
    ...decided,
    ...missing,
    ...selfCommitments,
    ...outputs.flatMap((o) => [o.request, o.artifact.fact]),
    ...progress.flatMap((p) => [p.request, p.fact]),
    ...deadlines.map((d) => d.request),
  ]);
  const budget = maxInputChars ?? MAX_PROMPT_INPUT_CHARS - MEMORY_CORRECTION_HEADROOM_CHARS;
  const { payload, compacted } = compactMatterMaterial(rawPayload, matter.facts, ctx.at, budget, pinned);
  return prompt(
    "S3",
    [
      rules,
      guidance,
      awareness,
      promises,
      separate,
      timing,
      composition,
      pluginReply,
      contentPatch,
      progress.length && progressRules,
    ]
      .filter(Boolean)
      .join("\n") +
      readingRules(ctx) +
      (compacted ? "\n" + COMPACTION_NOTICE : ""),
    payload
  );
}

function blanketDismissal(text: string, name: string) {
  return text.split(/[，,。；;！!\n]/).some((part) => {
    const clause = part.replace(/\s+/g, "").replace(/^(?:当前|目前|现阶段|暂时|暂)/, "");
    return [name, "本人", "我"].some((owner) =>
      ["无需", "无须", "不需要", "没有需要", "未见需要"].some((prefix) => {
        const start = prefix + owner;
        return (
          clause.startsWith(start) &&
          /^(?:处理|跟进|决定|拍板|行动)(?:的事项|的事情)?$/.test(clause.slice(start.length))
        );
      })
    );
  });
}

export function judge(
  ctx: Context,
  analysis: Analysis,
  raw: unknown,
  isolateInvalidActions = true
): Judgment {
  // Unknown output metadata must not fall back to an ordinary, potentially
  // addressable action. Reject the malformed sibling without losing the task.
  const provided = raw && typeof raw === "object" && "actions" in raw ? raw.actions : undefined;
  const actions =
    Array.isArray(provided) && provided.length <= 64
      ? provided.filter(
          (action) =>
            !action ||
            typeof action !== "object" ||
            !("artifact" in action) ||
            judgmentSchema.shape.actions.element.safeParse(action).success
        )
      : undefined;
  const output = judgmentSchema.parse(actions ? { ...(raw as object), actions } : raw);
  const { matter: m } = ctx;
  const { myRequests, backgroundRequests } = requestsForOwner(ctx);
  const background = backgroundRequests.map((n) => fact(m, n));
  // A replay can ignore the prompt entirely. Drop the unwanted action before priority,
  // previews and duplicate-decision checks. Never let its imperative survive as prose.
  const value = backgroundRequests.length
    ? {
        ...output,
        actions: output.actions.filter(
          (a) =>
            !backgroundRequests.includes(a.request) &&
            !repeatsRoutine(a.title, fact(m, a.request), background)
        ),
        conclusion: "日常请求按本人要求仅作背景。",
        reasons: [],
      }
    : output;
  const selected = cited(m, value.refs);
  const present = currentText(ctx, value.conclusion, selected);
  grounded(present, supports(ctx, selected));
  const proof = replyEvidence(ctx);
  checkCompletion(present, selected, proof);
  const reasons = [...value.reasons];
  for (const reason of reasons) {
    const reasonText = currentText(ctx, reason, m.facts);
    grounded(reasonText, supports(ctx, m.facts));
    checkCompletion(reasonText, m.facts, proof);
  }
  const pending = !myRequests.length && !background.length ? pendingChoice(ctx, analysis) : undefined;
  const restore = pending && blanketDismissal(value.conclusion, ctx.me.name);
  const candidates: Candidate[] = [];
  const formatted: Observation[] = [];
  const isolatedActionErrors: unknown[] = [];
  const allowActionIsolation = isolateInvalidActions && value.actions.length > 1;
  for (const entry of value.actions) {
    try {
      const candidate = completeDescriptor(ctx, analysis, entry, value.actions);
      if (
        candidate.artifact &&
        (!candidate.refs.includes(candidate.request) ||
          !candidate.refs.every((n) => m.facts[n - 1]) ||
          !myRequests.includes(candidate.request))
      )
        continue;
      const ask = fact(m, candidate.request);
      check(
        candidate.refs.includes(candidate.request) && responsible(ask, ctx.me),
        "请求者或责任人不明确，不能归给本人"
      );
      const change = revisedDeadline(ctx, analysis, ask);
      const basis = cited(m, candidate.refs);
      if (analysis.separate && basis.some((f) => f.original.id !== ask.original.id)) continue;
      if (
        ctx.historyCheck?.status === "matched" &&
        ctx.historyCheck.fact === candidate.request &&
        candidate.kind === "todo" &&
        /查找|核对|查证|核实|调阅|回查|复查/.test(candidate.title) &&
        !/本期|本批|本次|比较|差异|回复|说明|报告|提交/.test(candidate.title)
      )
        continue;
      if (
        inactiveAssignment(ctx, ask) ||
        reviewOnly(candidate.title) ||
        !allowedCommitmentResult(ask, candidate.kind, candidate.target, candidate.artifact)
      )
        continue;
      if (!acceptsArtifact(ctx, analysis, candidate)) {
        reasons.push("分项依据或对象已变化，未准备该份成果");
        continue;
      }
      const normalized = preparation(candidate, ask, writingReady(analysis, basis, ctx.at));
      const deadline = ask.original.taskState?.deadline;
      const action = change
        ? applyDeadline(normalized, change)
        : deadline
          ? { ...normalized, due: deadline }
          : normalized;
      if (change) for (const f of cited(m, change.refs)) if (!basis.includes(f)) basis.push(f);
      const sources = supports(ctx, basis);
      if (ctx.historyCheck)
        currentText(
          ctx,
          [action.title, action.why, ...action.options.flatMap((o) => [o.text, o.impact])].join("。"),
          basis,
          false
        );
      grounded(action.title, sources);
      grounded(action.why, sources);
      checkCompletion(action.title + "。" + action.why, basis, proof);
      if (!change && action.due)
        check(
          action.due === deadline ||
            requested(ask).includes(action.due) ||
            basis.some(
              (f) =>
                f.claim.kind === "request" &&
                obligation(f) === obligation(ask) &&
                requested(f).includes(action.due)
            ),
          "期限必须逐字来自同一请求"
        );
      if (action.target) {
        fact(m, action.target);
        check(
          action.refs.includes(action.target) ||
            basis.some((f) => f.original.id === fact(m, action.target).original.id),
          "交付目标须有对应原件依据"
        );
      }
      if (action.kind === "decision") {
        check(
          action.options.length >= 2 &&
            unique(action.options.map((o) => o.text)).length === action.options.length,
          "决策必须有互不相同的选项"
        );
        for (const o of action.options) {
          grounded(o.text, sources);
          grounded(o.impact, sources);
          check(!/承诺|保证|届时|将于|我会|将会/.test(o.text), "选项不能附加本人承诺");
        }
        if (lacksBasis(ctx, ask, basis)) {
          reasons.push("只有核实请求，缺少可比较的明细或明确口径");
          continue;
        }
        const parent = supportingRequest(ctx, ask, basis);
        if (
          parent &&
          (resolvedByAuthority(ctx, parent) ||
            replied(m, parent) ||
            needsSentCheck(ctx, parent) ||
            value.actions.some(
              (other) =>
                other.kind === "decision" &&
                other.request !== action.request &&
                fact(m, other.request).original.id === parent.original.id
            ))
        )
          continue;
        if (resolvedByAuthority(ctx, ask)) continue;
      } else check(action.options.length === 0, "非决策不能附带拍板选项");
      if (replied(m, ask)) {
        reasons.push("已找到本人对这次请求的答复");
        continue;
      }
      if (needsSentCheck(ctx, ask)) {
        reasons.push("已发送范围未核实，暂不催办");
        continue;
      }
      if (
        action.kind === "document" &&
        !isMessage(action.artifact) &&
        (!writingForm(ask, action.artifact?.purpose) || !writingReady(analysis, basis, ctx.at))
      ) {
        reasons.push("文稿缺少明确写作要求或可核实的本期材料");
        continue;
      }
      if ((action.kind === "todo" || action.kind === "plan") && lacksBasis(ctx, ask)) {
        reasons.push("只有核实请求，缺少可比较的明细或明确口径");
        continue;
      }
      if (action.kind === "draft") {
        check(replyRequest(ask), "原文未明确要求回复，不能准备回信");
        const target = fact(m, action.target);
        check(
          target.original.id === ask.original.id && obligation(target) === obligation(ask),
          "必须回到本人收到的原邮件和同一请求"
        );
        if (canDispatchPluginReply(target.original)) {
          // Verified CLI/MCP plugin dispatch target attached by S0 connector
        } else if (target.original.mail?.direct) {
          if (target.original.mail.sentBySelf || !target.original.mail.message || !target.original.actor) {
            reasons.push("原邮件缺少可核实的回复位置");
            continue;
          }
        } else if (target.original.category === "mail") {
          const actor = target.original.actor.trim().toLowerCase();
          if (
            target.original.mail?.sentBySelf ||
            !actor ||
            actor === target.original.account.trim().toLowerCase()
          ) {
            reasons.push("原邮件缺少可核实的回复位置");
            continue;
          }
        } else {
          throw new Error("必须回到本人收到的原邮件和同一请求");
        }
      } else if (action.kind === "patch") {
        const target = fact(m, action.target).original;
        check(
          target.category === "workspace" && /\.(?:mdx?|txt|csv|tsv|rst|json)$/i.test(target.locator),
          "只能预览授权工作区内的纯文本修改"
        );
        const filename = target.title.replace(/\.[a-z0-9]+$/i, "");
        const matches = unique(
          m.facts
            .filter((f) => f.original.category === "workspace" && f.original.title === target.title)
            .map((f) => f.original.id)
        );
        const askText = requested(ask);
        check(filename && askText.includes(filename) && matches.length === 1, "无法唯一核对请求中的目标文件");
        const formatOnly = isFormatPatchRequest(askText);
        const contentEdit = isContentPatchRequest(askText);
        check(formatOnly || contentEdit, "没有要求修改格式或更新文件内容的明确依据");
        if (formatOnly && headingSatisfied(target.text, askText, target.title)) {
          formatted.push(ask, fact(m, action.target));
          continue;
        }
      } else check(!action.target, "非回复或文件预览不能绑定交付目标");
      if (action.priority === "low") continue;
      candidates.push(action);
    } catch (actionErr) {
      if (!allowActionIsolation) throw actionErr;
      isolatedActionErrors.push(actionErr);
    }
  }
  if (isolatedActionErrors.length > 0) {
    if (candidates.length === 0 && formatted.length === 0) {
      throw isolatedActionErrors[0];
    }
    reasons.push("已跳过未通过依据校验的附属行动建议");
  }
  // Do not silently repair a rejected, low-priority or malformed sibling.
  if (
    Array.isArray(provided) &&
    provided.length === actions?.length &&
    provided.length === candidates.length
  ) {
    candidates.push(...supplementalMessages(ctx, analysis, candidates));
  }
  // A choice can only narrow the independently verified, task-bound set.
  if (value.messageFacts) {
    const chosen = new Set(value.messageFacts);
    for (let i = candidates.length - 1; i >= 0; i--) {
      const a = candidates[i].artifact;
      if (a && isMessage(a) && !chosen.has(a.fact)) candidates.splice(i, 1);
    }
  }
  // Missing delivery evidence affects the wording too. No card plus an unsupported imperative is still a reminder.
  const unchecked = myRequests.map((n) => fact(m, n)).filter((f) => needsSentCheck(ctx, f));
  if (unchecked.length || reasons.includes("已发送范围未核实，暂不催办")) {
    const support = unique([...selected, ...unchecked].map((f) => f.view.id));
    const conclusion =
      "已发送邮件未核实，无法确认是否已回复。核实前暂停这项提醒。" +
      (candidates.length ? "另有可独立处理的事项，请查看下方建议。" : "");
    return { conclusion, reasons: ["其他已读材料已整理，可在正文和原件中核对"], candidates, support };
  }
  const receipts = background.length
    ? myRequests.flatMap((n) => {
        const ask = fact(m, n),
          receipt = receiptFor(m, ask);
        return receipt ? [ask, receipt] : [];
      })
    : proof.matches;
  // The user should be able to tell why a draft disappeared even if the model only mentioned
  // the reply in its internal reasons. Keep the evidence for both ends of that exact exchange.
  const formatStatus = "已核对原文件，指定标题的级别符合要求，无需重复修改。";
  const independent = background.length ? candidates[0] : undefined;
  const current =
    formatted.length && !candidates.length && formatted.length === 2 * value.actions.length
      ? formatStatus
      : restore
        ? pending.note
        : (independent?.title ?? value.conclusion);
  if (formatted.length && candidates.length) reasons.push(formatStatus);
  const summary =
    receipts.length && !/已.{0,9}(?:回信|回邮|回复|答复|回应|回覆|作答)/.test(current)
      ? "已在原邮件线程核实本人的回复。" + current
      : current;
  const insights = observedChanges(ctx, analysis, value.insights);
  const proofForTitle = independent ? cited(m, independent.refs) : [];
  const support = [...selected, ...receipts, ...formatted, ...proofForTitle].map((f) => f.view.id);
  if (restore) support.push(pending.ref);
  return {
    ...(insights.length ? { insights } : {}),
    conclusion: summary,
    candidates,
    support: unique(support),
    reasons: unique(pending ? reasons.filter((r) => !blanketDismissal(r, ctx.me.name)) : reasons),
  };
}
