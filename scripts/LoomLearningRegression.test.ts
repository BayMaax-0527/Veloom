import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import type { MemoryInput, MemoryView } from "../packages/shared/src/LoomMemoryTypes.js";
import { CoreLearning, CorePlanMap, useLearning } from "../packages/ui/src/components/CoreLearning.js";

const plan: CoreProposal = {
  id: "plan",
  kind: "plan",
  request: "ask",
  priority: "normal",
  refs: [],
  target: "",
  due: "",
  options: [],
  title: "本期汇报",
  why: "复盘差异",
  state: "preview",
  risk: "仅限内部",
  edited: true,
  body: "## 目标\n复盘本季度变化。\n路径：分渠道统计；复核退单。\n**未决点：** 是否包含代销？\n风险：订单跨期。",
};
const owner: MemoryView = {
  id: "a".repeat(32),
  kind: "correction",
  active: false,
  canUndo: true,
  risk: "仅限本人",
  text: "本次采用直营口径",
  createdAt: "2026-11-02T08:00:00Z",
};
const prior: MemoryView = {
  ...owner,
  id: "b".repeat(32),
  kind: "preference",
  text: "先看异常",
  fromPeriod: "2026年10月",
  active: true,
  canUndo: false,
};
const doc: CoreDocument = {
  id: "x",
  title: "复盘",
  body: "内部原文",
  revision: 4,
  period: "2026年11月",
  group: "甲部门",
  topic: "汇报",
  author: "model",
  status: "current",
  note: "",
  createdAt: owner.createdAt,
  evidence: [],
  domain: "work",
  links: [],
  conclusion: "无需审批",
  decisions: ["另一个决定"],
  unknowns: ["无关的疑问"],
  reasons: [],
  proposals: [plan],
  memory: [owner, prior],
};
const map = (current = doc, proposal = plan) =>
  renderToStaticMarkup(createElement(CorePlanMap, { doc: current, proposal }));
const feedback = (current = doc, disabled = false) =>
  renderToStaticMarkup(createElement(CoreLearning, { doc: current, disabled, onRefresh: async () => {} }));

test("Plan map starts folded, uses only the current plan, and puts questions and risks ahead of steps", () => {
  const html = map();
  assert.match(html, /方案导图.*v4.*本人已修改.*可能含敏感信息/);
  assert.doesNotMatch(html, / open|内部原文|另一个决定|无关的疑问|本次采用直营口径|<button|<a /);
  const sequence = ["是否包含代销？", "订单跨期。", "复盘本季度变化。", "分渠道统计", "复核退单。"];
  let at = -1;
  for (const value of sequence) {
    assert.ok(html.indexOf(value) > at, value);
    at = html.indexOf(value);
  }
});

test("Plan map rejects stale, detached, pending and non-plan previews, even when the ids match", () => {
  for (const status of ["restricted", "pending", "history"] as const)
    assert.equal(map({ ...doc, status }), "");
  assert.equal(map({ ...doc, proposals: [] }), "");
  for (const changes of [
    { request: "other" },
    { id: "next" },
    { title: "旧版" },
    { body: "旧稿" },
    { state: "changed" },
    { state: "pending" },
    { edited: false },
    { kind: "draft" },
  ] as const) {
    const changed = { ...plan, ...changes };
    assert.equal(map(doc, changed), "");
    assert.equal(map({ ...doc, proposals: [changed] }), "");
  }
  for (const patch of [
    { state: "pending" },
    { state: "changed" },
    { kind: "decision" },
    { body: "   " },
  ] as const) {
    const changed = { ...plan, ...patch };
    assert.equal(map({ ...doc, proposals: [changed] }, changed), "");
  }
});

test("Plan excerpts keep numbers and escaped text, bound length, and never invent a missing decision", () => {
  const render = (body: string) => {
    const current = { ...plan, body, risk: "", edited: false };
    return map({ ...doc, proposals: [current], revision: 7 }, current);
  };
  const html = render("目标：控制在 2.5 万内；路径：<script>撤销</script>；风险：无回执；未决点：发给谁？");
  assert.match(html, /v7.*AI 建议/);
  assert.match(html, /2\.5 万内/);
  assert.match(html, /&lt;script&gt;撤销/);
  assert.doesNotMatch(html, /<script>|可能含敏感/);
  assert.ok(html.indexOf("发给谁？") > 0 && html.indexOf("无回执") > html.indexOf("发给谁？"));
  const long = render("核对本期承诺" + "📄".repeat(9000) + "\n二\n三\n四");
  assert.doesNotMatch(long, /待确认|风险|�/);
  assert.match(long, /要点.*核对本期承诺.*….*另有 2 项/);
  assert.ok(long.length < 1400);
});

