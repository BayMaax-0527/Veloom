import assert from "node:assert/strict";
import test from "node:test";
import { setUp } from "./fixtures/CoreHarness.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const renderer = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import "./packages/ui/src/styles/Theme.css";
  import "./packages/ui/src/components/LoomCore.css";
  import "./packages/ui/src/components/FileWorkspace.css";
  import "./packages/ui/src/components/CoreBriefPanel.css";
  import { TodoCatalogList } from "./packages/ui/src/components/TodoCatalogList";
  import { LoomWorkbenchV2DocDetail } from "./packages/ui/src/components/LoomWorkbenchV2DocDetail";
  import { CoreDeliveryReview } from "./packages/ui/src/components/CoreDeliveryReview";
  import { CoreBriefPanel } from "./packages/ui/src/components/CoreBriefPanel";
  const root = createRoot(document.getElementById("app"));
  const wait = () => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  const get = selector => document.querySelector(selector);
  const all = selector => Array.from(document.querySelectorAll(selector));
  const button = label => all("button").find(b=>b.textContent.trim()===label);
  const label = name => all("button").find(b=>b.getAttribute("aria-label")===name);
  const noop = ()=>{};
  const run = async ()=>{};
  const when = "2026-12-10T01:00:00Z";
  const p = {id:"draft",title:"回复原信",refs:["a","b","c","d","e"],targetRef:"a",kind:"draft",priority:"high",
    target:"lead@example.test · 本期名册",due:"",risk:"请核对",why:"原件要求确认",options:[],body:"汇总",state:"preview",request:"u"};
  const quote = "本期正式12人，候补3人。";
  const evidence = {id:"a",source:"s",origin:"o",version:"v",start:0,end:quote.length,when,subject:"本人",attribute:"正式",
    value:"12人",type:"request",actor:"收件人",title:"名册",locator:"同一封",positions:["首段"],quote};
  const doc = {id:"m",title:"名册",revision:3,author:"model",group:"部门",createdAt:when,status:"current",domain:"work",
    note:"",period:"本期",topic:"名册",body:"上报范围",proposals:[p],unknowns:[],reasons:[],decisions:[],links:[],conclusion:"请确认",
    evidence:[evidence,{...evidence,id:"b",attribute:"候补",value:"3人"},{...evidence,id:"c",origin:"other"},
      {...evidence,id:"d",start:88,end:88+quote.length},{...evidence,id:"e",version:"v2"}]};
  const inspections = [],seen = [],issued = [];
  window.veloom = {loom2:{onUpdated:()=>noop,onProgress:()=>noop,core:{
    deliveryList:async()=>[],deliveryIssue:async x=>{issued.push(x);return null},
    deliveryReview:async item=>({item,reviewId:"r",from:"test@example.test",subject:"主题",thread:"<m@example.test>",
      target:"lead@example.test",title:p.title,kind:p.kind,body:p.body,risk:p.risk,expiresAt:new Date(Date.now()+300000).toISOString()}),
    arrange:async input=>{seen.push(input);return {held:[],skipped:[],references:[]}},
    inspect:async (_,id)=>{inspections.push(id);return {content:quote,start:0,end:quote.length,label:"名册"}}
  }}};
  const render = (section,width=652) => flushSync(()=>root.render(<div style={{width,height:690}}>{section}</div>));
  const inside = (el,width) => {
    if (!el) return false;
    const b=el.getBoundingClientRect();
    return b.width>20 && b.height>15 && b.left>=0 && b.right<=width+1 &&
      el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
  };
