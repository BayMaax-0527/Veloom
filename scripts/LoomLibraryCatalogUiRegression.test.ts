import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const mount = `
  import { mountCatalog } from "./scripts/fixtures/LibraryCatalogDesktop";
  import { paragraphTarget } from "./packages/ui/src/components/LoomCatalog";
  const qa = mountCatalog();
  const { click, button, field, type, wait } = qa;
  const text = () => document.body.innerText;
  const el = css => document.querySelector(css);
  const tap = async css => { const e = el(css); if(!e) throw Error("Not found "+css); e.click(); await wait(); await wait(); };
  const target = paragraphTarget(qa.shared);
  const initial = qa.policy.body;
`;

test("Document, paragraph, matter, task and draft links land on the exact object without fabricating a duty", desktopOptions, async t => {
  const report = await exerciseDesktop(t, mount + `
    window.exercise = async () => {
      await wait();
      const nav = [...document.querySelectorAll(".vl-capsule-seg-btn")].map(b => b.innerText.replace(/\\s/g,""));
      await click("文档5");
      await type("搜索文档","本批候补单列");
      const results = document.querySelectorAll(".lc-library-list button").length;
      await tap(".lc-library-list button");
      const selected = el(".lc-memory section[aria-current]");
      const hit = selected.getAttribute("aria-label") === "第 2 段" && selected === document.activeElement;
      if (/份稿件|条依据|全部原文依据/.test(text()) || el(".lc-proof")) throw Error("正文中混入来源清单或关联数");
      await tap(".lc-memory section[aria-current] summary");
      const adopters = /年度经营预算/.test(text()) && /人员成本测算/.test(text()) &&
        /3 份稿件/.test(text()) && !/西区核对|下期规划/.test(text());
      await click("事项年度经营预算", selected);
      const matter = /当前进展.*已做的决定.*分歧与待核实信息.*相关待办.*进展记录/s.test(text());
      await tap(".lc-citation");
      const back = el(".lc-memory section[aria-current]").getAttribute("aria-label");
      await tap(".lc-memory section[aria-current] summary");
      await click("草稿南区催办");
      const active = el(".lc-catalog button[aria-current=page]")?.title;
      const selectedCard = el(".lc-proposal[data-selected]");
      const correct = selectedCard.id === "lc-south" && selectedCard.getBoundingClientRect().top >= el(".lc-toolbar").getBoundingClientRect().bottom - 2
        && selectedCard === document.activeElement && selectedCard.nextElementSibling.matches(".lc-cited");
      const precise = /年度预算人员口径 · 第 2 段/.test(el(".lc-cited").innerText) && !/部门预算汇总办法/.test(el(".lc-cited").innerText);
      await click("返回");
      const restored = el(".lc-memory section[aria-current]").getAttribute("aria-label");
      await click("编辑");
      const area = field("文档正文");
      const selection = area.value.slice(area.selectionStart,area.selectionEnd) === qa.roster.paragraphs[1].text;
      await click("阅读");
      await qa.show(qa.mail.id);
      await tap(".lc-adoptions summary");
      const reply = el(".lc-adoptions summary").innerText;
      return {nav,active,results,hit,adopters,matter,back,correct,precise,restored,selection,
        direct:/1 项待办.*1 份稿件/.test(reply) && !reply.includes("事项"),writes:qa.edits.length};
    };
  `);
  assert.deepEqual(report, {
    nav: ["全景", "事项3", "文档5"], active: "事项", results: 2, hit: true, adopters: true, matter: true,
    back: "第 2 段", correct: true, precise: true, restored: "第 2 段", selection: true, direct: true, writes: 0,
  });
});

