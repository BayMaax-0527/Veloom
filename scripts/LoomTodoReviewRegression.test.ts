import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const renderer = `
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "./packages/ui/src/styles/Theme.css";
import "./packages/ui/src/components/LoomCore.css";
import "./packages/ui/src/components/FileWorkspace.css";
import { MatterCorrectionProvider } from "./packages/ui/src/components/MatterCorrection";
import { TodoReviewHubView } from "./packages/ui/src/components/TodoReviewHubView";
import { buildLoomCatalog } from "./packages/ui/src/components/LoomCatalog";
import { flushAllAutoSaves } from "./packages/ui/src/components/AutoSaveRegistry";
import { libraryCase } from "./scripts/fixtures/LibraryCatalogCases";
const { state, review } = libraryCase();
const root = createRoot(document.getElementById("app"));
const wait = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const waitFor = async (pick, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = pick();
    if (val) return val;
    if (Date.now() >= deadline) return undefined;
    await wait();
  }
};
const query = selector => document.querySelector(selector);
const button = text => [...document.querySelectorAll("button")].find(b => b.innerText.trim() === text);
const editor = () => query('textarea[aria-label="待审正文"]');
const fill = (node, value) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
};
const changes = [], edits = [], visits = [];
let visible = true, index = 0;
const snapshot = () => visible ? state : { ...state, documents: [], actions: [], options: { ...state.options, revision: 9 } };
window.veloom = {loom2: {onUpdated: () => () => {}, core: {
  overview: async () => snapshot(),
  deliveryList: async () => [],
  remember: async value => { changes.push(value); },
  editPreview: async value => {
    edits.push(value);
    const p = review.proposals.find(p => p.id === value.proposal);
    Object.assign(p, { body: value.body, edited: true, previousRevision: ++review.revision });
    return review;
  },
}}};
function render() {
  const snap = snapshot();
  const app = { navTab: "todo", nav: {}, loom: { loom2Snapshot: snap, refreshLoom2State: async () => {} } };
  flushSync(() => root.render(<div style={{width: 840, height: 690}}>
    <MatterCorrectionProvider app={app}>
      <TodoReviewHubView action={snap.actions[index] ?? null} actions={snap.actions}
        catalog={buildLoomCatalog(snap)} onCreatingChange={() => {}} onRefresh={async () => render()}
        onOpenLoomDoc={(...args) => visits.push(args)} nowMs={Date.now()} />
    </MatterCorrectionProvider>
  </div>));
}
`;

test(
  "Todo keeps proposal tools in the top toolbar and corrects the selected draft only",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      renderer +
        `
    window.exercise = async () => {
      render(); await wait();
      const range = () => [...document.querySelectorAll('[role=tab]')].map(el => el.dataset.manuscript);
      const tabs = range();
      const header = query('.vl-catalog-toolbar');
      const topOnly = [...document.querySelectorAll('button')].every(b => header.contains(b));
      query('[aria-label="查看方案导图"]').click(); await wait();
      const mapOnly = !!query('.lc-plan-tree') && !query('.lc-draft');
      query('[data-manuscript=west]').click(); await wait();
      const single = !query('.lc-plan-tree') && document.body.innerText.includes("西区同事好") &&
        !document.body.innerText.includes("北区同事好") && !visits.length;
      query('.lc-manuscript-actions [aria-haspopup=menu]').click(); await wait();
      button("查看依据").click(); await wait();
      const proof = query('.lc-task-proof').innerText;
      const precise = proof.includes("部门预算汇总办法") && proof.includes("异常项单独登记") && !proof.includes("年度预算人员口径");
      query('[aria-label="关闭"]').click(); await wait();
      query('.lc-manuscript-actions [aria-haspopup=menu]').click(); await wait();
      button("纠正事实").click(); await wait();
      const dialog = query('[role=dialog]');
      const isolated = dialog?.innerText.includes("西区核对") && !dialog?.innerText.includes("北区");
      fill(dialog.querySelector("textarea"), "西区实际已完成核对。"); await wait();
      button("记录纠正").click(); await wait();
      button("关闭").click(); await wait();
      index = 2; render(); await wait();
      const noSwitch = range().length === 0;
      return { tabs, topOnly, mapOnly, single, precise, isolated, noSwitch, changes: changes.map(x => [x.kind,x.id,x.proposal,x.text]) };
    };
  `
    );
    assert.deepEqual(result, {
      tabs: ["plan", "north", "south", "west"],
      topOnly: true,
      mapOnly: true,
      single: true,
      precise: true,
      isolated: true,
      noSwitch: true,
      changes: [["correction", "budget", "west", "西区实际已完成核对。"]],
    });
  }
);

test(
  "Todo preview survives scope loss privately and saves back to the original draft",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      renderer +
        `
    window.exercise = async () => {
      render(); await wait();
      query('[data-manuscript=south]').click(); await wait();
      query('[aria-label="编辑正文"]').click(); await wait();
      const text = editor().value + "\\n灵犀留档";
      fill(editor(),text); await wait();
      const focus = !query('[role=tab]') && !query('.lc-draft');
      visible = false; render(); await wait();
      const hidden = !editor() && !document.body.innerText.includes("预算") && document.body.innerText.includes("灵犀留档");
      const held = !await flushAllAutoSaves("todo") && !edits.length;
      visible = true; render(); await wait();
      const resumeBtn = await waitFor(() => button("恢复编辑"));
      resumeBtn?.click(); await wait();
      const restoredEditor = await waitFor(() => editor());
      const restored = restoredEditor?.value === text;
      const doneBtn = await waitFor(() => button("完成编辑"));
      doneBtn.click(); await wait(); await wait();
      return { focus, hidden, held, restored, saved: !editor() && query('#lc-south .lc-draft')?.textContent === text,
        edits: edits.map(e => [e.id,e.revision,e.proposal,e.body === text]) };
    };
  `
    );
    assert.deepEqual(result, {
      focus: true,
      hidden: true,
      held: true,
      restored: true,
      saved: true,
      edits: [["budget", 1, "south", true]],
    });
  }
);

test(
  "A quoted task title can differ from the lead output. Signing is confined to this duty",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      renderer +
        `
    window.exercise = async () => {
      const title = "汇总各区本季正式预算";
      state.actions[0].title = title;
      Object.assign(review.evidence[1], { type: "request", value: title, quote: title });
      const drafts = review.proposals.filter(p => p.kind === "draft");
      for (const p of drafts) Object.assign(p, { target: p.id + "@example.invalid", targetRef: p.refs[0] });
      review.proposals.push({ ...drafts[0], id: "other", taskId: "check", title: "无关任务", target: "other@example.invalid" });
      render(); await wait();
      query('[data-manuscript=north]').click(); await wait();
      const notSent = document.body.innerText.includes("尚未发送");
      query('.lc-manuscript-actions [aria-haspopup=menu]').click(); await wait();
      const canCorrect = !!button("纠正事实");
      document.querySelector('[role=menu]').dispatchEvent(new KeyboardEvent("keydown",{key:"Escape", bubbles:true}));
      await wait();
      button("审阅与签发").click(); await wait();
      const sheet = query('[role=dialog]');
      const ownOnly = sheet.innerText.includes("north@example.invalid") && !sheet.innerText.includes("other@example.invalid");
      return { notSent, canCorrect, ownOnly, writes: changes.length + edits.length };
    };
  `
    );
    assert.deepEqual(result, { notSent: true, canCorrect: true, ownOnly: true, writes: 0 });
  }
);