`;

test(
  "Todo status and filters reach all five categories at each width without duplicate Loom controls",
  desktopOptions,
  async (t) => {
    const h = setUp(t);
    changeTask(h.journal, { op: "create", title: "手工待办", domainScope: "work" });
    changeTask(h.journal, { op: "create", title: "个人记录", domainScope: "personal" });
    const tasks = listTasks(h.journal, []);
    const rows = await exerciseDesktop<{ width: number; occluded: string[]; visited: number }[]>(
      t,
      renderer +
        `
    window.exercise = async () => {
      const result = [];
      const manual = ${JSON.stringify(tasks)};
      const ai = {...manual[0],origin:"ai",actionId:p.id,fingerprint:"ai",title:p.title,threadKey:"m"};
      for(const width of [940,886,740,652,520,430]) {
        const visited = new Set();
        const show = tasks => render(<TodoCatalogList key={width} actions={[ai,...tasks]} activeCategory="open" nowMs={Date.now()}
          searchQuery="" runningCycle={false} onSearchQueryChange={noop} onSelectCategory={category=>visited.add(category)}
          onSelectAction={noop} onStartCreate={noop} onRefresh={run} onRunFastCycle={run} onOpenLoomPanorama={noop}
          onCompleteTodo={run} onDeleteTodo={run}/>,width);
        show(manual.slice(0,1)); await wait();
        const targets = [label("待办状态"),get("[aria-label=搜索待办]"),label("筛选与排序"),button("新建待办")];
        const occluded = targets.filter(e=>!inside(e,width)).map(e=>{
          if(!e) return "missing";
          const b=e.getBoundingClientRect();
          const hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
          return [e.getAttribute("aria-label")||e.textContent,b.x,b.y,b.width,b.height,hit?.className].join(" ");
        });
        if (label("批量管理待办") || label("前往脉络") || label("刷新待办列表") || button("检查更新") ||
          get(".vl-todo-table-columns, .vl-todo-row-domain, [title=查看判断依据]")) occluded.push("duplicate controls");
        const menuItem = name => all(".file-action-menu button").find(b=>b.textContent.trim().startsWith(name));
        for (const [menu,names] of [["待办状态",["待处理","已延后","已闭环"]],["筛选与排序",["工作","个人"]]]) {
          for (const name of names) {
            label(menu)?.click(); await wait();
            if (menuItem("批量管理待办")) occluded.push("batch offered for one manual row");
            const tab = menuItem(name);
            if (inside(tab,width)) tab.click(); else occluded.push(name);
            await wait();
          }
        }
        show(manual); await wait();
        label("筛选与排序")?.click(); await wait();
        const batch = menuItem("批量管理待办");
        if (inside(batch,width)) batch.click(); else occluded.push("batch missing");
        await wait();
        button("全选")?.click(); await wait();
        if (!button("批量完成") || all(".vl-todo-row.is-selected").length!==2 ||
          get(".vl-todo-row.is-selected")?.innerText.includes(ai.title) || label("待办状态")) occluded.push("batch scope");
        button("退出选择")?.click(); await wait();
        result.push({width,occluded,visited:visited.size});
      }
      return result;
    };
  `
    );
    assert.equal(rows.length, 6);
    assert.deepEqual(
      rows.filter((r) => r.occluded.length || r.visited !== 5),
      []
    );
  }
);

test(
  "The same quote appears once while each evidence ID stays addressable, with focus returned after inspection",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{
      rows: number;
      refs: number;
      anchors: number[];
      mark: string;
      focused: boolean;
      inspections: string[];
      starts: number;
    }>(
      t,
      renderer +
        `
    window.exercise=async()=>{
      render(<div className="lc"><LoomWorkbenchV2DocDetail doc={doc} goBack={noop} run={run} onSaved={run}/></div>);
      await wait();
      const rows=all(".lc-proof .lc-list button").length;
      const starts = new Set(all(".lc-proof .lc-list button > span:nth-child(2)").map(el=>el.getBoundingClientRect().left)).size;
      const anchors=doc.evidence.map(e=>all("#lc-"+e.id).length);
      get(".lc-proposal details summary").click(); await wait();
      const refs=all(".lc-proposal details button").length;
      const trigger=get(".lc-proposal details button");
      trigger.focus(); trigger.click(); await wait();
      const mark=get("mark")?.textContent;
      label("关闭原件")?.click(); await wait(); await wait();
      return {rows,refs,anchors,mark,inspections,starts,focused:document.activeElement===trigger};
    };
  `
    );
    assert.deepEqual(result, {
      rows: 4,
      refs: 4,
      anchors: [1, 1, 1, 1, 1],
      mark: "本期正式12人，候补3人。",
      inspections: ["a"],
      starts: 1,
      focused: true,
    });
  }
);

test("Signing review lands just below the toolbar, even if the actions wrap", desktopOptions, async (t) => {
  const results = await exerciseDesktop<{ width: number; gap: number; clear: boolean }[]>(
    t,
    renderer +
      `
    window.exercise=async()=>{
      const result=[];
      for (const width of [652,390]) {
        render(<div className="lc lc-screen" key={width}><div className="lc-scroll"><div className="lc-wrap">
          <LoomWorkbenchV2DocDetail doc={doc} goBack={noop} run={run} onSaved={run}/>
        </div></div></div>,width);
        await wait();
        button("审阅回复").click();
        await wait(); await wait();
        const bottom=get(".lc-toolbar").getBoundingClientRect().bottom;
        const title=get(".lc-delivery-heading h3");
        const gap=title.getBoundingClientRect().top-bottom;
        const clear=get(".lc-proposal").getBoundingClientRect().bottom<=bottom;
        result.push({width,gap,clear});
      }
      return result;
    };
  `
  );
  assert.equal(results.length, 2);
  for (const row of results) assert.ok(row.clear && row.gap >= 8 && row.gap <= 24, JSON.stringify(row));
});

test(
  "Review uses the same required date and clock popovers as other pages and cancellation signs nothing",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{
      fields: number;
      native: number;
      fit: boolean;
      opened: boolean;
      cancelled: boolean;
      launcher: boolean[];
      issued: unknown[];
    }>(
      t,
      renderer +
        `
    window.exercise=async()=>{
      render(<><div className="lc"><CoreDeliveryReview doc={doc} disabled={false} onRefresh={run}/></div>
        <div className="vl-quick-chat"><button className="vl-quick-launcher">快捷对话</button></div></>,520);
      await wait();
      const chat=get(".vl-quick-chat");
      const visible=()=>getComputedStyle(chat).visibility==="visible" && getComputedStyle(chat).pointerEvents!=="none";
      const launcher=[visible()];
      button("审阅回复").click(); await wait();
      launcher.push(visible());
      for(const attr of ["data-pinned","data-expanded"]){
        chat.setAttribute(attr,"true");
        launcher.push(visible());
        chat.removeAttribute(attr);
      }
      button("指定时段").click(); await wait();
      const controls=all(".lc-delivery-time .vl-picker-trigger");
      const fit=controls.every(b=>inside(b,520));
      const native=all("input[type=datetime-local]").length;
      label("开始日期")?.click(); await wait();
      const calendar=!!get(".vl-date-popover") && !button("清除");
      button("今天")?.click(); await wait();
      label("开始时间")?.click(); await wait();
      const clock=all("[aria-label=分钟] button");
      const opened=calendar && clock.length===60 && !button("不限时间");
      clock[29]?.click(); await wait();
      const changed=label("开始时间")?.textContent.endsWith(":29");
      document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true})); await wait();
      button("返回选择").click(); await wait();
      launcher.push(visible());
      return {fields:controls.length,native,fit,opened:!!(opened&&changed),cancelled:!!button("审阅回复")&&!get(".lc-delivery-time"),launcher,issued};
    };
  `
    );
    assert.deepEqual(result, {
      fields: 4,
      native: 0,
      fit: true,
      opened: true,
      cancelled: true,
      launcher: [true, false, true, true, true],
      issued: [],
    });
  }
);

test(
  "Opening only a deadline review marks it once and never shows an assignment or keeps a revoked text",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{
      visible: boolean;
      arrange: boolean;
      withdrawn: boolean;
      seen: unknown[];
    }>(
      t,
      renderer +
        `
    window.exercise=async()=>{
      const change={id:"c",matter:"m",revision:1,title:"月度资料",detail:"原记录中的期限临近",domain:"work",deadlineReview:true,risk:false};
      function update(unread,allowed=true){
        const brief={id:"base",readId:"v",scope:1,items:[],later:[],changes:allowed?[{...change,unread}]:[],conflicts:[],notify:false};
        const app={loom:{loom2Snapshot:{options:{enabled:allowed},brief}},nav:{}};
        render(<CoreBriefPanel app={app} close={noop}/>);
      }
      update(true);await wait();
      get(".lb-group summary").click();await wait();
      update(false);await wait();
      const panel=get(".lb-panel");
      const visible=panel.innerText.includes("临期复核") && panel.innerText.includes("月度资料")&&!panel.innerText.includes("未读");
      const arrange=!!get(".lb-panel textarea")||panel.innerText.includes("按看到的编号");
      update(false,false);await wait();
      return {visible,arrange,withdrawn:!panel.innerText.includes("月度资料")&&panel.innerText.includes("范围已变化"),seen};
    };
  `
    );
    assert.deepEqual(result, {
      visible: true,
      arrange: false,
      withdrawn: true,
      seen: [{ op: "seen", id: "v", section: "changes" }],
    });
  }
);
