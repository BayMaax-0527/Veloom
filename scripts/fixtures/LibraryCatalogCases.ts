import type {
  CoreDocument,
  CoreProposal,
  CoreState,
  DocumentReference,
  LibraryDocument,
  TrackedMatter,
} from "../../packages/shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../packages/shared/src/LoomTypes.js";

const when = "2026-12-12T02:15:00Z";
const options: CoreState["options"] = {
  enabled: true,
  revision: 7,
  provider: "离线",
  model: "本地样本",
  projects: [],
  mail: [],
  selection: { name: "林青", role: "运营负责人", projectIds: [], mailIds: [], captures: false, rules: "" },
  sources: [{ source: "mail", category: "mail", domain: "work", label: "收件箱", account: "未联网" }],
};

function basic(id: string, title: string): CoreDocument {
  return {
    id,
    title,
    revision: 1,
    body: "",
    domain: "work",
    author: "model",
    note: "首次归纳",
    createdAt: when,
    topic: title,
    group: "运营组",
    period: "本季度",
    status: "current",
    conclusion: "",
    evidence: [],
    links: [],
    unknowns: [],
    reasons: [],
    decisions: [],
    proposals: [],
  };
}

function document(n: string, title: string, parts: string[]): LibraryDocument {
  const id = "doc:" + n.repeat(32);
  const paragraphs = parts.map((text, i) => ({
    id: String(i + 1).repeat(32),
    revision: 1,
    digest: (n + (i + 1)).repeat(32),
    human: false,
    refs: ["fact" + i],
    text,
  }));
  return {
    ...basic(id, title),
    role: "domain",
    body: parts.join("\n\n"),
    paragraphs,
    matterIds: [],
    contextIds: [],
    evidence: parts.map((quote, i) => ({
      id: "fact" + i,
      source: "mail",
      origin: "mail" + n,
      locator: "邮件 " + n,
      version: "a61724cb",
      title: title + " · 来信",
      actor: "张凡",
      when,
      quote,
      start: 0,
      end: quote.length,
      positions: ["第 " + (i + 1) + " 段"],
      type: "fact",
      subject: title,
      attribute: "进展",
      value: quote,
      effective: "",
    })),
  };
}

export function citation(doc: LibraryDocument, i: number): DocumentReference {
  const { id: anchor, revision, digest, refs } = doc.paragraphs[i];
  return { id: doc.id, anchor, revision, digest, refs };
}

function output(
  taskId: string,
  id: string,
  title: string,
  kind: CoreProposal["kind"],
  ref: DocumentReference
): CoreProposal {
  const body: Record<string, string> = {
    north: "北区同事好，烦请周五前补交本季度预算。人员成本请按正式名单统计，候补另列。",
    south: "南区同事好，目前还未收到本季度预算，请在周五前提交。候补人员请单列，谢谢。",
    west: "西区同事好，请核对本季度预算汇总表。若有异常项，请逐项说明原因，单独登记。",
    plan: "先汇总已确认的 9 份预算，候补人员单列。待两区补交、西区核实后，再确认汇总口径。",
    accept: "收到，届时我会参加本周评审会。",
  };
  return {
    taskId,
    id,
    title,
    kind,
    request: "request",
    refs: ref.refs,
    documentRefs: [ref],
    state: "preview",
    priority: "high",
    body: body[id] ?? "",
    target: "",
    risk: "",
    why: "请核对本期口径。",
    options: [],
    due: "周五",
    edited: false,
  };
}

