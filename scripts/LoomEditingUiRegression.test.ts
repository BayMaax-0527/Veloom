import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const renderer = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./packages/ui/src/styles/Theme.css";
  import { LoomWorkbenchV2View } from "./packages/ui/src/components/LoomWorkbenchV2View";
  import { ConfirmDialogHost } from "./packages/ui/src/components/ConfirmDialog";
  import { flushAllAutoSaves } from "./packages/ui/src/components/AutoSaveRegistry";
  const initial = "未发布名册\\n项目复核";
  const personal = "灵犀留档";
  const proposal = {id:"preview",kind:"document",state:"preview",title:"需保密的周报",request:"ask",
    target:"",body:initial,refs:["proof"],priority:"high",why:"请核对",options:[],due:"",risk:"内部资料",edited:false};
  const doc = {id:"matter",revision:1,title:"未发布进展",topic:"未发布进展",group:"内部",period:"本期",
    author:"model",note:"",createdAt:"2026-12-10T02:05:00Z",domain:"work",status:"current",body:"原件里的内部文字",
    evidence:[{id:"proof",title:"内部原件",source:"workspace:p",origin:"id",version:"b1",quote:initial,when:"2026-12-10T02:05:00Z"}],
    proposals:[proposal],conclusion:"请内部复核",reasons:[],decisions:[],links:[],unknowns:[]};
  const root = createRoot(document.getElementById("app"));
  const wait = () => new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 0));
  const button = label => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const editor = () => document.querySelector('textarea[aria-label="待审正文"]');
  const text = () => document.body.innerText;
  const writes = [];
  let current = doc, scope = 1, visible = true, hold, mode = "initial";
  const state = () => ({options:{enabled:true,revision:scope,selection:{name:"测试本人",rules:""},provider:"离线"},
    actions:[],coverage:visible ? [{source:"workspace:p",category:"workspace",label:"离线资料",status:"complete",received:1,processed:1,blocks:1,gaps:[]}] : [],
    documents:visible ? [current] : []});
  window.veloom = {loom2:{onProgress:()=>()=>{},onUpdated:()=>()=>{},core:{
    deliveryList:async()=>[],history:async()=>visible?[doc]:[],
    editPreview:async value => {
      writes.push(value);
      if(mode==="saving") await new Promise(resolve=>{hold=resolve});
      if(!visible) throw Error("读取权限已撤回");
      current = {...doc,revision:2,author:"human",proposals:[{...proposal,edited:true,body:value.body}]};
      return current;
    },
  }}};
  const render = (width=720, list=false, missing=false, subView="docs") => flushSync(() => root.render(<div style={{width,height:690}}>
    <ConfirmDialogHost/>
    <LoomWorkbenchV2View snapshot={missing?null:state()} selectedDocId={list ? null : doc.id} subView={subView}
      onRefreshAll={async()=>{}} onRunFastCycle={async()=>{}} onSelectDoc={()=>{}} onSubViewChange={()=>{}}
      onStarMapModeChange={()=>{}} searchQuery=""/>
  </div>));
  function type(value) {
    const input = editor();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,value);
    input.dispatchEvent(new Event("input",{bubbles:true}));
  }
