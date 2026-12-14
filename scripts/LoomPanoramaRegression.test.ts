import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  CoreDocument,
  CoreInsight,
  CoreProgress,
  CoreProposal,
  EvidenceView,
  SourceCoverage,
} from "../packages/shared/src/LoomCoreTypes.js";
import { panorama, periodOf, type PanoramaContext } from "../packages/ui/src/components/CorePanorama.js";
import { LoomStarMapCanvas } from "../packages/ui/src/components/LoomStarMapCanvas.js";

const at = Date.parse("2026-12-12T08:00:00.000Z");
const ago = (days: number, offset = 0) => new Date(at - days * 86_400_000 + offset).toISOString();
const progress: CoreProgress = {
  stage: "S4",
  status: "completed",
  runId: "r",
  startedAt: ago(0),
  finishedAt: ago(0, 30_000),
  issues: [],
  calls: [],
  scopeRevision: 3,
};
const context: PanoramaContext = {
  progress,
  owner: "陈澈",
  scopeRevision: 3,
  visibleActions: new Set(["approve"]),
};
const box: SourceCoverage = {
  category: "mail",
  source: "box",
  from: ago(30),
  until: ago(0),
  status: "complete",
  label: "合成来信",
  received: 1,
  processed: 1,
  blocks: 1,
  gaps: [],
};
const file: SourceCoverage = { ...box, category: "workspace", source: "drive", label: "项目" };
const sources = [box, file];
const first: EvidenceView = {
  id: "older",
  type: "open",
  source: "drive",
  origin: "a",
  title: "试点说明.md",
  when: ago(14),
  attribute: "人数",
  value: "60 人",
  quote: "旧口径为 60 人。",
  positions: ["旧版本定位"],
  locator: "文件位置",
  actor: "",
  subject: "",
  effective: "",
  start: 0,
  end: 10,
  version: "v1",
};
const request: EvidenceView = {
  ...first,
  id: "ask",
  origin: "b",
  type: "request",
  when: ago(1),
  subject: "陈澈",
  source: "box",
  actor: "李树",
  title: "核对要求",
  quote: "陈澈，请周四前确认是否按 40 人试点。",
  value: "确认是否按 40 人试点",
};
const suggestion: CoreProposal = {
  id: "approve",
  request: "obligation",
  kind: "decision",
  title: "按哪份名单试点？",
  priority: "high",
  why: "来信点名",
  due: "周四前",
  refs: ["older", "ask"],
  options: [],
  target: "",
  body: "草稿正文",
  risk: "",
  state: "pending",
  edited: false,
};
const doc: CoreDocument = {
  id: "pilot",
  title: "渠道组 · 北辰试点",
  topic: "北辰试点",
  group: "渠道组",
  period: "",
  status: "current",
  domain: "work",
  author: "model",
  revision: 1,
  body: "正文提到姓名",
  createdAt: ago(0),
  note: "首次归纳",
  evidence: [first, request],
  conclusion: "人数仍需决定。",
  links: [{ left: first.id, right: request.id, relation: "conflict", why: "说明书和来信中的人数不同。" }],
  reasons: [],
  unknowns: [],
  decisions: [],
  proposals: [suggestion],
  lookback: {
    source: "drive",
    when: ago(120),
    checkedAt: ago(0),
    status: "matched",
    request: "old",
    quote: "早期证据片段",
  },
};
const insight: CoreInsight = { kind: "risk", note: "复验只剩一天。", refs: ["ask"] };
const observer: CoreDocument = {
  ...doc,
  id: "observer",
  topic: "复验安排",
  title: "复验安排",
  insights: [insight],
  proposals: [],
  links: [],
  evidence: [{ ...request, subject: "李树" }],
  conclusion: "进度已调整。",
};
function render(documents: CoreDocument[], options: PanoramaContext = context, focused?: string) {
  return renderToStaticMarkup(
    createElement(LoomStarMapCanvas, { documents, sources, open() {}, focus() {}, focused, ...options })
  );
}

