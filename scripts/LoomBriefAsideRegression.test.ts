import assert from "node:assert/strict";
import test from "node:test";
import { arrangeBrief, buildBrief } from "../packages/context-loom/src/core/Brief.js";
import { iso, type Binding, type StoredOriginal } from "../packages/context-loom/src/core/Contracts.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import type { CoreDocument } from "../packages/shared/src/LoomCoreTypes.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, owner, workspace, original } from "./fixtures/CoreSamples.js";
import { libraryCase } from "./fixtures/LibraryCatalogCases.js";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const day = 86400000;
const at = (ms: number) => iso(Date.parse(noon) + ms);
function work(id = "forecast", date = noon): CoreDocument {
  const { meeting } = libraryCase();
  const text = "陈澈，请梳理库存周转天数核算。";
  return {
    ...meeting,
    id,
    title: "本季度库存",
    body: "本期库存口径待核对",
    createdAt: date,
    documentRefs: undefined,
    unknowns: ["库存周转天数核算是否包含代销？"],
    proposals: [
      {
        ...meeting.proposals[0],
        title: "核对库存",
        kind: "todo",
        id,
        request: id,
        taskId: id,
        body: "",
        refs: ["proof-" + id],
        due: "",
        documentRefs: undefined,
        priority: "normal",
      },
    ],
    evidence: [
      {
        ...meeting.evidence[0],
        id: "proof-" + id,
        source: workspace.source,
        type: "request",
        when: date,
        quote: text,
        start: 0,
        end: text.length,
        value: "梳理库存周转天数核算",
        title: "已指派",
      },
    ],
  };
}

test("Q14 one foreground hint across entry points. Silence adds no duty, badge, alert or blocking action", (t) => {
  const h = setUp(t, [workspace]);
  const doc = work();
  const view = () => buildBrief(h.journal, [doc], iso(h.journal.now()));
  const first = view();
  assert.equal(first.aside?.kind, "question");
  const same = buildBrief(h.journal, [{ ...doc, unknowns: [] }], noon);
  assert.deepEqual({ ...first, aside: undefined }, { ...same, aside: undefined });
  assert.equal(first.notify, false);
  const before = listTasks(h.journal, [doc]);
  assert.equal(before.length, 1);
  const seen = { op: "seen" as const, section: "visible" as const, id: first.readId, aside: first.aside!.id };
  assert.equal(arrangeBrief(h.journal, [doc], { ...seen, id: "outdated" }).offered, undefined);
  assert.equal(arrangeBrief(h.journal, [doc], seen).offered, first.aside!.id);
  assert.equal(arrangeBrief(h.journal, [doc], seen).offered, undefined);
  assert.equal(view().items[0].unread, false);
  assert.doesNotMatch(JSON.stringify(h.db.meta("brief:v1")), /核算|代销|forecast/);
  h.advance(day);
  const second = work("different", at(day));
  assert.equal(buildBrief(h.journal, [second], at(day)).aside, undefined);
  assert.deepEqual(listTasks(h.journal, [doc]), before);
  const later = arrangeBrief(h.journal, [doc], {
    op: "arrange",
    snapshot: briefSnapshot(first),
    instruction: "第一项暂缓",
  });
  assert.deepEqual(later.held, [1]);
  assert.equal(view().items.length, 0);
  h.advance(7 * day);
  const third = work("third", at(8 * day));
  assert.equal(buildBrief(h.journal, [third], at(8 * day)).aside?.kind, "question");
  assert.equal(h.service.calls.length, 0);
});

test("Q14 a decision, sensitive matter, unsolicited request or lone unknown cannot prompt for feedback", (t) => {
  const h = setUp(t, [workspace]);
  const d = work();
  for (const doc of [
    { ...d, decisions: ["已经决定"] },
    { ...d, risk: "内部信息" },
    { ...d, proposals: [] },
    { ...d, unknowns: ["请立即发送"] },
    { ...d, unknowns: ["是否授权发送？"] },
    { ...d, unknowns: ["本期是否计入薪酬？"] },
    { ...d, proposals: [{ ...d.proposals[0], kind: "decision" as const }] },
    { ...d, proposals: [{ ...d.proposals[0], priority: "critical" as const }] },
  ])
    assert.equal(buildBrief(h.journal, [doc], noon).aside, undefined);
});

