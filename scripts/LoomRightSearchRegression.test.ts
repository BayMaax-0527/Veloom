import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

// The archive reader is no longer routed by App. Exercise its components in isolation.
const renderer = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import "./packages/ui/src/styles/Theme.css";
  import "./packages/ui/src/components/LoomCore.css";
  import "./packages/ui/src/components/LoomLibrary.css";
  import "./packages/ui/src/components/LoomReading.css";
  import "./packages/ui/src/components/LoomStars.css";
  import { RightWorkbenchTabStrip } from "./packages/ui/src/components/RightWorkbenchTabStrip";
  import { RightContentCatalog } from "./packages/ui/src/components/RightContentCatalog";
  import { RightLoomV2DocTab } from "./packages/ui/src/components/RightLoomV2Tab";
  import { LoomWorkbenchV2View } from "./packages/ui/src/components/LoomWorkbenchV2View";
  import { buildLoomCatalog, targetFor } from "./packages/ui/src/components/LoomCatalog";
  import { toSnapshot } from "./packages/ui/src/components/CoreOverview";
  import { libraryCase } from "./scripts/fixtures/LibraryCatalogCases";

  const { state, policy, mail } = libraryCase();
  const [first, second] = policy.paragraphs;
  first.text += "报销时上传本次差旅的票据原件。".repeat(50);
  second.text = "铁路出行请留存发票，乘机出行在结束后开具电子行程单，并核对乘机人。";
  policy.body = first.text + "\\n\\n" + second.text;
  mail.title = "密码=示例临时口令";
  mail.body = mail.paragraphs[0].text = "归档凭据仅限本人核实。";
  const root = createRoot(document.getElementById("app"));
  const main = {};
  const tabs={activeTabId:"catalog",tabs:[{id:"catalog",kind:"catalog",title:"内容索引"}]};
  function Archive({catalog,snapshot}){
    const [,refresh]=React.useReducer(v=>v+1,0);
    const select=id=>{tabs.activeTabId=id;refresh()};
    const open=(id,title,anchor)=>{
      let doc=tabs.tabs.find(t=>t.id===id);
      if(!doc){doc={id,title,kind:"loom2_doc",anchorSeq:0};tabs.tabs.push(doc)}
      doc.anchor=anchor;doc.anchorSeq++;select(id);
    };
    return <aside className="right-pane">
      <RightWorkbenchTabStrip tabs={[...tabs.tabs]} activeTabId={tabs.activeTabId} visible onSelectTab={select}/>
      <div className="rp-content-shell"><div className="rp-body">
        <div className="rp-pane-slot" style={{display:tabs.activeTabId==="catalog"?"flex":"none"}}>
          <RightContentCatalog loom2Docs={snapshot.libraryCards} loomCatalog={catalog} loom2Actions={[]} onOpenLoom2Doc={open}/>
        </div>
        {tabs.tabs.slice(1).map(t=><RightLoomV2DocTab key={t.id} docId={t.id} projectId="sample"
          anchor={t.anchor} anchorSeq={t.anchorSeq} active={t.id===tabs.activeTabId} catalog={catalog}
          onDirtyChange={value=>{t.dirty=value}} onOpenInLoomMain={(id,target)=>{
            Object.assign(main,{id,origin:"list",target,view:"docs"});void render()
          }}/>)}
      </div></div>
    </aside>;
  }
  window.veloom = { loom2: { core: { edit: async () => { throw Error("离线样本禁止保存"); } },
    onProgress: () => () => {} } };
  const frame = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  const wait = async () => {
    await frame();
    for (let i=0; i<60 && document.querySelector(".lc-document .dp-placeholder"); i++) await frame();
  };
  async function render() {
    const snapshot = toSnapshot(structuredClone(state));
    const catalog = buildLoomCatalog(snapshot);
    root.render(<div style={{display:"grid", gridTemplateColumns:"1fr 350px",gridTemplateRows:"640px"}}>
      <main>{main.id && <LoomWorkbenchV2View snapshot={snapshot} catalog={catalog} selectedDocId={main.id}
        highlightedAnchorId={main.target} docReturnTarget={main.origin} subView={main.view} searchQuery=""
        onRefreshAll={async () => {}}/>}</main>
      <Archive snapshot={snapshot} catalog={catalog}/>
    </div>);
    await wait(); await wait();
  }
  const el = css => document.querySelector(css);
  const active = () => tabs.tabs.find(t => t.id === tabs.activeTabId);
  const side = css => [...document.querySelectorAll(".right-pane " + css)].find(e => e.getClientRects().length);
  async function click(e) {
    if (!e || !e.getClientRects().length || e.disabled) throw Error("Missing control");
    e.click(); await wait(); await wait();
  }
  const change = async (field, value) => {
    const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto,"value").set.call(field, value);
    field.dispatchEvent(new Event("input",{ bubbles:true }));
    await wait();
  };
  const catalog = async q => {
    if (active().kind !== "catalog") await click(el('[data-tab-kind="catalog"]').closest('[role="tab"]'));
    await change(el(".rcat-search-input"),q);
    const results = document.querySelectorAll(".rcat-item-btn");
    if (results.length !== 1) throw Error("Expected a unique hit for " + q + ", got " + results.length);
    return results[0];
  };
  const selected = () => side(".lc-memory section[aria-current]");
  function landed(n) {
    const hit = selected();
    if (!hit || hit !== document.activeElement || hit.getAttribute("aria-label") !== "第 " + n + " 段") return false;
    const y = hit.getBoundingClientRect().top;
    return y >= side(".editor-header").getBoundingClientRect().bottom - 1 && y < side(".mde-preview").getBoundingClientRect().bottom;
  }
  const action = label => click([...document.querySelectorAll(".right-pane button")].find(b =>
    b.textContent.trim() === label && b.getClientRects().length));
  window.exercise = async () => {
    await render();

    const row = await catalog("电子行程单");
    const snippet = row.title.includes("第 2 段") && row.querySelector("mark")?.innerText === "电子行程单" &&
      row.querySelector("mark").getBoundingClientRect().right <= row.querySelector(".rcat-item-sub").getBoundingClientRect().right;
    await click(row);
    const target = targetFor(policy.id, second);
    const opened = landed(2) && active().anchor === target && side(".mde-preview").scrollTop > 0;
    await click(side(".editor-header [aria-label='更多文档操作']"));
    await action("在脉络中查看");
    const expanded = main.id === policy.id && main.origin === "list" && main.target === target &&
      el("main section[aria-current]")?.getAttribute("aria-label") === "第 2 段";
    const instance = side(".lc-document");
    side(".mde-preview").scrollTop = 0;
    await click(await catalog("电子行程单"));
    const repeated = landed(2);
    await click(await catalog("适用范围"));
    const reused = landed(1) && active().anchor === targetFor(policy.id, first) &&
      side(".lc-document") === instance && tabs.tabs.length === 2;
    await click(await catalog("费用报销制度"));
    const cleared = !selected() && !active().anchor && side(".mde-preview").scrollTop === 0;
    await click(await catalog("电子行程单"));
    // A newer document may keep a valid paragraph. A changed paragraph must
    // invalidate the old location even when the same words are still present.
    policy.paragraphs.reverse(); policy.revision++;
    policy.body = second.text + "\\n\\n" + first.text;
    await render();
    const moved = landed(1) && active().anchor === target;
    policy.paragraphs.reverse(); policy.revision++;
    policy.body = first.text + "\\n\\n" + second.text;
    await render();
    second.revision++; second.digest = "b".repeat(64); policy.revision++;
    second.text += "当月完成归档。"; policy.body = first.text + "\\n\\n" + second.text;
    await render();
    const expired = !selected() && side(".lc-memory [role=status]")?.innerText.includes("段落已更改") &&
      side(".mde-preview").scrollTop === 0;
    await click(await catalog("电子行程单"));
    const refreshed = landed(2) && active().anchor === targetFor(policy.id, second) && active().anchor !== target;
    const masked = await catalog("归档凭据");
    const protectedRow = masked.innerText.includes("可能含敏感信息") &&
      !/归档凭据|示例临时口令/.test(masked.title + masked.innerText);
    await click(masked);
    const safe = protectedRow && landed(1) && !el(".rp-tabstrip").innerText.includes("示例临时口令") &&
      !!side(".lc-document .lc-alert");
    await click(await catalog("电子行程单"));
    await click(side(".editor-header [aria-label='更多文档操作']"));
    await action("源码编辑");
    const editor = side("textarea");
    await click(await catalog("适用范围"));
    const editHit = editor === document.activeElement && editor.value.slice(editor.selectionStart,editor.selectionEnd) === first.text;
    editor.setSelectionRange(3,3);
    await click(el('[data-tab-kind="catalog"]').closest('[role="tab"]'));
    await click([...document.querySelectorAll(".rp-tab")].find(tab => tab.innerText.includes("费用报销制度")));
    const cursor = editor.selectionStart === 3 && editor.selectionEnd === 3;
    const input = editor.value + "本人未保存的输入";
    await change(editor, input);
    await click(await catalog("电子行程单"));
    const preserved = active().dirty && editor === side("textarea") && editor.value === input;
    return {snippet, opened, expanded, repeated, reused, cleared, moved, expired, refreshed, safe, editHit, cursor, preserved};
  };
`;

test(
  "Side search carries exact paragraphs across new and reused tabs, revisions, main view and edits",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop(t, renderer, {
      "pdfjs-dist/build/pdf.worker.min.mjs?url": 'data:text/javascript,export default "about:blank";',
    });
    assert.deepEqual(result, {
      snippet: true,
      opened: true,
      expanded: true,
      repeated: true,
      reused: true,
      cleared: true,
      moved: true,
      expired: true,
      refreshed: true,
      safe: true,
      editHit: true,
      cursor: true,
      preserved: true,
    });
  }
);