test("Panorama uses the run as-of time and original dates, never edit, finish or lookback dates", () => {
  for (const [when, expected] of [
    [ago(0), "recent"],
    [ago(7, 1), "recent"],
    [ago(7), "background"],
    [ago(30), "background"],
    [ago(30, -1), "other"],
    [ago(0, 1), "other"],
    ["bad-time", "other"],
  ])
    assert.equal(periodOf(when, at), expected, when);
  const previous = {
    ...observer,
    evidence: [{ ...request, when: ago(7) }],
    createdAt: ago(0, 1),
    author: "human" as const,
  };
  const old = panorama([previous], sources, context);
  assert.equal(old.notes.length, 0);
  assert.equal(old.matters[0].period, "background");
  assert.equal(old.matters[0].latest, ago(7));
  const html = render([previous]);
  assert.match(html, /第 8 至 30 天 · 背景/);
  assert.doesNotMatch(html, /近 7 天要点|复验只剩一天|早期证据片段/);
  const dirty = {
    ...previous,
    evidence: [
      { ...request, when: "invalid" },
      { ...first, when: ago(0, 1) },
    ],
  };
  assert.match(render([dirty]), /原件时间待核实/);
  assert.doesNotMatch(render([dirty]), /Invalid Date|近 7 天要点/);
  const mixed = render([doc]);
  assert.match(mixed, /背景 · 工作区/);
  assert.match(mixed, /历史原件已核对/);
  assert.doesNotMatch(mixed, /早期证据片段|草稿正文|陈澈|原件时间待核实/);
  assert.match(render([{ ...doc, lookback: { ...doc.lookback!, status: "unavailable" } }]), /历史原件未核实/);
});

test("A personal shortcut needs a current, visible proposal and its recent request. Attributes, roles and mentions do not assign work", () => {
  const mine = (d: CoreDocument, ctx: PanoramaContext = context, via = sources) =>
    panorama([d], via, ctx).mine;
  assert.equal(mine(doc)[0].request.id, request.id);
  assert.equal(mine(observer).length, 0);
  assert.equal(mine(doc, { ...context, owner: "" }).length, 0);
  assert.equal(mine(doc, { ...context, visibleActions: new Set() }).length, 0);
  for (const part of [{ type: "fact" }, { subject: "李树" }, { subject: "" }, { when: ago(9) }]) {
    assert.equal(mine({ ...doc, evidence: [first, { ...request, ...part }] }).length, 0);
  }
  for (const category of ["sent", "chat"] as const) {
    assert.equal(mine(doc, context, [{ ...box, category }, file]).length, 0);
  }
  assert.equal(mine({ ...doc, evidence: [first, { ...request, subject: "您" }] }).length, 1);
  assert.equal(mine({ ...doc, evidence: [first, { ...request, subject: "您", source: "drive" }] }).length, 0);
  for (const refs of [[], ["older"], ["ask", "absent"]]) {
    assert.equal(mine({ ...doc, proposals: [{ ...suggestion, refs }] }).length, 0);
  }
  const other = render([observer]);
  assert.match(other, /组织动向/);
  assert.match(other, /仅供了解/);
  assert.doesNotMatch(other, /与你有关|本人处理|待你拍板/);
});

test("Cross-source explanations must have an actual link across distinct originals and current references", () => {
  const compared = (d: CoreDocument) => panorama([d], sources, context).compared;
  assert.deepEqual(
    compared(doc)?.evidence.map((e) => e.id),
    ["older", "ask"]
  );
  assert.equal(compared({ ...doc, links: [] }), undefined);
  assert.equal(compared({ ...doc, evidence: [first, { ...request, origin: "a" }] }), undefined);
  assert.equal(compared({ ...doc, evidence: [first, { ...request, source: "drive" }] }), undefined);
  assert.equal(compared({ ...doc, links: [{ ...doc.links[0], right: "missing" }] }), undefined);
  assert.equal(compared({ ...doc, evidence: [first, { ...request, when: ago(12) }] }), undefined);
  const corrected = { ...doc, id: "second", links: [{ ...doc.links[0], relation: "correction" as const }] };
  assert.equal(panorama([doc, corrected], sources, context).compared?.doc.id, corrected.id);
  const html = render([doc]);
  assert.match(html, /说明书和来信中的人数不同/);
  assert.match(html, /查看北辰试点的原文 · 背景 · 工作区/);
  assert.match(html, /查看北辰试点的原文 · 收件箱/);
});

test("Organization observations use exact refs, group repeated notes and never consume or manufacture proposals", () => {
  const item = {
    ...observer,
    evidence: [first, request],
    insights: [
      { ...insight, kind: "goal" as const, note: "本月完成验证。" },
      { ...insight, kind: "opportunity" as const, note: "可共用展台。" },
      { ...insight, kind: "problem" as const, note: "项目缺少排期。" },
      { ...insight, note: "关系残缺", refs: ["ask", "wrong"] },
      { ...insight, note: "仅有旧依据", refs: ["older"] },
      { ...insight, refs: ["ask", "older", "ask"] },
      insight,
    ],
  };
  const before = JSON.stringify(item);
  const view = panorama([item], sources, context);
  assert.deepEqual(
    view.notes.map((n) => n.insight.kind),
    ["risk", "problem", "opportunity", "goal"]
  );
  assert.deepEqual(
    view.notes[0].evidence.map((e) => e.id),
    ["ask", "older"]
  );
  assert.equal(view.mine.length, 0);
  const html = render([item]);
  assert.match(html, /其他 2 条动向/);
  assert.match(html, /可共用展台/);
  assert.doesNotMatch(html, /关系残缺|仅有旧依据|与你有关/);
  assert.equal(JSON.stringify(item), before);
});

