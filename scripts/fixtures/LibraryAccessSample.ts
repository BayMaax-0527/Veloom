import { hash, key } from "../../packages/context-loom/src/core/Contracts.js";
import type { CoreState, LibraryDocument, TrackedMatter } from "../../packages/shared/src/LoomCoreTypes.js";
import { noon, owner, workspace } from "./CoreSamples.js";

export const rosterQuestion = "请按 15 人起草人才盘点的本批说明，如何处理候补？";

export function accessSample(project = "p") {
  const source = { ...workspace, account: project, selectionId: project };
  const paragraphs = ["本批仅上报正式 12 人，候补 3 人单列。", "下一期的活动地点在东楼。"].map((text, i) => ({
    text,
    human: false,
    id: key("anchor", i),
    digest: hash(text),
    revision: i + 2,
    refs: ["ref" + i],
    topic: i ? "活动地点" : "人才盘点",
  }));
  const doc: LibraryDocument = {
    id: "doc:" + key("roster"),
    revision: 9,
    title: "人才盘点口径",
    body: paragraphs.map((p) => p.text).join("\n\n"),
    author: "human",
    createdAt: noon,
    note: "内部修订记录",
    domain: "work",
    topic: "人才盘点",
    period: "本批",
    group: "运营",
    status: "current",
    role: "domain",
    paragraphs,
    evidence: paragraphs.map((p, i) => ({
      id: p.refs[0],
      source: source.source,
      locator: "原件路径/" + i,
      origin: "私有定位" + i,
      version: "v1",
      when: noon,
      actor: "当事人",
      title: "原始名册",
      quote: "原件引句 " + p.text,
      start: 0,
      end: 12,
      positions: [],
      type: "fact",
      subject: "人数",
      attribute: "正式",
      value: "12",
      effective: "本期",
    })),
    proposals: [],
    decisions: [],
    unknowns: [],
    reasons: [],
    links: [],
    matterIds: [],
    contextIds: [],
    conclusion: "未采纳的工作判断",
  };
  const p = paragraphs[0];
  const ref = { id: doc.id, anchor: p.id, revision: p.revision, digest: p.digest, refs: p.refs };
  const matter: TrackedMatter = {
    id: "track:" + key("track"),
    title: "运营人员培养",
    revision: 2,
    domain: "work",
    topic: "培养",
    group: "运营",
    summary: "分批轮岗",
    status: "active",
    updatedAt: noon,
    contextIds: [],
    documentRefs: [ref],
    participants: ["沈老师"],
    timeline: [{ when: noon, text: "启动实习生培训", kind: "milestone", ref }],
  };
  const state: CoreState = {
    options: {
      enabled: true,
      selection: { ...owner, projectIds: [project], rules: "" },
      revision: 7,
      provider: "api:one",
      model: "chosen",
      projects: [{ id: project, name: "培训", path: "/fixture" }],
      mail: [],
      sources: [source],
      chatInstances: { "api:one": "instance" },
    },
    library: [doc],
    documents: [],
    matters: [],
    actions: [],
    coverage: [
      {
        source: source.source,
        category: source.category,
        label: source.label,
        status: "complete",
        from: noon,
        until: noon,
        received: 1,
        blocks: 2,
        processed: 2,
        gaps: [],
      },
    ],
  };
  const target = {
    projectId: project,
    providerId: "api:one",
    modelId: "chosen",
    instanceId: "instance",
    scopeRevision: 7,
  };
  return { state, doc, p, matter, target };
}
