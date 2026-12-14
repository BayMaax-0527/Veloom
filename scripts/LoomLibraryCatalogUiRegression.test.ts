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
  const menu = async label => {
    await tap(".editor-header [aria-label='更多文档操作']");
    await click(label);
  };
  const target = paragraphTarget(qa.shared);
  const initial = qa.policy.body;
`;

test(
  "Document, paragraph, matter, task and draft links land on the exact object without fabricating a duty",
  desktopOptions,
  async (t) => {
    const report = await exerciseDesktop(
      t,
      mount +
        `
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
      const adopters = !el(".lc-adoptions,.lc-task-links,.lc-outputs") &&
        !/人员成本测算|3 份稿件|西区核对|下期规划/.test(text());
      await click("事项3");
      await tap(".lc-progress-list button");
      const article = /年度经营预算.*9 份可用.*按正式名单预汇总.*候补人员是否另计成本/s.test(text())
        && !el(".lc-task-links, .lc-outputs, .lc-citation");
      await click("查看经过");
      const matter = article && /年度预算人员口径.*第 2 段.*部门预算汇总办法.*第 1 段/s.test(el(".lc-matter-history").innerText);
      await tap(".lc-matter-history .lc-citation");
      const back = el(".lc-memory section[aria-current]").getAttribute("aria-label");
      await qa.list("todos");
      const task = [...document.querySelectorAll(".vl-todo-row-title")].find(e=>e.innerText.includes("完成本季度预算汇总"));
      task.closest("button").click(); await wait(); await wait();
      await tap("[data-manuscript=south]");
      const active = el(".lc-proposal[data-selected]")?.id;
      const correct = active === "lc-south" && !el("#lc-west,#lc-plan,.lc-outputs");
      await tap(".lc-manuscript-actions [aria-haspopup=menu]");
      await click("查看依据");
      const precise = /年度预算人员口径.*第 2 段/s.test(el(".lc-task-proof").innerText) &&
        !/部门预算汇总办法/.test(el(".lc-task-proof").innerText);
      await tap(".lc-task-proof .lc-citation");
      const restored = el(".lc-memory section[aria-current]").getAttribute("aria-label");
      await menu("源码编辑");
      const area = field("文档正文");
      const selection = area.value.slice(area.selectionStart,area.selectionEnd) === qa.roster.paragraphs[1].text;
      await click("完成");
      await qa.show(qa.mail.id);
      const reply = el(".lc-memory").innerText;
      return {nav,active,results,hit,adopters,matter,back,correct,precise,restored,selection,
        direct:!el(".lc-adoptions") && !/事项|份稿件|项待办/.test(reply),writes:qa.edits.length};
    };
  `
    );
    assert.deepEqual(report, {
      nav: ["全景", "事项3", "文档5"],
      active: "lc-south",
      results: 2,
      hit: true,
      adopters: true,
      matter: true,
      back: "第 2 段",
      correct: true,
      precise: true,
      restored: "第 2 段",
      selection: true,
      direct: true,
      writes: 0,
    });
  }
);

test(
  "Standalone memory can be edited, saved, restored as a new head and exported with no model or tasks",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise = async () => {
      await qa.show(qa.policy.id);
      const clean = !/纠正与反馈|当前判断|待审内容|签发/.test(text());
      await menu("源码编辑");
      await type("文档标题","差旅报销制度");
      await type("文档正文", initial + "\\n\\n经本人核对。");
      field("文档正文").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"s",ctrlKey:true}));
      await wait(); await wait();
      await type("文档正文", initial + "\\n\\n本人补充文本。");
      const until = Date.now() + 3000;
      while(qa.edits.length < 2 && Date.now() < until) await wait();
      await wait();
      const auto = qa.edits.length === 2 && text().includes("已自动保存");
      await click("完成");
      await menu("历史差异");
      const diff = !!el(".lc-diff ins") && !!el(".lc-diff del");
      const select=el("select[aria-label='选择历史版本']");
      select.value="0"; select.dispatchEvent(new Event("change",{bubbles:true})); await wait();
      await click("恢复为新版本"); await click("取消");
      const canceled=qa.edits.length===2;
      await click("恢复为新版本"); await click("确认恢复");
      await menu("导出 Markdown");
      const request = qa.edits.at(-1);
      const restored = new Set(qa.edits.map(edit=>edit.requestId)).size === 3 && qa.edits.every(edit=>edit.requestId?.length===36) &&
        request.id===qa.policy.id && request.title===qa.policy.title && request.body===initial &&
        request.revision===3 && request.resolutionBase===1 && text().includes("费用报销制度");
      const exported=qa.exports[0]?.documents[0];
      return {clean,auto,diff,canceled,restored,edits:qa.edits.length,exported:exported.id===qa.policy.id && exported.revision===4};
    };
  `
    );
    assert.deepEqual(result, {
      clean: true,
      auto: true,
      diff: true,
      canceled: true,
      restored: true,
      edits: 3,
      exported: true,
    });
  }
);

