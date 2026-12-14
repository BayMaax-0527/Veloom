import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const renderer = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./packages/ui/src/styles/Theme.css";
  import "./packages/ui/src/components/FileWorkspace.css";
  import "./packages/ui/src/components/LoomCore.css";
  import "./packages/ui/src/components/CoreBriefPanel.css";
  import { TodoCatalogList } from "./packages/ui/src/components/TodoCatalogList";
  import { CoreBriefPanel } from "./packages/ui/src/components/CoreBriefPanel";
  import { buildLoomCatalog } from "./packages/ui/src/components/LoomCatalog";
  import { libraryCase } from "./scripts/fixtures/LibraryCatalogCases";
  const {state,review}=libraryCase();
  const root=createRoot(document.getElementById("app"));
  const draw=element=>flushSync(()=>root.render(element));
  const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  const get=selector=>document.querySelector(selector);
  const tap=async element=>{element.click();await wait()};
  const label=text=>[...document.querySelectorAll("button")].find(el=>el.getAttribute("aria-label")===text);
  const text=value=>[...document.querySelectorAll("button")].find(el=>el.textContent.trim()===value);
  const noop=()=>{};
`;

test(
  "One row counts only its ready outputs, responds to edits and withdrawals, and restores the sorted list",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      renderer +
        `
    window.exercise=async()=>{
      const listState={current:null};
      let opened,reads=0,runs=0;
      const personal=Array.from({length:20},(_,i)=>({...state.actions[0],actionId:"manual:"+i,origin:"user",title:"自建 "+i,
        threadKey:null,updatedAt:"2026-12-13T02:"+String(i).padStart(2,"0")+":00Z"}));
      function list(error=""){
        draw(<div style={{height:480,width:740}}>
          <TodoCatalogList nowMs={Date.now()} searchQuery="" activeCategory="open" actions={error?[]:[...state.actions,...personal]}
            loadError={error} listState={listState} catalog={buildLoomCatalog(state)} onSelectCategory={noop} onSearchQueryChange={noop}
            onSelectAction={id=>{opened=id}} onCompleteTodo={noop} onDeleteTodo={noop} onStartCreate={noop} onRefresh={()=>reads++}
            runningCycle={false} onRunFastCycle={()=>runs++} onOpenLoomPanorama={noop}/>
        </div>);
      }
      list();await wait();
      const first=()=>get(".vl-todo-row");
      const initial=first().innerText.includes("AI 已备好 1 份方案 · 3 份草稿")&&first().innerText.includes("审阅方案")&&
        !first().innerText.includes("北区同事")&&first().querySelectorAll("button").length===1;
      await tap(first().querySelector(".vl-todo-row-open"));
      review.proposals.find(p=>p.id==="north").edited=true;
      review.proposals.find(p=>p.id==="west").state="changed";
      list();await wait();
      const changed=first().innerText.includes("1 份方案 · 2 份草稿")&&first().innerText.includes("本人已修改")&&
        first().innerText.includes("待核对")&&!first().innerText.includes("AI 已备好");
      await tap(label("筛选与排序"));
      await tap(text("最近更新"));
      const scroll=()=>get(".vl-todo-catalog-scroll");
      scroll().scrollTop=248;await wait();
      draw(null);await wait();
      list();await wait();
      const restored=scroll().scrollTop===248&&first().innerText.includes("自建 19");
      list("暂时无法读取");await wait();
      await tap(text("重试"));
      return {initial,opened,changed,restored,reads,runs};
    }
  `
    );
    assert.deepEqual(result, {
      initial: true,
      opened: "primary",
      changed: true,
      restored: true,
      reads: 1,
      runs: 0,
    });
  }
);

test(
  "A brief goes directly to the current duty and cannot open a replaced revision",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      renderer +
        `
    window.exercise=async()=>{
      const calls=[];
      const item={id:"first",matter:review.id,revision:review.revision,proposal:"primary",title:review.title,
        detail:state.actions[0].title,domain:"work",risk:true,due:"周五",priority:"high",unread:false};
      const brief={id:"brief",readId:"r",scope:state.options.revision,items:[item],changes:[],conflicts:[],later:[]};
      function open(){
        const app={nav:{setNavTab:async name=>{calls.push(name);return true}},loom:{loom2Snapshot:{...state,brief},
          loomCatalog:buildLoomCatalog(state),focusTodoAction:id=>calls.push(id)}};
        draw(<CoreBriefPanel app={app} close={()=>calls.push("closed")}/>);
      }
      open();await wait();
      const simple=get(".lb-panel textarea").placeholder.includes("第一项")&&!text("纠正")&&!!get(".lb-private");
      await tap(get(".lb-line .lb-item"));
      review.revision++;
      open();await wait();
      await tap(get(".lb-line .lb-item"));
      return {simple,calls,stale:!!get(".lb-panel [role=alert]")};
    }
  `
    );
    assert.deepEqual(result, { simple: true, calls: ["todo", "primary", "closed"], stale: true });
  }
);