test("Standalone memory can be edited, saved, restored as a new head and exported with no model or tasks", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise = async () => {
      await qa.show(qa.policy.id);
      const clean = !/纠正与反馈|当前判断|待审内容|签发/.test(text());
      await click("编辑");
      await type("文档标题","差旅报销制度");
      await type("文档正文", initial + "\\n\\n经本人核对。");
      await click("保存");
      await type("文档正文", initial + "\\n\\n本人补充文本。");
      const until = Date.now() + 3000;
      while(qa.edits.length < 2 && Date.now() < until) await wait();
      await wait();
      const auto = qa.edits.length === 2 && text().includes("已保存");
      await click("阅读");
      await click("历史差异");
      const diff = !!el(".lc-diff ins") && !!el(".lc-diff del");
      const select=el("select[aria-label='选择历史版本']");
      select.value="0"; select.dispatchEvent(new Event("change",{bubbles:true})); await wait();
      await click("恢复为新版本"); await click("取消");
      const canceled=qa.edits.length===2;
      await click("恢复为新版本"); await click("确认恢复");
      await tap(".lc-detail .lc-export-button");
      const request = qa.edits.at(-1);
      const restored = new Set(qa.edits.map(edit=>edit.requestId)).size === 3 && qa.edits.every(edit=>edit.requestId?.length===36) &&
        request.id===qa.policy.id && request.title===qa.policy.title && request.body===initial &&
        request.revision===3 && request.resolutionBase===1 && text().includes("费用报销制度");
      const exported=qa.exports[0]?.documents[0];
      return {clean,auto,diff,canceled,restored,edits:qa.edits.length,exported:exported.id===qa.policy.id && exported.revision===4};
    };
  `);
  assert.deepEqual(result, { clean: true, auto: true, diff: true, canceled: true, restored: true, edits: 3, exported: true });
});

test("Todo list opens a grouped review once. Its other manuscript links back to a different document, and the side catalog works without files", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise=async()=>{
      await qa.list("todos");
      const titles=[...document.querySelectorAll(".vl-todo-row-title")];
      titles.find(e=>e.innerText.includes("完成本季度预算汇总")).closest("button").click();
      await wait(); await wait();
      const reviewed=el(".lc-proposal[data-selected]")?.id==="lc-primary" &&
        document.querySelectorAll(".lc-siblings button").length===4;
      await click("草稿西区核对",el(".lc-siblings"));
      const west=el(".lc-proposal[data-selected]")?.id==="lc-west";
      await tap("#lc-west + .lc-cited .lc-citation");
      const source=el("h1")?.innerText==="部门预算汇总办法" && el("section[aria-current]")?.getAttribute("aria-label")==="第 1 段";
      await qa.list("catalog");
      await type("筛选内容目录","交通补贴");
      const only=document.querySelectorAll(".rcat-item-btn").length===1;
      await tap(".rcat-item-btn");
      const side=el("h1")?.innerText==="费用报销制度" && !button("返回") && !!button("在脉络中查看");
      return {rows:titles.length,reviewed,west,source,only,side,writes:qa.edits.length};
    };
  `);
  assert.deepEqual(result, { rows: 3, reviewed: true, west: true, source: true, only: true, side: true, writes: 0 });
});

test("A blank document without original quotes stays editable and its previous title and body can be restored", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise = async () => {
      await qa.show(qa.policy.id);
      await click("编辑");
      await type("文档正文","");
      await click("阅读");
      const blank = text().includes("文档正文为空") && qa.snapshot().library[0].evidence.length===0;
      await click("历史差异"); await click("恢复为新版本"); await click("确认恢复");
      const valid = qa.snapshot().library[0].body===initial && qa.edits[1].resolutionBase===1;
      return {blank, valid, count:qa.edits.length};
    };
  `);
  assert.deepEqual(result, { blank: true, valid: true, count: 2 });
});

test("Only a newly saved, matching version enters chat. Incoming edits and changed scope stop an in-flight reference", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise = async () => {
      await qa.show(qa.policy.id,null,true);
      await click("编辑");
      await type("文档标题","已确认的费用报销制度");
      const sent = await qa.submit();
      await wait(); await wait();
      const a = qa.attachments[0];
      const correct = a?.id==="loom2:"+qa.policy.id && a.name==="已确认的费用报销制度" &&
        a.library?.revision===2 && !("body" in a) && !JSON.stringify(a).includes("交通补贴");
      await type("文档正文",initial.replace("适用范围","生效范围"));
      qa.remote(initial.replace("交通补贴","差旅津贴"));
      const mergedBlocked = await qa.submit()===false;
      await wait(); await wait();
      const merged = field("文档正文").value===initial.replace("适用范围","生效范围").replace("交通补贴","差旅津贴") &&
        text().includes("本次未带入对话");
      const release = qa.delayRead();
      const pending = qa.submit();
      await wait();
      await qa.show(qa.roster.id,null,true);
      release();
      const switched = await pending===false;
      const release2 = qa.delayRead();
      const stale = qa.submit();
      await wait();
      await qa.access(false);
      release2();
      const withdrawn = await stale===false;
      return {sent,correct,mergedBlocked,merged,switched,withdrawn,total:qa.sent(),edits:qa.edits.length};
    };
  `);
  assert.deepEqual(result, { sent: true, correct: true, mergedBlocked: true, merged: true, switched: true, withdrawn: true, total: 1, edits: 2 });
});

