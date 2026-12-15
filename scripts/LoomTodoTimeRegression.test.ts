import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";
import {
  resolveEditedTodoDueAt,
  todoDueLabel,
  todoDueParts,
  todoOverdue,
} from "../packages/ui/src/components/TodoReviewHubHelpers.js";
test("Date-only task presets do not invent a precise time or an 18:00 overdue warning", () => {
  for (const suffix of ["", "T00:00:00", "T18:00:00", "T23:59:59"]) {
    const due = "2026-12-08" + suffix;
    assert.deepEqual(todoDueParts(due), { date: "2026-12-08", time: "" });
    assert.equal(todoOverdue(due, new Date("2026-12-08T21:00:00").getTime()), false);
    assert.equal(todoOverdue(due, new Date("2026-12-09T00:00:00").getTime()), true);
    assert.equal(resolveEditedTodoDueAt(due, "2026-12-08", ""), due);
  }
  for (const time of ["00:00", "09:05", "18:00", "23:59"]) {
    const due = resolveEditedTodoDueAt(null, "2026-12-08", time)!;
    assert.match(due, /[+-]\d\d:\d\d$/);
    assert.equal(todoDueLabel(due), "2026-12-08 " + time);
    assert.equal(todoOverdue(due, Date.parse(due) + 1), true);
    assert.equal(resolveEditedTodoDueAt(due, "2026-12-08", time), due);
    assert.equal(todoDueParts(resolveEditedTodoDueAt(due, "2026-12-09", time)).time, time);
    assert.equal(todoDueParts(resolveEditedTodoDueAt(due, "2026-12-08", "")).time, "");
  }
  assert.throws(() => resolveEditedTodoDueAt(null, "2026-02-31", "09:10"), /日期/);
  assert.equal(resolveEditedTodoDueAt(null, "", "08:59"), null);
});
test(
  "The existing date and clock popovers create, re-open and remove an optional time without disturbing user notes",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{ due: string; notes: string; restored: string; cleared: string }>(
      t,
      `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushAllAutoSaves } from "./packages/ui/src/components/AutoSaveRegistry";
    import "./packages/ui/src/styles/Theme.css";
    import { TodoManualCreateStage } from "./packages/ui/src/components/TodoReviewHubPanels";
    import { TodoReviewHubView } from "./packages/ui/src/components/TodoReviewHubView";
    const root=createRoot(document.getElementById("app"));
    const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    const button=label=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
    const set=(input,value)=>{
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),"value").set.call(input,value);
      input.dispatchEvent(new Event("input",{bubbles:true}));
    };
    const clock=()=>document.querySelector("button[aria-label=截止时间]");
    let item;
    window.veloom={loom2:{createManualTodo:async x=>item=x,updateManualTodo:async x=>item=x}};
    window.exercise=async()=>{
      root.render(<TodoManualCreateStage defaultDomain="personal" onCreated={()=>{}} onCancel={()=>{}}/>);
      await wait();
      set(document.querySelector("form input"),"回家取件");
      set(document.querySelector("form textarea"),"本人记录");
      await wait();
      button("明天").click(); await wait();
      clock().click(); await wait();
      document.querySelectorAll('[aria-label="小时"] button')[17].click(); await wait();
      document.querySelectorAll('[aria-label="分钟"] button')[25].click(); await wait();
      document.querySelector("form").requestSubmit(); await wait();
      const due=item.dueAt;
      const action={...item,origin:"user",actionId:"own",status:"pending",reasoningView:{goal:item.notes},actionKind:"todo"};
      root.render(<TodoReviewHubView action={action} nowMs={Date.now()} onCreatingChange={()=>{}} onRefresh={async()=>{}}/>);
      await wait();
      const restored=clock().innerText;
      clock().click(); await wait();
      button("不限时间").click(); await wait();
      if(!await flushAllAutoSaves("todo")) throw new Error("save blocked");
      return {due,restored,notes:item.notes,cleared:item.dueAt};
    };
  `
    );
    assert.equal(result.notes, "本人记录");
    assert.equal(result.restored, "17:25");
    assert.equal(todoDueParts(result.due).time, "17:25");
    assert.equal(result.cleared, result.due.slice(0, 10) + "T18:00:00");
  }
);
