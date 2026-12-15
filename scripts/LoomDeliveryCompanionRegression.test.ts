import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { markDisclosures, ownerProhibitsMail } from "../packages/context-loom/src/core/Disclosure.js";
import { findRedactions, redactionPreview, redactionSummary } from "../packages/shared/src/LoomRedaction.js";
import {
  canSchedulePending,
  defaultSchedule,
  requestDelivery,
  ReceiptLine,
  type Reviewed,
} from "../packages/ui/src/components/CoreDeliveryReviewParts.js";
import { DisclosureNotice } from "../packages/ui/src/components/CoreRedaction.js";
import { buildLoomCatalog } from "../packages/ui/src/components/LoomCatalog.js";
import { libraryCase } from "./fixtures/LibraryCatalogCases.js";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

test("Q15 exact pay locations describe possible indirect identification and recheck the actual audience", () => {
  const body = "本期薪酬复核\r\n财务部负责人，月薪 38,000 元。";
  const advice = redactionPreview(body);
  assert.ok(advice);
  assert.equal(advice.masked, "本期薪酬复核\r\n财务部负责人，月薪 〔个人薪酬遮盖〕。");
  assert.equal(advice.locations.length, 1);
  assert.match(redactionSummary(advice.locations), /第 2 行个人薪酬.*部门、岗位.*可能识别个人/);
  assert.doesNotMatch(JSON.stringify(advice.locations), /财务|38,000|负责人/);
  const { meeting } = libraryCase();
  const reply = meeting.proposals[0];
  reply.body = body;
  markDisclosures(meeting, "");
  assert.match(reply.risk, /薪酬/);
  const show = (recipient: string) =>
    renderToStaticMarkup(createElement(DisclosureNotice, { body, risk: reply.risk, recipient }));
  assert.match(show("a@example.test"), /第 2 行.*可能识别个人.*a@example.test/);
  const next = show("b@example.test");
  assert.match(next, /b@example.test/);
  assert.doesNotMatch(next, /a@example.test|38,000|财务部|禁止|拒绝/);
  assert.equal(reply.body, body);
  assert.equal(ownerProhibitsMail("", "b@example.test", "核对", body), false);
  for (const ordinary of [
    "财务部负责人，薪酬预算 38000 元。",
    "财务部负责人平均年薪 50 万元。",
    "月薪 38000 元。",
    "财务部负责人负责核对。年薪 30 万。",
    "财务部负责人，年薪 30-50 万。",
    advice.masked,
  ])
    assert.deepEqual(findRedactions(ordinary), []);
});

test("Q24 joint review is limited to visible duties under exactly the same judgment", () => {
  const { state, review } = libraryCase();
  const another = {
    ...review.proposals[1],
    id: "else",
    taskId: "check",
    target: "other@example.test",
    targetRef: "fact1",
  };
  review.proposals.push(another);
  const first = buildLoomCatalog(state);
  assert.deepEqual(first.companionDeliveries(first.tasks.get("primary")!), ["else"]);
  state.actions = state.actions.filter((a) => a.actionId !== "verify");
  const after = buildLoomCatalog(state);
  assert.deepEqual(after.companionDeliveries(after.tasks.get("primary")!), []);
  assert.deepEqual(after.companionDeliveries(first.tasks.get("primary")!), []);
});