test("Stale history cannot overwrite a newer paragraph, conflicts preserve input and withdrawn authority hides it", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise=async()=>{
      await qa.show(qa.policy.id);
      await click("编辑");
      const mine = initial.replace("交通补贴","差旅补贴");
      const other = initial.replace("交通补贴","出行补贴");
      await type("文档正文",mine);
      qa.remote(other);
      const blocked = !await qa.flush(); await wait(); await wait();
      const preserved = field("文档正文").value === mine && qa.edits.length===0;
      await click("选用我的输入"); await click("保存合并结果");
      await click("阅读"); await click("历史差异"); await click("恢复为新版本");
      qa.remote("新版本，需保留。");
      await click("确认恢复");
      const stale = qa.edits.length === 1 && text().includes("新版本，需保留。");
      await click("编辑");
      await type("文档正文","新版本，需保留。\\n\\n灵犀留档");
      await qa.access(false);
      const hidden = !field("文档正文") && !/费用报销制度|新版本，需保留|差旅补贴/.test(text()) && text().includes("灵犀留档");
      const paused = !await qa.flush();
      await qa.access(true);
      const resumed = field("文档正文")?.value.endsWith("灵犀留档") && await qa.flush();
      return {blocked,preserved,stale,hidden,paused,resumed,count:qa.edits.length};
    };
  `);
  assert.deepEqual(result, { blocked: true, preserved: true, stale: true, hidden: true, paused: true, resumed: true, count: 2 });
});

test("Light, dark and narrow toolbars stay usable. The right pane can edit and open the correct adoption", desktopOptions, async t => {
  const result = await exerciseDesktop(t, mount + `
    window.exercise=async()=>{
      const failed=[];
      await wait(); await click("文档5");
      for (const width of [935,760,648,520,430,345]) {
        await qa.layout(width, width%2===0);
        const targets = [...document.querySelectorAll(".vl-capsule-seg-btn"),field("搜索文档"),el(".lc-export-button"),button("更新脉络")];
        for(const item of targets) {
          const r = item.getBoundingClientRect();
          if(r.width < 28 || r.x < -1 || r.right > width+1 || !item.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))
            failed.push([width,item.textContent]);
        }
      }
      await qa.show(qa.roster.id,target);
      for (const cell of document.querySelectorAll(".lc-detail,.lc-memory,.lc-adoptions,.lc-toolbar,.lc-outputs")) {
        if (cell.scrollWidth>cell.clientWidth+2) failed.push([cell.className,cell.scrollWidth-cell.clientWidth]);
      }
      const mark=el(".lc-memory section[aria-current]");
      if (mark!==document.activeElement || mark.getBoundingClientRect().top < el(".lc-toolbar").getBoundingClientRect().bottom-1)
        failed.push("selected paragraph is obscured");
      await qa.show(qa.roster.id,target,true);
      await tap(".lc-adoptions summary");
      await click("草稿北区催办");
      const right=qa.opens[0].id === "budget" && qa.opens[0].anchor === "north";
      await click("编辑"); await type("文档标题","本人核过的预算口径");
      field("文档标题").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"s",ctrlKey:true}));
      await wait(); await wait();
      const saved=qa.edits.length===1 && qa.edits[0].id===qa.roster.id;
      await click("阅读");
      const send=await qa.submit();
      await qa.access(false);
      const revoked=!el(".lc-detail") && !/预算口径|无效的缓存标题/.test(text()) && !qa.submit();
      return {failed,right,saved,send,sent:qa.sent(),revoked};
    };
  `);
  assert.deepEqual(result, { failed: [], right: true, saved: true, send: true, sent: 1, revoked: true });
});
