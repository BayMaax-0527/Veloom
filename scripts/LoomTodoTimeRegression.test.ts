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

test(
  "Selecting a date and time keeps due presets and clear button aligned on one row without jumping",
  desktopOptions,
  async (t) => {
    const report = await exerciseDesktop<
      Array<{
        width: number;
        stripW: number;
        emptyMetaRows: number;
        dateMetaRows: number;
        timeMetaRows: number;
        emptyDueRows: number;
        dateDueRows: number;
        timeDueRows: number;
        presetRowCount: number;
        presetHeightCount: number;
        labelAligned: boolean;
        inputsSameRow: boolean;
        noOverlap: boolean;
        noOverflow: boolean;
      }>
    >(
      t,
      `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import "./packages/ui/src/styles/Theme.css";
    import { TodoManualCreateStage } from "./packages/ui/src/components/TodoReviewHubPanels";
    const root = createRoot(document.getElementById("app"));
    const draw = (el) => flushSync(() => root.render(el));
    const wait = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const noop = () => {};

    window.exercise = async () => {
      const widths = [960, 740, 560, 440];
      const out = [];
      let seq = 0;
      for (const width of widths) {
        seq += 1;
        draw(
          <div key={seq} style={{ width, height: 520, display: "flex", flexDirection: "column" }}>
            <TodoManualCreateStage defaultDomain="work" onCreated={noop} onCancel={noop} />
          </div>
        );
        await wait();

        const measure = () => {
          const sheet = document.querySelector(".vl-todo-doc-sheet");
          const strip = document.querySelector(".vl-todo-doc-meta-strip");
          const items = [...document.querySelectorAll(".vl-todo-doc-meta-item")];
          const dueLabel = items[1]?.querySelector(".vl-todo-doc-meta-label");
          const dateBtn = document.querySelector(".vl-date-trigger");
          const timeBtn = document.querySelector(".vl-time-trigger");
          const presetBtns = [...document.querySelectorAll(".vl-todo-due-presets button")];
          const top = (el) => (el ? Math.round(el.getBoundingClientRect().top) : null);
          const height = (el) => (el ? Math.round(el.getBoundingClientRect().height) : null);
          const presetTops = presetBtns.map(top);
          const presetHeights = presetBtns.map(height);
          const dueRows = [...new Set([top(dateBtn), top(timeBtn), ...presetTops].filter((v) => v !== null))].length;
          const metaRows = [
            ...new Set([top(items[0]), top(dueLabel), top(dateBtn), top(timeBtn), ...presetTops].filter((v) => v !== null)),
          ].length;
          let noOverlap = true;
          for (let i = 1; i < presetBtns.length; i += 1) {
            const prev = presetBtns[i - 1].getBoundingClientRect();
            const cur = presetBtns[i].getBoundingClientRect();
            if (prev.right > cur.left + 1) noOverlap = false;
          }
          if (dateBtn && timeBtn) {
            if (dateBtn.getBoundingClientRect().right > timeBtn.getBoundingClientRect().left + 1) noOverlap = false;
          }
          return {
            stripW: Math.round(strip.getBoundingClientRect().width),
            metaRows,
            dueRows,
            presetRowCount: new Set(presetTops).size,
            presetHeightCount: new Set(presetHeights).size,
            labelAligned: top(dueLabel) === top(dateBtn),
            inputsSameRow: !timeBtn || top(dateBtn) === top(timeBtn),
            noOverlap,
            noOverflow: sheet.scrollWidth <= sheet.clientWidth + 1,
          };
        };

        const empty = measure();
        const dateTrigger = document.querySelector("button[aria-label='截止日期']");
        dateTrigger.click();
        await wait();
        const concreteDay = document.querySelector(".vl-date-day:not(.is-outside)");
        concreteDay.click();
        await wait();
        const withDate = measure();

        const timeTrigger = document.querySelector("button[aria-label='截止时间']");
        timeTrigger.click();
        await wait();
        document.querySelectorAll('[aria-label="小时"] button')[14].click();
        await wait();
        document.querySelectorAll('[aria-label="分钟"] button')[30].click();
        await wait();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await wait();
        const withTime = measure();

        out.push({
          width,
          stripW: withTime.stripW,
          emptyMetaRows: empty.metaRows,
          dateMetaRows: withDate.metaRows,
          timeMetaRows: withTime.metaRows,
          emptyDueRows: empty.dueRows,
          dateDueRows: withDate.dueRows,
          timeDueRows: withTime.dueRows,
          presetRowCount: withTime.presetRowCount,
          presetHeightCount: withTime.presetHeightCount,
          labelAligned: withDate.labelAligned && withTime.labelAligned,
          inputsSameRow: withDate.inputsSameRow && withTime.inputsSameRow,
          noOverlap: withDate.noOverlap && withTime.noOverlap,
          noOverflow: withDate.noOverflow && withTime.noOverflow,
        });
      }
      return out;
    };
  `
    );

    for (const row of report) {
      assert.equal(row.presetRowCount, 1, `width=${row.width}: preset buttons + clear must stay on one row`);
      assert.equal(row.presetHeightCount, 1, `width=${row.width}: preset buttons + clear must share height`);
      assert.equal(
        row.emptyMetaRows,
        row.dateMetaRows,
        `width=${row.width}: selecting date must not shift meta rows`
      );
      assert.equal(
        row.dateMetaRows,
        row.timeMetaRows,
        `width=${row.width}: selecting time must not shift meta rows`
      );
      assert.equal(
        row.emptyDueRows,
        row.dateDueRows,
        `width=${row.width}: selecting date must not wrap due row`
      );
      assert.equal(
        row.dateDueRows,
        row.timeDueRows,
        `width=${row.width}: selecting time must not wrap due row`
      );
      if (row.stripW >= 424) {
        assert.equal(
          row.timeDueRows,
          1,
          `width=${row.width} stripW=${row.stripW}: full due controls must stay on a single line`
        );
      }
      assert.equal(
        row.labelAligned,
        true,
        `width=${row.width}: 截止 label must stay aligned with date picker`
      );
      assert.equal(row.inputsSameRow, true, `width=${row.width}: date and time pickers must stay on one row`);
      assert.equal(row.noOverlap, true, `width=${row.width}: controls must not overlap`);
      assert.equal(row.noOverflow, true, `width=${row.width}: sheet must not overflow horizontally`);
    }
  }
);