const surface = `
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "./packages/ui/src/styles/Theme.css";
import "./packages/ui/src/components/LoomCore.css";
import "./packages/ui/src/components/FileWorkspace.css";
import { MatterCorrectionProvider } from "./packages/ui/src/components/MatterCorrection";
import { TodoReviewHubView } from "./packages/ui/src/components/TodoReviewHubView";
import { buildLoomCatalog } from "./packages/ui/src/components/LoomCatalog";
import { libraryCase } from "./scripts/fixtures/LibraryCatalogCases";
const {state,review} = libraryCase();
const root=createRoot(document.getElementById("app"));
const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
const button=label=>[...document.querySelectorAll("button")].find(e=>e.innerText.trim().includes(label));
const dialog=()=>document.querySelector('[role="dialog"]');
const receipt={ticket:"first",kind:"draft",status:"verified",item:{id:review.id,proposal:"north",revision:1},
   detail:"已核验，已发送邮件中找到原回复",updatedAt:new Date().toISOString()};
const north=review.proposals.find(p=>p.id==="north");
const south=review.proposals.find(p=>p.id==="south");
const patch=review.proposals.find(p=>p.id==="west");
Object.assign(north,{target:"north@example.test",targetRef:north.refs[0],body:"请核对\\n财务部负责人月薪32000元。"});
Object.assign(south,{taskId:"check",target:"south@example.test",targetRef:south.refs[0]});
Object.assign(patch,{taskId:"check",kind:"patch",target:"汇总.md",targetRef:patch.refs[0],body:"− # 周一\\n+ ## 周一"});
let index=0;
const receipts=[],reviews=[],writes=[];
window.veloom={loom2:{onUpdated:()=>()=>{},core:{
  overview:async()=>state,
  deliveryList:async()=>[...receipts],
  deliveryReview:async item=>{
    reviews.push(item);
    const p=review.proposals.find(p=>p.id===item.proposal);
    return {item,reviewId:"ticket-"+item.proposal+"-"+item.revision,kind:p.kind,body:p.body,title:p.title,
      target:p.kind==="patch"?"/测试/"+p.target:p.target,subject:"Re: 核对",from:"owner@example.test",
      thread:"thread-"+item.proposal,pendingSubject:p.kind==="draft" ? "季度预算明细" : undefined,risk:"",expiresAt:new Date(Date.now()+300000).toISOString()};
  },
  deliveryIssue:async i=>writes.push(i),
  deliveryBatch:async i=>writes.push(i)
}}};
function render(){
  const app={navTab:"todo",nav:{},loom:{loom2Snapshot:state,refreshLoom2State:async()=>{}}};
  flushSync(()=>root.render(<div style={{width:840,height:690}}>
    <MatterCorrectionProvider app={app}>
      <TodoReviewHubView action={state.actions[index]} actions={state.actions}
        catalog={buildLoomCatalog(state)} onCreatingChange={()=>{}} onRefresh={async()=>render()}
        onOpenLoomDoc={()=>{}} nowMs={Date.now()} />
    </MatterCorrectionProvider>
  </div>));
}
`;

test(
  "Q24 two replies and a patch share one explicit review. An edit excludes just that reply",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      surface +
        `
    window.exercise=async()=>{
      render(); await wait();
      document.querySelector('[data-manuscript=north]').click(); await wait();
      const warning=document.body.innerText.includes("第 2 行个人薪酬");
      button("审阅与签发").click(); await wait();
      const alone=dialog().innerText.includes("north@example.test")&&!dialog().innerText.includes("south@example.test");
      button("一并审阅").click(); await wait();
      const choices=[...dialog().querySelectorAll('input[type="checkbox"]')];
      const clear=choices.every(input=>!input.checked);
      for(const choice of choices){choice.click();await wait();}
      button("审阅所选").click();await wait();
      const before=dialog().innerText;
      const batch=["thread-north","thread-south","汇总.md","第 2 行个人薪酬","可能识别个人","签发 3 项"].every(s=>before.includes(s));
      review.revision++;
      south.body="已修改的南区稿件";
      render(); await wait(); await wait();
      const after=dialog()?.innerText??"";
      const kept=["thread-north","汇总.md","签发 2 项","1 项内容或依据已变化"].every(s=>after.includes(s)) &&
         !after.includes("南区稿件")&&!after.includes("thread-south");
      return {warning,alone,clear,count:choices.length,batch,kept,writes,
        checked:reviews.map(r=>[r.proposal,r.revision])};
    };
  `
    );
    assert.deepEqual(result, {
      warning: true,
      alone: true,
      clear: true,
      count: 3,
      batch: true,
      kept: true,
      writes: [],
      checked: [
        ["north", 1],
        ["south", 1],
        ["west", 1],
        ["north", 2],
        ["west", 2],
      ],
    });
  }
);

test(
  "Q24 a verified sibling remains reachable from the remaining duty without restoring a send button",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      surface +
        `
    window.exercise=async()=>{
      index=1;
      review.proposals=review.proposals.filter(p=>p!==north);
      review.verifiedActions=["draft"];
      receipts.push(receipt,{...receipt,ticket:"foreign",item:{...receipt.item,id:"meeting"},detail:"其他判断回执"});
      render();await wait();
      button("审阅与签发").click(); await wait();
      const text=dialog().innerText;
      return {found:text.includes("已发送邮件中找到原回复"), scoped:!text.includes("其他判断回执"),
        active:text.includes("south@example.test")&&!text.includes("north@example.test"),reviews,writes};
    };
  `
    );
    assert.deepEqual(result, { found: true, scoped: true, active: true, reviews: [], writes: [] });
  }
);