test("Inline sentences and numbered markdown headings keep decision priority without changing signed amounts", () => {
  const current = {
    ...plan,
    body: "## 一、目标\n压降费用。风险：不可提前结算。未决点：本月是否结转？\n2.执行路径\n- 2.5 万元\n【风险】：避免重复计入。",
  };
  const html = map({ ...doc, proposals: [current] }, current);
  assert.match(
    html,
    /待确认.*本月是否结转？.*风险.*不可提前结算。.*避免重复计入。.*目标.*压降费用。.*路径.*- 2\.5 万元/
  );
  assert.doesNotMatch(html, /：避免重复计入|一、目标|2\.执行路径/);
});

test("Feedback is optional, hides private wording in its summary, and only offers undo on the original user entry", () => {
  const html = feedback();
  assert.match(html, /<summary>纠正与反馈 · 2<\/summary>/);
  assert.match(html, /maxlength="240"/i);
  assert.doesNotMatch(html, / open|href=|<form|外发指令/);
  assert.match(html, /可能含敏感信息，请核对外发范围.*仅限本人.*本次采用直营口径/);
  assert.match(html, /已不再参考/);
  assert.match(html, /2026年10月.*先看异常/);
  assert.equal(html.match(/>撤销<\/button>/g)?.length, 1);
  for (const status of ["pending", "history"] as const) {
    assert.match(feedback({ ...doc, status }), />撤销<\/button>/);
  }
  assert.equal(feedback({ ...doc, status: "restricted" }), "");
  assert.match(feedback(doc, true), /disabled=""[^>]*>撤销<\/button>/);
  assert.match(feedback(doc, true), /<textarea[^>]*readonly=""/i);
});

test("An optional gap only appears inside feedback, at most once, without a new action or a required answer", () => {
  const base: CoreDocument = {
    ...doc,
    proposals: [],
    memory: [],
    decisions: [],
    unknowns: ["本期是否包含代销？", "负责人是否有调整？"],
  };
  const review = (current: CoreDocument) =>
    renderToStaticMarkup(
      createElement(CoreLearning, {
        doc: current,
        disabled: false,
        expanded: true,
        onRefresh: async () => {},
      })
    );
  const text = review(base);
  assert.match(text, /可选补充.*本期是否包含代销/);
  assert.doesNotMatch(text, /负责人是否|请回复|需要回答|required=|role="alert"/);
  assert.equal(text.match(/<button/g)?.length, 1);
  assert.match(text, /不创建待办/);
  assert.doesNotMatch(feedback(base), /本期是否/);
  for (const change of [
    { memory: [{ ...owner, active: true }] },
    { decisions: ["已决定"] },
    { proposals: [{ ...plan, kind: "decision" as const }] },
    { status: "restricted" as const },
    { status: "history" as const },
    { status: "pending" as const },
    { pendingStage: "S4" as const },
    { unknowns: ["请立即发给负责人。", "", "x".repeat(100)] },
  ])
    assert.doesNotMatch(review({ ...base, ...change }), /可选补充|本期是否|请立即/);
});