`;

test(
  "Loom keeps navigation, search and export usable, warns on disclosure and offers update only on the overview",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{ width: number; fits: boolean; risk: boolean }[]>(
      t,
      renderer +
        `
    window.exercise = async () => {
      const results = [];
      function inspectTargets(width, targets) {
        const toolbar = document.querySelector(".lc-catalog");
        const tb = toolbar?.getBoundingClientRect();
        return targets.flatMap((e, idx) => {
          const b = e?.getBoundingClientRect();
          const hit = b ? document.elementFromPoint(b.x+b.width/2, b.y+b.height/2) : null;
          const ok = !!(b && tb && !e.disabled && b.width>=28 && b.x>=0 && b.right<=width+1 && b.bottom<=tb.bottom+1 && e.contains(hit));
          return ok ? [] : [{
            idx,
            label: e?.getAttribute?.("aria-label") || e?.textContent?.trim() || null,
            disabled: !!e?.disabled,
            rect: b ? [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.right), Math.round(b.bottom)] : null,
            toolbar: tb ? [Math.round(tb.width), Math.round(tb.height), Math.round(tb.bottom), getComputedStyle(toolbar).flexWrap] : null,
            hit: hit ? hit.tagName + "." + hit.className : null,
          }];
        });
      }
      for (const width of [936,740,652,520,430]) {
        render(width,true,false,"matters");
        await wait();
        const risk = !!document.querySelector(".lc-matters")?.innerText.includes("可能含敏感信息");
        const listIssues = inspectTargets(width, [button("全景"),button("事项1"),button("文档0"),
          document.querySelector('[aria-label="搜索事项"]'), document.querySelector(".lc-export-button")]);
        const list = !button("更新脉络") && listIssues.length === 0;
        render(width,true,false,"graph");
        await wait();
        const overviewIssues = inspectTargets(width, [button("更新脉络")]);
        const overview = overviewIssues.length === 0;
        const entry = {width, fits:list && overview, risk, list, overview};
        if (!entry.fits) entry.issues = { hasUpdateOnList: !!button("更新脉络"), listIssues, overviewIssues };
        results.push(entry);
      }
      return results;
    };
  `
    );
    assert.deepEqual(
      result.filter((r) => !r.fits || !r.risk),
      []
    );
  }
);

test(
  "Loom holds unsaved preview text privately on loss of access and never flushes it against a changed source",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<Record<string, unknown>>(
      t,
      renderer +
        `
    window.exercise = async () => {
      render(); await wait(); button("编辑预览").click(); await wait();
      flushSync(() => type(initial+"\\n"+personal));
      const before = editor().value;
      visible=false; scope++; render(); await wait();
      const hidden = !editor() && !/未发布|内部|项目复核/.test(text());
      const held = text().includes(personal) && text().includes("暂停保存");
      const blocked = !await flushAllAutoSaves("loom");
      render(720,false,true); await wait();
      const persists = text().includes(personal) && !editor();
      visible=true; scope++; current={...doc,evidence:[{...doc.evidence[0],version:"b2"}]};
      render(); await wait(); await wait();
      const mismatched = !editor() && !await flushAllAutoSaves("loom") && !writes.length;
      scope++; current=doc; render(); await wait();
      button("重试读取")?.click(); await wait();
      button("恢复编辑")?.click(); await wait();
      const restored = editor()?.value===before && !writes.length;
      const saved = restored && await flushAllAutoSaves("loom");
      return {hidden,held,blocked,persists,mismatched,restored,saved,writes:writes.map(w=>[w.proposal,w.revision,w.body===before])};
    };
  `
    );
    assert.deepEqual(result, {
      hidden: true,
      held: true,
      blocked: true,
      persists: true,
      mismatched: true,
      restored: true,
      saved: true,
      writes: [["preview", 1, true]],
    });
  }
);

test(
  "Loom keeps input typed in flight through a failed read and requires confirmation to discard it",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<Record<string, unknown>>(
      t,
      renderer +
        `
    window.exercise = async () => {
      render(); await wait(); button("编辑预览").click(); await wait();
      mode="saving";
      type(initial+"\\n新增观点"); await wait();
      const saving = flushAllAutoSaves("loom"); await wait();
      type(initial+"\\n新增观点 "+personal); await wait();
      visible=false; scope++; render(720,false,true); await wait();
      hold(); const rejected = !await saving; await wait();
      const safe = !editor() && !/未发布|项目复核/.test(text()) && text().includes(personal);
      button("放弃本次输入")?.click(); await wait();
      const asks = !!button("确认放弃");
      button("保留输入")?.click(); await wait();
      const retained = text().includes(personal) && !await flushAllAutoSaves("loom");
      button("放弃本次输入")?.click(); await wait();
      button("确认放弃")?.click(); await wait();
      const discarded = !text().includes(personal) && await flushAllAutoSaves("loom");
      return {rejected,safe,asks,retained,discarded,writes:writes.length};
    };
  `
    );
    assert.deepEqual(result, {
      rejected: true,
      safe: true,
      asks: true,
      retained: true,
      discarded: true,
      writes: 1,
    });
  }
);