test(
  "Memory uses the shared split and rich editor and keeps formatted text passive on reopening",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise = async () => {
      await qa.show(qa.policy.id);
      await menu("分栏预览");
      const body = "## 复核\\n\\n<u>重点</u> ==说明== [原件](https://fixture.invalid/)";
      const files = ".editor-header :is([data-tool-id=image],[data-tool-id=attachment])";
      const source = !!field("文档正文") && !el(files);
      await type("文档正文",body);
      const formatted = () => el(".lc-document-text u")?.innerText === "重点" &&
        el(".lc-document-text mark")?.innerText === "说明" && !el(".lc-document-text a, .lc-document-text img");
      const split = formatted();
      await qa.flush(); await wait();
      await menu("可视化编辑");
      const rich = !!el(".vl-mdx-page") && !!el(".editor-header [data-tool-id=bold]") && !el(files);
      await click("完成");
      await qa.show(qa.policy.id,null,true);
      return {source,split,rich,reopened:formatted(),writes:qa.edits.length,exact:qa.edits[0]?.body===body};
    };
  `
    );
    assert.deepEqual(result, {
      source: true,
      split: true,
      rich: true,
      reopened: true,
      writes: 1,
      exact: true,
    });
  }
);

test(
  "Todo list opens a grouped review once. Its other manuscript links back to a different document, and the side catalog works without files",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise=async()=>{
      await qa.list("todos");
      const titles=[...document.querySelectorAll(".vl-todo-row-title")];
      titles.find(e=>e.innerText.includes("完成本季度预算汇总")).closest("button").click();
      await wait(); await wait();
      const reviewed=el(".lc-proposal[data-selected]")?.id==="lc-plan" &&
        document.querySelectorAll(".lc-manuscripts [role=tab]").length===4;
      await tap("[data-manuscript=west]");
      const west=el(".lc-proposal[data-selected]")?.id==="lc-west";
      await tap(".lc-manuscript-actions [aria-haspopup=menu]");
      await click("查看依据");
      await tap(".lc-task-proof .lc-citation");
      const source=el("h1")?.innerText==="部门预算汇总办法" && el("section[aria-current]")?.getAttribute("aria-label")==="第 1 段";
      await qa.list("catalog");
      await type("筛选内容目录","交通补贴");
      const only=document.querySelectorAll(".rcat-item-btn").length===1;
      await tap(".rcat-item-btn");
      const side=el("h1")?.innerText==="费用报销制度" && !button("返回") && !button("在脉络中查看");
      await menu("在脉络中查看");
      if (qa.opens.at(-1)?.id!==qa.policy.id) throw Error("右栏定位错误");
      return {rows:titles.length,reviewed,west,source,only,side,writes:qa.edits.length};
    };
  `
    );
    assert.deepEqual(result, {
      rows: 3,
      reviewed: true,
      west: true,
      source: true,
      only: true,
      side: true,
      writes: 0,
    });
  }
);

test(
  "A blank document without original quotes stays editable and its previous title and body can be restored",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise = async () => {
      await qa.show(qa.policy.id);
      await menu("源码编辑");
      await type("文档正文","");
      await click("完成");
      const blank = text().includes("文档正文为空") && qa.snapshot().library[0].evidence.length===0;
      await menu("历史差异"); await click("恢复为新版本"); await click("确认恢复");
      const valid = qa.snapshot().library[0].body===initial && qa.edits[1].resolutionBase===1;
      return {blank, valid, count:qa.edits.length};
    };
  `
    );
    assert.deepEqual(result, { blank: true, valid: true, count: 2 });
  }
);

test(
  "Only a newly saved, matching version enters chat. Incoming edits and changed scope stop an in-flight reference",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise = async () => {
      await qa.show(qa.policy.id,null,true);
      await menu("源码编辑");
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
  `
    );
    assert.deepEqual(result, {
      sent: true,
      correct: true,
      mergedBlocked: true,
      merged: true,
      switched: true,
      withdrawn: true,
      total: 1,
      edits: 2,
    });
  }
);

