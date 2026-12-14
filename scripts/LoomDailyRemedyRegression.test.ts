import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { prepareChatMatters } from "../apps/desktop/src/ChatMatterReferences.js";
import { registerHooks } from "node:module";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { arrangeBrief, buildBrief } from "../packages/context-loom/src/core/Brief.js";
import { calendarConflicts, exactDue } from "../packages/context-loom/src/core/Conflicts.js";
import { iso, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import {
  orderCandidates,
  orderForPreparation,
  proposalTiming,
} from "../packages/context-loom/src/core/DutyTiming.js";
import type { Context } from "../packages/context-loom/src/core/Reasoning.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { briefTurnIssue, matterSelectionKey } from "../packages/shared/src/MatterAttachment.js";
import { addReference } from "../packages/ui/src/app/AppTypes.js";
import { currentBriefReply, stageBrief } from "../packages/ui/src/components/CoreBriefPanel.js";
import { sortTodoActions } from "../packages/ui/src/components/TodoCatalogControls.js";
import { mount, note } from "./fixtures/CoreChat.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, workspace, original } from "./fixtures/CoreSamples.js";

const imports = registerHooks({
  resolve(name, ctx, next) {
    return name === "./MainRuntime.js"
      ? {
          url: "data:text/javascript,export const assertInsideProject=()=>{throw Error('unexpected file read')}",
          shortCircuit: true,
        }
      : next(name, ctx);
  },
});
const { buildPromptBlocks } = await import("../apps/desktop/src/MainPromptBuilder.js").finally(() =>
  imports.deregister()
);

const at = (minutes: number) => iso(Date.parse(noon) + minutes * 60000);

function task(id: string, title: string, deadline: number | string): CoreDocument {
  const due = typeof deadline === "number" ? at(deadline) : deadline;
  const quote = "陈澈，请" + title + "，截止时间 " + due;
  return {
    id,
    revision: 1,
    title: "预算",
    body: "本季度预算",
    author: "model",
    createdAt: noon,
    note: "",
    domain: "work",
    period: "四季度",
    group: "运营",
    topic: "预算",
    status: "current",
    links: [],
    conclusion: "",
    unknowns: [],
    reasons: [],
    decisions: [],
    proposals: [
      {
        id,
        priority: "high",
        title,
        due,
        kind: "todo",
        taskId: "task-" + id,
        request: "req-" + id,
        refs: ["proof-" + id],
        why: "需本人核实",
        options: [],
        target: "",
        risk: "",
        body: "",
        edited: false,
        state: "preview",
      },
    ],
    evidence: [
      {
        id: "proof-" + id,
        source: workspace.source,
        locator: "来源" + id,
        version: "version",
        origin: id,
        when: at(-180),
        actor: "对接人",
        title: "新要求",
        quote,
        start: 0,
        end: quote.length,
        positions: [],
        type: "request",
        subject: "陈澈",
        attribute: "工作",
        value: title,
        effective: "",
      },
    ],
  };
}

function slot(title: string, start: number, end: number, privateEvent = false): StoredOriginal {
  return {
    ...original("仅限本人可见", title, { title }),
    id: title,
    origin: title,
    domain: privateEvent ? "personal" : "work",
    source: "calendar",
    collected: noon,
    category: "calendar",
    account: "fixture",
    calendar: { start: at(start), end: at(end), cancelled: false },
  };
}

test("Q31 a mixed instruction only parks the unambiguous local operations and preserves the original numbering", (t) => {
  const h = setUp(t);
  const docs = [task("a", "核对预算", 60), task("b", "确认批准", 120), task("c", "查看差异", 180)];
  const snapshot = briefSnapshot(buildBrief(h.journal, docs, noon));
  const arrange = (instruction: string) =>
    arrangeBrief(h.journal, docs, { op: "arrange", snapshot, instruction });
  assert.equal(arrange("第一项暂缓，如果第二项有新进展，第三项忽略").held.length, 0);
  assert.equal(arrange("第一项暂缓，第二项和第三项一起处理").held.length, 0);
  assert.throws(() => arrange("第一项暂缓，第一项看情况"), /编号/);
  const instruction = "第一项暂缓，第二项看情况，第三项忽略";
  const reply = arrange(instruction);
  assert.deepEqual(reply.held, [1, 3]);
  assert.deepEqual(
    reply.references.map((i) => i.position),
    [2]
  );
  const latest = buildBrief(h.journal, docs, noon);
  assert.deepEqual(
    latest.later.map((i) => [i.proposal, !!i.until]),
    [
      ["a", true],
      ["c", false],
    ]
  );
  const draft = stageBrief(latest, reply, instruction);
  assert.equal(draft.prompt, instruction);
  assert.deepEqual(
    draft.references.map((r) => [r.id, r.brief?.position]),
    [["loom2:b", 2]]
  );
  assert.equal(h.service.calls.length, 0);
});

test("Q31 independent duties in one context survive reorder and host checks, and lose only expired pins", async (t) => {
  const h = setUp(t);
  const first = task("one", "核对预算", 30),
    next = task("two", "提交汇总", 90);
  const documents = [
    {
      ...first,
      id: "x",
      proposals: [...first.proposals, ...next.proposals],
      evidence: [...first.evidence, ...next.evidence],
    },
  ];
  const brief = buildBrief(h.journal, documents, noon);
  const instruction = "全部按建议处理";
  const reply = arrangeBrief(h.journal, documents, {
    op: "arrange",
    snapshot: briefSnapshot(brief),
    instruction,
  });
  brief.items.reverse();
  const { references } = stageBrief(brief, reply, instruction);
  assert.equal(references.length, 2);
  const [a, b] = references;
  assert.deepEqual(references.reduce(addReference, [] as typeof references), references);
  assert.equal(addReference(references, note), references);
  assert.equal(briefTurnIssue(references, "api:test"), undefined);
  assert.ok(briefTurnIssue([a, a], "api:test"));
  assert.ok(briefTurnIssue([a, { ...b, brief: { ...b.brief!, position: 1 } }], "api:test"));
  assert.ok(briefTurnIssue([a, note], "api:test"));
  assert.ok(briefTurnIssue(references, "gemini"));
  const state = { options: { enabled: true, revision: brief.scope }, documents, brief };
  const rt = { loomCore: { overview: async () => state } } as unknown as MainRuntime;
  const matters = await prepareChatMatters(rt, references);
  assert.ok(matters);
  const row1 = matters.prompt(matterSelectionKey(a)),
    row2 = matters.prompt(matterSelectionKey(b));
  assert.match(row1, /原第 1 项。[\s\S]*核对预算/);
  assert.doesNotMatch(row1, /提交汇总/);
  assert.match(row2, /原第 2 项。[\s\S]*提交汇总/);
  assert.doesNotMatch(row2, /核对预算/);
  const prompt = await buildPromptBlocks(rt, {
    text: instruction,
    attachments: references,
    matters,
    projectRoot: "/sample",
  });
  const body = prompt.map((x) => (x.type === "text" ? x.text : "")).join("");
  assert.equal(body.split(row1).length, 2);
  assert.equal(body.split(row2).length, 2);
  assert.doesNotMatch(body, /proof-|来源|task-|req-/);
  await assert.rejects(prepareChatMatters(rt, [a, a]), /依据/);
  await assert.rejects(prepareChatMatters(rt, [a, { ...b, brief: { ...b.brief!, position: 1 } }]), /依据/);
  const justSecond = await prepareChatMatters(rt, [b]);
  brief.items.pop();
  await assert.rejects(matters.assertCurrent(), /依据/);
  await justSecond!.assertCurrent();
  const changed = currentBriefReply(brief, reply);
  assert.deepEqual(changed.skipped, [1]);
  assert.deepEqual(stageBrief(brief, changed, instruction).references, [b]);
});

test("Q31 real composer stages both duties. Losing one grant leaves the second at its original number", async (t) => {
  const h = await mount(t);
  const refs = ["a", "b"].map((letter, index) => ({
    ...note,
    brief: { signal: letter.repeat(32), position: index + 1, scope: 7, revision: 1 },
  }));
  const items = refs.map((i) => ({ matter: "x", id: i.brief.signal, revision: 1 }));
  const originalOverview = h.api.loom2.core.overview;
  h.api.loom2.core.overview = async () => ({
    ...(await originalOverview()),
    brief: { scope: 7, items: [...items] },
  });
  await act(async () => h.app.loom.refreshLoom2State());
  await act(async () => h.app.setAttachments(refs, "全部按建议处理"));
  assert.deepEqual(
    h.app.attachments.map((i) => i.brief?.position),
    [1, 2]
  );
  const firstKey = matterSelectionKey(refs[0]);
  await act(async () =>
    h.app.setAttachments((items) => items.filter((i) => matterSelectionKey(i) !== firstKey))
  );
  assert.deepEqual(
    h.app.attachments.map((i) => i.brief?.position),
    [2]
  );
  await act(async () => h.app.setAttachments(refs));
  items.shift();
  await act(async () => h.app.loom.refreshLoom2State());
  assert.deepEqual(
    h.app.attachments.map((i) => i.brief?.position),
    [2]
  );
  assert.equal(h.sent.length, 0);
  assert.doesNotMatch(JSON.stringify([...h.storage]), /样本内部|loom2:x/);
});

test("Q42 deadline mode sorts exact timestamps only. Preparation starts earlier without changing a deadline", (t) => {
  const h = setUp(t);
  const later = task("p", "连续90分钟核对预算", 150);
  const docs = [later, task("q", "提交明细", 60), task("r", "汇报差异", 120)];
  const lead = task("lead", "提前30天准备材料", 30 * 1440 + 20);
  const near = [task("s", "送审", 200), task("t", "讨论", 240), ...docs];
  for (const all of [
    [lead, ...near],
    [...near.reverse(), lead],
  ]) {
    const actions = listTasks(h.journal, all);
    assert.equal(actions.length, 6);
    assert.equal(actions[0].actionId, "lead");
    assert.equal(actions[0].dueAt, at(30 * 1440 + 20));
    assert.deepEqual(
      sortTodoActions(actions, "due").map((i) => i.actionId),
      ["q", "r", "p", "s", "t", "lead"]
    );
    assert.equal(buildBrief(h.journal, all, noon).items[0].proposal, "lead");
    const candidates = all.map((d, i) => ({
      ...d.proposals[0],
      artifact: undefined,
      request: i + 1,
      refs: [i + 1],
      cost: "low" as const,
      target: 0,
    }));
    const ctx = { matter: { facts: all.map((d) => ({ view: d.evidence[0] })) } } as unknown as Context;
    const work = candidates.map((c) => ({
      ctx,
      judgment: { candidates: [c], conclusion: "", reasons: [], support: [] },
    }));
    assert.equal(orderCandidates(ctx, candidates)[0].title, "提前30天准备材料");
    assert.equal(orderForPreparation(work)[0].judgment.candidates[0].id, "lead");
  }
  for (const due of ["周五", "2026-12-13", "2026-11-31 16:00"]) {
    assert.ok(!Number.isFinite(exactDue(due)));
    assert.ok(!listTasks(h.journal, [task("s", "核对", due)])[0].dueAt);
  }
  const [issue] = calendarConflicts([slot("会议", 0, 20)], [lead], noon);
  assert.match(issue.detail, /开始准备前/);
  assert.equal(issue.end, at(20));
  assert.deepEqual(
    calendarConflicts([slot("会议", 0, 20)], [task("later", "提前30天准备材料", 34 * 1440)], noon),
    []
  );
});

test("Q36 uninterrupted work uses quoted durations, never guessed from an AI title or an elapsed deadline", () => {
  const events = [slot("讨论", 30, 60), slot("协调", 90, 120)];
  for (const title of ["连续90分钟核对预算", "连续1.5小时核对预算", "连续37分钟核对预算"]) {
    const doc = task("p", title, 150);
    const [issue] = calendarConflicts(events, [doc], noon);
    assert.equal(issue.kind, "capacity");
    assert.match(issue.detail, /最长连续 30 分钟.*需连续 (90|37) 分钟/);
    assert.equal(calendarConflicts(events, [doc], at(1))[0].id, issue.id);
    assert.deepEqual(calendarConflicts([slot("会议", 90, 150)], [doc], noon), []);
    assert.doesNotMatch(
      JSON.stringify(calendarConflicts(events, [{ ...doc, domain: "personal" }], noon)),
      /核对预算|90 分钟|37 分钟/
    );
  }
  for (const title of [
    "90分钟内核对预算",
    "无需连续90分钟核对预算",
    "讨论预算。另请李明连续90分钟核对",
    "如果需要连续90分钟请回复",
  ]) {
    const doc = task("p", title, 150);
    doc.proposals[0].title = "连续90分钟核对预算";
    assert.equal(proposalTiming(doc, doc.proposals[0]).continuous, 0);
    assert.deepEqual(calendarConflicts(events, [doc], noon), []);
  }
});

test("Q36 an explicit heavy review sequence can suggest preparation quietly. A full gap remains a full gap", () => {
  const doc = task("p", "连续90分钟核对预算", 150);
  const [issue] = calendarConflicts([slot("高强度评审一", 0, 30), slot("高强度评审二", 30, 60)], [doc], noon);
  assert.ok(issue.quiet);
  assert.equal(issue.priority, "normal");
  assert.match(issue.detail, /仍有完整空档/);
  assert.doesNotMatch(issue.detail, /疲劳|不足|改期/);
  assert.deepEqual(calendarConflicts([slot("周会", 0, 30), slot("沟通", 30, 60)], [doc], noon), []);
  assert.deepEqual(
    calendarConflicts([slot("高强度评审一", 0, 30, true), slot("高强度评审二", 30, 60, true)], [doc], noon),
    []
  );
});