function action(context: CoreDocument, primary: CoreProposal): LoomActionItem {
  return {
    actionId: primary.id,
    actionKind: "todo",
    title: primary.title,
    shortLabel: primary.title,
    origin: "ai",
    threadKey: context.id,
    domainScope: "work",
    projectId: "test",
    status: "pending",
    ownerPrincipal: "林青",
    reasoningView: {
      origin: "",
      goal: "",
      considerations: "",
      risks: [],
      simulationCheck: "",
      appliedRules: [],
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    fingerprint: "fixture",
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt: when,
    updatedAt: when,
  };
}

function tracked(n: string, title: string, contextIds: string[], refs: DocumentReference[]): TrackedMatter {
  return {
    id: "track:" + n.repeat(32),
    revision: 3,
    title,
    topic: title,
    group: "运营组",
    domain: "work",
    status: "active",
    updatedAt: when,
    participants: ["林青", "张凡"],
    contextIds,
    documentRefs: refs,
    summary: "12 个部门已收到 10 份，9 份可用，1 份待核，2 份尚未提交。",
    timeline: [{ when, text: "已核对本期候补人数，等待确认对外口径。", kind: "review", ref: refs[0] }],
  };
}

export function libraryCase() {
  const policy = document("1", "费用报销制度", [
    "## 适用范围\n覆盖自营及合作门店。",
    "交通补贴以月末登记记录为准。",
  ]);
  const roster = document("2", "年度预算人员口径", [
    "## 本批名单\n正式 12 人，另有候补 3 人。",
    "本批候补单列，按 **正式名单** 统计。",
    "会议地点改到二楼。",
  ]);
  const next = document("3", "下期预算人员口径", [roster.paragraphs[1].text]);
  const mail = document("4", "临时参会确认", ["请在今天下班前确认是否参加评审会。"]);
  const budget = document("5", "部门预算汇总办法", ["按部门提交，异常项单独登记。"]);
  const shared = citation(roster, 1),
    rules = citation(budget, 0),
    other = citation(next, 0);
  const review: CoreDocument = {
    ...basic("budget", "部门预算复核"),
    body: "本次核算使用本季度数据。",
    documentRefs: [shared, rules],
    conclusion: "先核对候补是否纳入预算，再向尚未提交的部门催办。",
    evidence: roster.evidence,
    decisions: ["按正式名单预汇总。"],
    unknowns: ["候补人员是否另计成本？"],
    proposals: [
      output("prepare", "primary", "完成本季度预算汇总", "todo", shared),
      output("prepare", "north", "北区催办", "draft", shared),
      output("prepare", "south", "南区催办", "draft", shared),
      output("prepare", "west", "西区核对", "draft", rules),
      output("prepare", "plan", "汇总方案", "plan", shared),
      output("check", "verify", "确认候补成本", "todo", shared),
    ],
  };
  const meeting: CoreDocument = {
    ...basic("meeting", "本周评审会"),
    documentRefs: [citation(mail, 0)],
    evidence: mail.evidence,
    conclusion: "主办方正在等待本人回复。",
    proposals: [output("reply", "accept", "回复参会邀请", "draft", citation(mail, 0))],
  };
  const operations = tracked("1", "年度经营预算", [review.id], [shared, rules]);
  const headcount = tracked("2", "人员成本测算", [review.id], [shared]);
  const future = tracked("3", "下期规划", [], [other]);
  headcount.summary = "正式名单 12 人，候补 3 人，等候确认成本计算方式。";
  future.summary = "下期人员统计沿用正式名单与候补分列的口径。";
  roster.matterIds = [operations.id, headcount.id];
  roster.contextIds = [review.id];
  budget.matterIds = [operations.id];
  budget.contextIds = [review.id];
  mail.contextIds = [meeting.id];
  next.matterIds = [future.id];
  const state: CoreState = {
    options: structuredClone(options),
    library: [policy, roster, next, mail, budget],
    matters: [operations, headcount, future],
    documents: [review, meeting],
    actions: [
      action(review, review.proposals[0]),
      action(review, review.proposals[5]),
      action(meeting, meeting.proposals[0]),
    ],
    coverage: [
      {
        source: "mail",
        category: "mail",
        label: "收件箱",
        status: "complete",
        from: "2026-11-12T02:15:00Z",
        until: when,
        received: 5,
        blocks: 8,
        processed: 8,
        gaps: [],
      },
    ],
  };
  return {
    state,
    policy,
    roster,
    next,
    mail,
    budget,
    shared,
    review,
    meeting,
    operations,
    headcount,
    future,
  };
}