test(
  "Stale history cannot overwrite a newer paragraph, conflicts preserve input and withdrawn authority hides it",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise=async()=>{
      await qa.show(qa.policy.id);
      await menu("源码编辑");
      const mine = initial.replace("交通补贴","差旅补贴");
      const other = initial.replace("交通补贴","出行补贴");
      await type("文档正文",mine);
      qa.remote(other);
      const blocked = !await qa.flush(); await wait(); await wait();
      const preserved = field("文档正文").value === mine && qa.edits.length===0;
      await click("选用我的输入"); await click("保存合并结果");
      await click("完成"); await menu("历史差异"); await click("恢复为新版本");
      qa.remote("新版本，需保留。");
      await click("确认恢复");
      const stale = qa.edits.length === 1 && text().includes("新版本，需保留。");
      await menu("源码编辑");
      await type("文档正文","新版本，需保留。\\n\\n灵犀留档");
      await qa.access(false);
      const hidden = !field("文档正文") && !/费用报销制度|新版本，需保留|差旅补贴/.test(text()) && text().includes("灵犀留档");
      const paused = !await qa.flush();
      await qa.access(true);
      const resumed = field("文档正文")?.value.endsWith("灵犀留档") && await qa.flush();
      return {blocked,preserved,stale,hidden,paused,resumed,count:qa.edits.length};
    };
  `
    );
    assert.deepEqual(result, {
      blocked: true,
      preserved: true,
      stale: true,
      hidden: true,
      paused: true,
      resumed: true,
      count: 2,
    });
  }
);

test(
  "Light, dark and narrow toolbars stay usable. The right pane can edit and expand the exact citation",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(
      t,
      mount +
        `
    window.exercise=async()=>{
      const failed=[];
      await wait(); await click("文档5");
      for (const width of [935,760,648,520,430,345]) {
        await qa.layout(width, width%2===0);
        const targets = [...document.querySelectorAll(".vl-capsule-seg-btn"),field("搜索文档"),el(".lc-export-button")];
        if (button("更新脉络") || el(".lc-coverage")) failed.push("unrelated controls on document list");
        for(const item of targets) {
          const r = item.getBoundingClientRect();
          if(r.width < 28 || r.x < -1 || r.right > width+1 || !item.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))
            failed.push([width,item.textContent]);
        }
      }
      await qa.show(qa.roster.id,target);
      for (const cell of document.querySelectorAll(".lc-document,.lc-memory,.editor-header")) {
        if (cell.scrollWidth>cell.clientWidth+2) failed.push([cell.className,cell.scrollWidth-cell.clientWidth]);
      }
      const mark=el(".lc-memory section[aria-current]");
      if (mark!==document.activeElement || mark.getBoundingClientRect().top < el(".editor-header").getBoundingClientRect().bottom-1)
        failed.push("selected paragraph is obscured");
      await qa.show(qa.roster.id,target,true);
      await menu("在脉络中查看");
      const right=qa.opens[0].id === qa.roster.id && qa.opens[0].anchor === target && !el(".lc-adoptions");
      await menu("源码编辑"); await type("文档标题","本人核过的预算口径");
      field("文档标题").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"s",ctrlKey:true}));
      await wait(); await wait();
      const saved=qa.edits.length===1 && qa.edits[0].id===qa.roster.id;
      await click("完成");
      const send=await qa.submit();
      await qa.access(false);
      const revoked=!el(".lc-document") && !/预算口径|无效的缓存标题/.test(text()) && !qa.submit();
      return {failed,right,saved,send,sent:qa.sent(),revoked};
    };
  `
    );
    assert.deepEqual(result, { failed: [], right: true, saved: true, send: true, sent: 1, revoked: true });
  }
);