test("Q36 only a verified, enrolled public course with a matching current problem is usable in a personal aside", async (t) => {
  const calendar: Binding = {
    ...workspace,
    category: "calendar",
    account: "personal-class",
    source: "cal",
    localOnly: false,
    domain: "personal",
    fingerprint: "training",
  };
  const h = setUp(t, [workspace, calendar]);
  const auth = h.db.auth;
  h.journal.configure({ ...auth, selection: { ...owner, calendarIds: [calendar.account] } }, auth.revision);
  const title = "本人已报名 · 公开培训《库存周转天数核算》";
  h.set(
    calendar,
    original("日程 · 已安排 · " + title + "\n私密联系人 13900000001", "event", {
      title,
      calendar: { start: at(day), end: at(day + 3600000), cancelled: false },
    })
  );
  const result = await h.run();
  assert.equal(result.status, "completed");
  const source = h.db.items<StoredOriginal>(
    "SELECT data FROM originals WHERE active=1 AND source=?",
    calendar.source
  )[0];
  const active = work();
  const start = source.text.indexOf(title);
  const course: CoreDocument = {
    ...work("training"),
    domain: "personal",
    proposals: [],
    title,
    unknowns: [],
    evidence: [
      {
        ...active.evidence[0],
        id: "calendar-proof",
        type: "appointment",
        source: calendar.source,
        origin: source.id,
        version: source.version,
        quote: title,
        start,
        end: start + title.length,
        when: source.when,
        value: title,
      },
    ],
  };
  const view = (docs = [active, course]) => buildBrief(h.journal, docs, noon);
  const first = view();
  assert.equal(first.aside?.kind, "training");
  assert.match(JSON.stringify(first.aside), /库存周转天数核算/);
  assert.doesNotMatch(JSON.stringify(first), /13900000001|个人日历|私密联系人/);
  assert.equal(first.notify, false);
  assert.equal(first.conflicts.length, 0);
  assert.equal(first.items.length, 1);
  assert.notEqual(view([active]).aside?.kind, "training");
  assert.notEqual(view([active, { ...course, status: "history" }]).aside?.kind, "training");
  assert.notEqual(
    view([active, { ...course, evidence: [{ ...course.evidence[0], version: "expired" }] }]).aside?.kind,
    "training"
  );
  assert.notEqual(view([{ ...active, unknowns: ["本期口径是否变动？"] }, course]).aside?.kind, "training");
  const latest = h.db.auth;
  h.journal.configure(
    {
      ...latest,
      selection: { ...latest.selection, busyCalendarIds: [calendar.account] },
      bindings: [workspace, { ...calendar, localOnly: true }],
    },
    latest.revision
  );
  const restricted = view();
  assert.notEqual(restricted.aside?.kind, "training");
  assert.doesNotMatch(JSON.stringify(restricted), /公开培训|calendar-proof|私密联系人/);
});

test(
  "Q14 a question stays in the open brief. Only an explicit answer writes a correction",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {flushSync} from "react-dom";
    import "./packages/ui/src/styles/Theme.css";
    import "./packages/ui/src/components/LoomCore.css";
    import "./packages/ui/src/components/CoreBriefPanel.css";
    import {CoreBriefPanel} from "./packages/ui/src/components/CoreBriefPanel";
    import {libraryCase} from "./scripts/fixtures/LibraryCatalogCases";
    const {state,meeting}=libraryCase();
    const question="本次是否需要现场参会？";
    meeting.unknowns=[question];
    const root=createRoot(document.getElementById("app"));
    const wait=()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    const calls=[],answers=[];
    const item={id:"signal",title:"参会",priority:"normal",domain:"work",matter:meeting.id,revision:1,
      proposal:"accept",detail:"参会确认",due:"",risk:false,unread:true};
    state.brief={scope:state.options.revision,id:"snapshot",readId:"visible",items:[item],changes:[],conflicts:[],later:[],
      aside:{kind:"question",id:"context",item:item.id,text:question}};
    window.veloom={loom2:{core:{
      arrange:async input=>{calls.push(input);return {offered:input.aside};},
      remember:async input=>{answers.push(input);},
      overview:async()=>state,
    }}};
    const render=()=>flushSync(()=>root.render(<CoreBriefPanel app={{loom:{loom2Snapshot:state,refreshLoom2State:async()=>{}},nav:{}}} close={()=>{}}/>));
    const get=s=>document.querySelector(s);
    const click=async selector=>{get(selector).click();await wait();};
    window.exercise=async()=>{
      render();await wait();
      item.unread=false;render();await wait();
      const one=get(".lb-aside").innerText.includes(question)&&document.querySelectorAll(".lb-index").length===1;
      await click(".lb-aside");
      const editor=get(".lb-supplement textarea");
      const rect=editor.getBoundingClientRect();
      const reachable=document.elementFromPoint(rect.x+10,rect.y+10)===editor;
      await click('.lb-supplement [aria-label="关闭"]');
      const ignored=!answers.length&&get(".lb-instruction textarea").value==="";
      await click(".lb-aside");
      const field=get(".lb-supplement textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,"本人线上参会。");
      field.dispatchEvent(new Event("input",{bubbles:true}));await wait();
      await click(".lb-supplement .lc-primary");
      return {one,reachable,ignored,saved:answers.map(a=>[a.id,a.revision,a.kind,a.text]),calls,
        gone:!get(".lb-aside")&&!get(".lb-supplement")};
    };
  `
    );
    assert.deepEqual(result, {
      one: true,
      reachable: true,
      ignored: true,
      saved: [["meeting", 1, "correction", "本人线上参会。"]],
      calls: [{ op: "seen", id: "visible", section: "visible", aside: "context" }],
      gone: true,
    });
  }
);