// Validate real React state changes without mounting a browser or loading the desktop shell.
async function start(t: TestContext) {
  const requests: MemoryInput[] = [];
  const effects = {
    write: async (_input: MemoryInput) => {},
    read: async () => {},
  };
  let refreshes = 0;
  const noop = () => {};
  const events = { addEventListener: noop, removeEventListener: noop };
  const window = {
    ...events,
    HTMLIFrameElement: class {},
    veloom: {
      loom2: {
        core: {
          async remember(input: MemoryInput) {
            requests.push(input);
            await effects.write(input);
          },
        },
      },
    },
  };
  const document = { ...events, nodeType: 9, defaultView: window, activeElement: null };
  const globals = { document, window, IS_REACT_ACT_ENVIRONMENT: true };
  const before = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const root = createRoot({
    ...events,
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: document,
  } as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  let ui!: ReturnType<typeof useLearning>;
  function Host(props: { doc: CoreDocument; disabled: boolean }) {
    ui = useLearning({
      ...props,
      onRefresh: async () => {
        refreshes++;
        await effects.read();
      },
    });
    return null;
  }
  async function render(item: CoreDocument, disabled = false) {
    await act(async () => root.render(createElement(Host, { key: item.id, doc: item, disabled })));
  }
  await render(doc);
  return {
    get ui() {
      return ui;
    },
    get reads() {
      return refreshes;
    },
    requests,
    effects,
    render,
  };
}

test("Same correction retries once with its original identity. A failed refresh cannot repeat the write", async (t) => {
  const h = await start(t);
  h.effects.write = async () => {
    throw Error("Error invoking remote method 'remember': Error: 写入中断");
  };
  await act(async () => h.ui.write("  只统计直营  "));
  await act(async () => Promise.all([h.ui.submit(), h.ui.submit()]).then(() => {}));
  assert.equal(h.requests.length, 1);
  assert.equal(h.reads, 0);
  assert.equal(h.ui.error, "写入中断");
  assert.equal(h.ui.text, "  只统计直营  ");
  h.effects.write = async () => {};
  h.effects.read = async () => {
    throw Error("刷新失败");
  };
  await act(async () => h.ui.submit());
  assert.deepEqual(h.requests[1], h.requests[0]);
  assert.equal(h.ui.text, "");
  assert.equal(h.ui.reload, true);
  assert.equal(h.ui.notice, "已记录");
  await act(async () => h.ui.submit(owner.id));
  h.effects.read = async () => {};
  await act(async () => h.ui.retryRefresh());
  assert.equal(h.reads, 2);
  assert.equal(h.requests.length, 2);
  assert.equal(h.ui.blocked, false);
  assert.equal(h.ui.error, "");
});

test("A rejected revision keeps the user's words until explicitly checked against the new version", async (t) => {
  const h = await start(t);
  h.effects.write = async () => {
    throw Error("事项版本已变化，核对后再保存");
  };
  await act(async () => {
    h.ui.select("goal");
    h.ui.write("今年优先降低退单率");
  });
  await act(async () => h.ui.submit());
  assert.equal(h.ui.reload, true);
  await act(async () => h.ui.retryRefresh());
  await h.render({ ...doc, revision: 5 });
  assert.equal(h.ui.stale, true);
  await act(async () => h.ui.write("今年优先降低退款率"));
  await act(async () => h.ui.submit());
  assert.equal(h.requests.length, 1);
  assert.equal(h.ui.kind, "goal");
  await act(async () => h.ui.acceptVersion());
  h.effects.write = async () => {};
  await act(async () => h.ui.submit());
  const { requestId, ...data } = h.requests[1];
  assert.notEqual(requestId, h.requests[0].requestId);
  assert.deepEqual(data, { id: doc.id, revision: 5, kind: "goal", text: "今年优先降低退款率" });
});

test("Undo carries only the user entry and document revision. It preserves an unrelated draft", async (t) => {
  const h = await start(t);
  await h.render({ ...doc, status: "pending" });
  await act(async () => {
    h.ui.select("preference");
    h.ui.write("按周汇总");
  });
  for (const id of [prior.id, "unknown", owner.id]) await act(async () => h.ui.submit(id));
  assert.equal(h.requests.length, 1);
  const { requestId, ...data } = h.requests[0];
  assert.ok(requestId);
  assert.deepEqual(data, { kind: "undo", entry: owner.id, id: doc.id, revision: 4 });
  assert.equal(h.ui.text, "按周汇总");
  await h.render({ ...doc, revision: 5, memory: [prior] });
  assert.equal(h.ui.stale, true);
  await act(async () => h.ui.submit(owner.id));
  assert.equal(h.requests.length, 1);
});

test("Feedback distinguishes reported adoption, dispatch, efficacy, and failure with no task or model path", async (t) => {
  const h = await start(t);
  const kinds = ["adopted", "sent", "success", "failure", "preference", "correction"] as const;
  for (const kind of kinds) {
    await act(async () => {
      h.ui.select(kind);
      h.ui.write("  本人的一句原话  ");
    });
    await act(async () => h.ui.submit());
  }
  assert.deepEqual(
    h.requests.map(({ requestId, ...data }) => data),
    kinds.map((kind) => ({ kind, id: doc.id, revision: 4, text: "本人的一句原话" }))
  );
  assert.equal(new Set(h.requests.map((input) => input.requestId)).size, kinds.length);
  assert.equal(h.reads, kinds.length);
});

test("Blank, excessive or disabled input cannot write. Changing matter during a request isolates the late response", async (t) => {
  const h = await start(t);
  for (const text of ["   ", "字".repeat(241)]) {
    await act(async () => h.ui.write(text));
    await act(async () => h.ui.submit());
  }
  await act(async () => h.ui.write("本次单独说明"));
  await h.render(doc, true);
  await act(async () => h.ui.submit());
  await act(async () => h.ui.submit(owner.id));
  assert.equal(h.requests.length, 0);
  await h.render(doc);
  let release!: () => void;
  h.effects.write = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  let write!: Promise<void>;
  await act(async () => {
    write = h.ui.submit();
  });
  assert.equal(h.ui.blocked, true);
  await h.render({ ...doc, id: "next" });
  assert.equal(h.ui.text, "");
  await act(async () => h.ui.write("另一事项的说明"));
  await act(async () => {
    release();
    await write;
  });
  assert.equal(h.ui.text, "另一事项的说明");
  assert.equal(h.ui.notice, "");
  assert.equal(h.reads, 0);
  assert.equal(h.requests.length, 1);
});
