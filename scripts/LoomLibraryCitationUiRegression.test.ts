import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";
import { accessSample, rosterQuestion } from "./fixtures/LibraryAccessSample.js";

test(
  "Actual chat composer previews a local paragraph, requires a click, removes or ignores it, and keeps @ explicit",
  desktopOptions,
  async (t) => {
    const { state } = accessSample();
    const result = await exerciseDesktop<Record<string, unknown>>(
      t,
      `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { renderAppComposer } from "./packages/ui/src/app/AppComposerAndChat";
    import { useMatterDrafts } from "./packages/ui/src/app/UseMatterDrafts";
    import "./packages/ui/src/styles/Theme.css";
    import "./packages/ui/src/components/LibrarySuggestion.css";
    const state = ${JSON.stringify(state)};
    const question = ${JSON.stringify(rosterQuestion)};
    const root = createRoot(document.getElementById("app"));
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const find = selector => document.querySelector(selector);
    const text = () => document.body.innerText;
    const hint = () => find(".vl-library-hint");
    const type = value => {
      const input = find("textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,value);
      input.dispatchEvent(new Event("input",{bubbles:true}));
    };
    const click = el => {
      if (!el) throw Error("missing control: " + text());
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height || !el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))) {
        throw Error("unreachable control:" + el.outerHTML.slice(0,100));
      }
      el.click();
    };
    let selected = [], sends = 0;
    window.veloom = { files:{listProjectFiles:async()=>[]} };
    function App() {
      const [input,setInput] = React.useState("");
      const [enabled,toggle] = React.useState(false);
      const drafts = useMatterDrafts("p",null,state);
      selected = drafts.attachments;
      const app = { ...drafts,input,setInput, prefs:{preferences:{enterKeyMode:"enter"}},
        loom:{loom2Snapshot:state,loomEnabled:true}, ext:{skills:[]},stream:{commandsBySession:{}},
        actions:{handleToggleLoomReference:()=>toggle(!enabled),handleSend:()=>sends++},
        activeProject:state.options.projects[0],activeProjectId:"p",navTab:"chat",nav:{},activeSessionId:null,
        currentProviderId:"api:one",currentModelId:"chosen",currentProviderConfig:null,providers:[],sessions:[],
        isStreaming:false,loadingConfig:false,draftLoomRef:enabled,chatMemory:{activeQueuedItems:[]} };
      return <div style={{width:440,padding:"150px 0 0 12px"}}>{renderAppComposer(app,false)}</div>;
    }
    window.exercise = async () => {
      root.render(<App/>); await tick();
      type(question); await tick();
      const off = !hint() && !selected.length;
      click(find('[aria-label="Loomi"]')); await tick();
      const offered = !!hint() && !selected.length && text().includes("数字与记录可能有出入");
      click(find(".vl-library-hint summary")); await tick();
      const preview = text().includes("候补 3 人单列") && !text().includes("东楼") &&
        text().includes("发给 chosen") && !selected.length;
      click(find(".vl-library-excerpt button")); await tick();
      const added = selected.length===1 && selected[0].library.anchor===state.library[0].paragraphs[0].id &&
        text().includes("仅此段") && !hint();
      click(find('[aria-label^="移除Loomi 引用"]')); await tick();
      const removed = !selected.length && !hint() && find("textarea").value===question;
      type(""); await tick(); type(question); await tick();
      click(find('[aria-label="忽略本条 Loomi 提示"]')); await tick();
      type(question+" 请简短回复"); await tick();
      const ignored = !hint() && !selected.length;
      type("@人才"); await tick();
      const option = find('[role="option"]');
      if (!option) throw Error("manual @ missing");
      option.dispatchEvent(new MouseEvent("mousedown",{bubbles:true})); await tick();
      const explicit = selected.length===1 && selected[0].library.revision===9 && !selected[0].library.anchor;
      return {off,offered,preview,added,removed,ignored,explicit,sends};
    };
  `
    );
    assert.deepEqual(result, {
      off: true,
      offered: true,
      preview: true,
      added: true,
      removed: true,
      ignored: true,
      explicit: true,
      sends: 0,
    });
  }
);