test("Q25 conditional review sends only host handles, a future window and an explicit gate", async () => {
  const { review } = libraryCase();
  const start = Date.parse("2026-12-13T06:00:00Z");
  const row = (id: string): Reviewed => {
    const source = review.proposals.find((p) => p.id === id)!;
    const target = id + "@example.test";
    const proposal = { ...source, target, targetRef: source.refs[0] };
    return {
      proposal,
      view: {
        reviewId: id,
        item: { id: review.id, revision: 1, proposal: id },
        kind: "draft",
        title: source.title,
        target,
        thread: "thread-" + id,
        from: "owner@example.test",
        subject: "Re: 预算",
        body: source.body,
        risk: "",
        pendingSubject: "预算明细",
        expiresAt: new Date(start + 5 * 60000).toISOString(),
      },
    };
  };
  const a = row("north"),
    b = row("south");
  const schedule = { ...defaultSchedule(start), onlyIfPending: true as const };
  const calls: unknown[] = [];
  const core = {
    deliveryIssue: async (input: unknown) => {
      calls.push(input);
      throw new Error("仅供审阅");
    },
    deliveryBatch: async (input: unknown) => {
      calls.push(input);
      return [];
    },
  };
  for (const changed of [
    { target: "changed@example.test" },
    { thread: "" },
    { pendingSubject: undefined },
    { pendingSubject: "  " },
    { kind: "patch" as const },
    { body: "内容变化" },
  ]) {
    const unsupported = { ...a, view: { ...a.view, ...changed } };
    assert.equal(canSchedulePending([unsupported, b]), false);
    await assert.rejects(requestDelivery(core, [unsupported, b], schedule, start), /未能核实/);
  }
  await assert.rejects(requestDelivery(core, [a], { ...schedule, start: "" }, start), /时间/);
  assert.deepEqual(calls, []);
  await requestDelivery(core, [a, b], schedule, start);
  await assert.rejects(requestDelivery(core, [a], schedule, start), /仅供审阅/);
  const timing = {
    onlyIfPending: true,
    notBefore: "2026-12-13T06:30:00.000Z",
    expiresAt: "2026-12-13T06:40:00.000Z",
  };
  assert.deepEqual(calls, [
    { reviewIds: ["north", "south"], ...timing },
    { reviewId: "north", ...timing },
  ]);
  const markup = renderToStaticMarkup(
    createElement(ReceiptLine, {
      doc: review,
      receipt: {
        ticket: "ticket",
        kind: "draft",
        status: "authorized",
        item: a.view.item,
        pendingSubject: a.view.pendingSubject,
        notBefore: timing.notBefore,
        expiresAt: timing.expiresAt,
        updatedAt: new Date(start).toISOString(),
        detail: "请核对待交内容。",
      },
      disabled: false,
      waiting: false,
      act: () => assert.fail("reading cannot submit"),
    })
  );
  assert.match(markup, /预算明细.*届时仍未交才发送/);
  assert.match(markup, /本地时间/);
});

test(
  "Q25 a timed, conditional review visibly names both recipients, never silently switches to immediate",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      surface +
        `
    window.exercise=async()=>{
      render();await wait();
      button("审阅与签发").click();await wait();
      button("一并审阅").click();await wait();
      for (const input of dialog().querySelectorAll('input[type="checkbox"]')) {
        if(!input.parentElement.innerText.includes("汇总.md")) { input.click();await wait(); }
      }
      button("审阅所选").click();await wait();
      const initial=!dialog().innerText.includes("届时仍未交");
      button("指定时段").click();await wait();
      const panel=dialog().querySelector(".lc-delivery-time");
      const gate=panel.querySelector('input[type="checkbox"]');
      const optIn=!gate.checked;
      gate.click();await wait();
      const exact=["north@example.test","south@example.test","季度预算明细","无法核实"].every(s=>panel.innerText.includes(s));
      const noImmediate=button("改为立即执行").disabled;
      review.revision++;
      south.body="修改了南区";
      render();await wait();await wait();
      const remaining=dialog().querySelector(".lc-delivery-time");
      const stillConditional=remaining.querySelector('input[type="checkbox"]').checked &&
        remaining.innerText.includes("north@example.test")&&!remaining.innerText.includes("south@example.test")&&
        !!button("按条件授权");
      return {initial,optIn,exact,noImmediate,stillConditional,writes};
    };
  `
    );
    assert.deepEqual(result, {
      initial: true,
      optIn: true,
      exact: true,
      noImmediate: true,
      stillConditional: true,
      writes: [],
    });
  }
);