test("Unverified reads, pending decisions or stale grants cannot become confident highlights", () => {
  for (const status of ["failed", "running", "cancelled", "interrupted"] as const) {
    assert.doesNotMatch(
      render([doc, observer], { ...context, progress: { ...progress, status } }),
      /近 7 天要点/
    );
  }
  for (const scope of [{ progress: undefined }, { scopeRevision: 4 }]) {
    assert.doesNotMatch(render([doc, observer], { ...context, ...scope }), /近 7 天要点/);
  }
  assert.doesNotMatch(
    render([
      { ...doc, pendingStage: "S3" },
      { ...observer, status: "pending" },
    ]),
    /近 7 天要点/
  );
  assert.doesNotMatch(render([{ ...doc, proposals: [{ ...suggestion, state: "changed" }] }]), /近 7 天要点/);
  for (const scope of [
    { retained: true },
    { paused: true },
    { next: "more" },
    { processed: 0 },
    { gaps: ["omitted"] },
    { status: "partial" as const },
    { until: ago(1) },
    { from: ago(0) },
  ]) {
    const result = panorama([doc, observer], [{ ...box, ...scope }, file], context);
    assert.equal(result.mine.length + result.notes.length, 0);
    assert.equal(result.compared, undefined);
  }
  const partial = render([doc, observer], { ...context, progress: { ...progress, status: "partial" } });
  assert.match(partial, /仅据已读部分/);
});

test("Personal and marked-sensitive matters retain discreet detail and urgency controls without text leakage", () => {
  for (const fields of [
    { domain: "personal" as const },
    { risk: "保密原因" },
    { lookback: { ...doc.lookback!, risk: "历史保密原因" } },
  ]) {
    const html = render([{ ...doc, ...fields, insights: [insight] }]);
    assert.doesNotMatch(
      html,
      /北辰试点|渠道组|试点说明|核对要求|按哪份名单|周四前|人数仍需|复验只剩一天|保密原因|早期证据|说明书和来信|近 7 天要点/
    );
    assert.match(html, /查看个人事项|查看敏感事项/);
    assert.match(html, /重要/);
    assert.match(html, /需要拍板/);
  }
  assert.doesNotMatch(
    render([{ ...doc, proposals: [{ ...suggestion, risk: "外发范围" }] }]),
    /近 7 天要点|外发范围/
  );
  assert.doesNotMatch(
    render([
      { ...doc, status: "history" },
      { ...observer, status: "restricted" },
    ]),
    /北辰试点|复验安排/
  );
});

test("Shortcuts are bounded while all urgent proposals remain reachable and focus filters the complete overview", () => {
  const urgent = Array.from({ length: 7 }, (_, n) => ({
    ...doc,
    id: "matter" + n,
    topic: "事项" + n,
    title: "事项" + n,
    proposals: [{ ...suggestion, id: "urgent" + n, title: "紧急决定" + n, priority: "critical" as const }],
  }));
  const options = { ...context, visibleActions: new Set(urgent.map((d) => d.proposals[0].id)) };
  const all = [observer, doc, ...urgent];
  const result = panorama(all, sources, options);
  assert.equal(result.mine.length, 3);
  assert.equal(result.matters.length, all.length);
  const html = render(all, options);
  assert.equal(html.match(/紧急决定\d/g)?.length, 7);
  assert.ok(html.indexOf("紧急决定6") < html.indexOf("按哪份名单"));
  const focus = render(all, options, "urgent3");
  assert.match(focus, /紧急决定3/);
  assert.match(focus, /回到全景/);
  assert.doesNotMatch(focus, /复验安排|北辰试点|紧急决定0|紧急决定6/);
});

test("Generic conflicts show comparable original amounts without disclosing names or inventing a conclusion", () => {
  const generic = { ...doc, links: [{ ...doc.links[0], why: "同一事项的另一项依据" }] };
  const html = render([generic]);
  assert.match(html, /工作区提到 60 人，收件箱提到 40 人，需核对。/);
  assert.doesNotMatch(html, /陈澈|请周四|同一事项的另一项依据/);
  assert.match(render([doc]), /说明书和来信中的人数不同。/);
  assert.doesNotMatch(render([{ ...generic, risk: "内部资料" }]), /60 人|40 人|同一事项的另一项依据/);
  for (const quote of [
    "需再核准",
    "人数不是40人",
    "约40人",
    "大于30人且小于40人",
    "130,040人",
    "40件",
    "60人",
    "30至40人",
  ]) {
    const other = render([{ ...generic, evidence: [first, { ...request, quote }] }]);
    assert.match(other, /同一事项的另一项依据/, quote);
    assert.doesNotMatch(other, /工作区提到|收件箱提到/, quote);
  }
});
