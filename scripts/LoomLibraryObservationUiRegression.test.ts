import assert from "node:assert/strict";
import test from "node:test";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";

const app = `
  import { mountObservations } from "./scripts/fixtures/LibraryObservationDesktop";
  import { paragraphTarget, buildLoomCatalog, findDocuments } from "./packages/ui/src/components/LoomCatalog";
  const qa = mountObservations();
  const { progress, goal, relief, other, policy, note, state, wait, publish, show, layout } = qa;
  const first = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const observations = () => all(".lc-observation");
  const current = () => first(".lc-memory section[aria-current]");
  const tap = async element => {
    if (!element || element.disabled) throw Error("Missing link");
    element.scrollIntoView({ block: "center" });
    await wait();
    const r = element.getBoundingClientRect();
    if (!r.width || !r.height || !element.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2)))
      throw Error("Obscured link " + element.textContent);
    element.click(); await wait(); await wait();
  };
  const button = label => all("button").find(b => b.textContent.trim() === label);
  const ref = (kind, i) => all(".lc-observation-refs[aria-label='" + kind + "'] button")[i];
`;

test("A retractable note follows exact paragraph links on each page, without becoming editable text or a task", desktopOptions, async t => {
  const report = await exerciseDesktop(t, app + `
    window.exercise = async () => {
      const original = progress.body;
      progress.observations.push(structuredClone(note));
      await show(progress.id);
      const initial = observations()[0];
      const one = observations().length === 1 && initial.parentElement.getAttribute("aria-label") === "第 2 段" &&
        initial.textContent.includes("风险已缓解") && initial.textContent.includes("推断") &&
        initial.textContent.includes(note.note) && initial.textContent.includes(note.limit) && !initial.querySelector(".lc-warn");
      const hits = [];
      for (const [kind, index, pin] of [["依据",2,note.refs[2]], ["依据",2,note.refs[2]],
        ["反证",0,note.counter[0]], ["依据",1,note.refs[1]], ["依据",0,note.refs[0]]]) {
        await tap(ref(kind, index));
        hits.push(qa.page().id === pin.id && qa.page().target === paragraphTarget(pin) &&
          observations().length === 1 && current().contains(observations()[0]) && current() === document.activeElement);
      }
      await tap(button("编辑"));
      const clean = first("textarea[aria-label='文档正文']").value === original && !observations().length;
      await tap(button("阅读"));
      const catalog = buildLoomCatalog(state);
      const unchanged = !state.actions.length && !state.matters.length && progress.body === original &&
        findDocuments(catalog,note.note).length === 0 && catalog.tasks.size === 0;
      await show(other.id);
      const decoy = observations().length === 0;
      await show(progress.id, null, true);
      await tap(ref("反证",0));
      const side = !qa.page().right && qa.page().id === relief.id && qa.page().target === paragraphTarget(note.counter[0]) &&
        current() === document.activeElement;
      return { one, hits, clean, unchanged, decoy, side };
    };
  `);
  assert.deepEqual(report, { one: true, hits: [true, true, true, true, true], clean: true,
    unchanged: true, decoy: true, side: true });
});

test("Losing even one counterexample or its grant retracts the whole note without losing the document", desktopOptions, async t => {
  const report = await exerciseDesktop(t, app + `
    window.exercise = async () => {
      await show(progress.id);
      const before = observations().length;
      const leaks = [];
      async function check(label) {
        await layout(800,false);
        if (observations().length || document.body.textContent.includes(note.note) || first("h1")?.textContent!==progress.title)
          leaks.push(label);
      }
      const property = async (obj,key,value,label) => {
        const old = obj[key]; obj[key] = value;
        await check(label); obj[key] = old;
      };
      await property(relief.paragraphs[0],"revision",2,"counter revision");
      await property(progress.paragraphs[1],"digest","e".repeat(64),"support digest");
      await property(relief,"status","history","historical head");
      await property(goal,"status","pending","pending head");
      await property(goal,"pendingStage","S3","processing");
      await property(goal,"observations",[],"withdrawal");
      await property(goal,"observations",[{...note,status:"risk"}],"inconsistent copy");
      await property(goal,"domain","personal","other domain");
      await property(relief,"evidence",[],"no evidence");
      await property(state,"library",state.library.filter(d=>d!==relief),"missing counter");
      await property(state.coverage[0],"gaps",["missing"],"partial read");
      await property(state.options.selection,"paused",["mail"],"pause");
      await property(progress,"observations",[note,{...note,note:"other"}],"ambiguous id");
      for (const change of [
        {counter:[]}, {refs:[]}, {status:"done"}, {limit:" "}, {note:null}, {id:""},
        {counter:[null]}, {counter:[{...note.counter[0],refs:["missing"]}]}, {counter:[note.refs[0]]},
        {counter:[{...note.counter[0],refs:[...note.counter[0].refs,...note.counter[0].refs]}]},
        {refs:[{...note.refs[0],refs:[]}]}, {refs:[{...note.refs[0],refs:null}]},
      ]) {
        publish({...note,...change});
        await check(JSON.stringify(change));
      }
      for (const malformed of [false, null, {}, [null], [{...note,refs:null}], [{...note,counter:null}]]) {
        progress.observations = malformed;
        await check("malformed");
      }
      publish();
      await show(progress.id);
      return { before, leaks, recovered:observations().length };
    };
  `);
  assert.deepEqual(report, { before: 1, leaks: [], recovered: 1 });
});

test("Light, dark and narrow reading keeps risk and counterevidence visible, with sensitive citations masked", desktopOptions, async t => {
  const report = await exerciseDesktop(t, app + `
    window.exercise = async () => {
      const risk = {...note, status:"risk", note:"持续延期可能影响年底投运。", counter:[]};
      publish(risk);
      await show(progress.id);
      const ongoing = observations().length === 1 && observations()[0].textContent.includes("可能的影响") &&
        !ref("反证",0) && !first(".lc-observation .lc-warn");
      publish({...risk,risk:"内部材料"});
      await layout(935,false);
      const explicit = first(".lc-observation .lc-warn")?.textContent.includes("外发范围");
      publish({...risk,note:"联系 office@example.test 核对。"});
      await layout(935,false);
      const detected = !!first(".lc-observation .lc-warn");
      publish();
      relief.risk = "人员调整仅限内部";
      goal.title = "年度计划" + "NEWAREA".repeat(12);
      const failed = [];
      for (const [width,dark] of [[935,false],[650,true],[435,false],[345,true],[310,false]]) {
        await layout(width,dark);
        await show(progress.id,paragraphTarget(note.refs[0]));
        const display = observations()[0];
        if (!display.querySelector(".lc-warn") || !display.textContent.includes("敏感文档") ||
          display.textContent.includes(relief.title)) failed.push("warning " + width);
        const long = ref("依据",1);
        const name = long.querySelector("span");
        if (name.scrollWidth <= name.clientWidth || name.clientWidth < 15 || !long.textContent.includes("第 1 段"))
          failed.push("long title " + width);
        for (const item of all(".lc-detail,.lc-memory,.lc-observation,.lc-observation-refs,.lc-observation button")) {
          if (item.scrollWidth > item.clientWidth+1 || item.getBoundingClientRect().right > width+1)
            failed.push([width,item.className]);
        }
        await tap(ref("反证",0));
        if (qa.page().id !== relief.id || !current().contains(observations()[0])) failed.push("anchor " + width);
      }
      goal.risk = "内部计划";
      await show(progress.id);
      const distinct = ref("依据",1).textContent.includes("敏感文档 1") &&
        ref("反证",0).textContent.includes("敏感文档 2") && !observations()[0].outerHTML.includes(goal.title);
      await tap(ref("依据",1));
      const exact = qa.page().id === goal.id && qa.page().target === paragraphTarget(note.refs[1]);
      return {ongoing, explicit, detected, failed, distinct, exact};
    };
  `);
  assert.deepEqual(report, { ongoing: true, explicit: true, detected: true, failed: [], distinct: true, exact: true });
});

test("A knowledge-only summary has no blue outcome. Real analysis, decisions and recheck notices remain reachable", desktopOptions, async t => {
  const report = await exerciseDesktop(t, app + `
    window.exercise = async () => {
      const lane = doc => all(".lc-doc-lane").find(row => row.querySelector(".lc-link-title").textContent.trim() === doc.title);
      const action = doc => lane(doc).querySelector(".lc-outcome button");
      await show();
      const plain = !action(policy) && lane(policy).querySelector(".lc-outcome").textContent.includes("仅供查阅") &&
        !action(progress) && !document.body.textContent.includes(note.note);
      await tap(action(goal));
      const analysis = qa.page().id === qa.analysis.id && document.body.textContent.includes(qa.analysis.conclusion);
      await show();
      await tap(action(relief));
      const decision = qa.page().id === qa.decision.id && document.body.textContent.includes(qa.decision.conclusion);
      const p = qa.policyContext;
      const atLink = text => all(".lc-adoptions button").some(b => b.textContent.includes(text));
      await show(policy.id);
      const sourceOnly = atLink("原件") && !atLink(p.title);
      await show(goal.id);
      const linkedAnalysis = atLink(qa.analysis.title);
      await show(relief.id);
      const linkedDecision = atLink(qa.decision.title);
      p.status = "pending";
      await show();
      const pending = !action(policy) && !!lane(policy).querySelector("button.lc-warn");
      await show(policy.id);
      const linkedPending = atLink(p.title);
      p.status = "current";
      p.body = "## 核算\\n合计 900 元";
      await show();
      const math = action(policy)?.textContent.includes("分析");
      p.body = "";
      p.links = [{left:p.evidence[0].id,right:p.evidence[1].id,relation:"conflict",why:"两份原件的适用对象不同。"}];
      await show();
      const conflict = !!action(policy);
      p.links[0].relation = "detail";
      await show();
      const detailOnly = !action(policy);
      return { plain, analysis, decision, pending, math, conflict, detailOnly, sourceOnly, linkedAnalysis, linkedDecision, linkedPending };
    };
  `);
  assert.deepEqual(report, { plain: true, analysis: true, decision: true, pending: true, math: true,
    conflict: true, detailOnly: true, sourceOnly: true, linkedAnalysis: true, linkedDecision: true, linkedPending: true });
});

test("Opening a star follows the exact cited passage and keeps counterevidence reachable", desktopOptions, async t => {
  const report = await exerciseDesktop(t, app + `
    window.exercise = async () => {
      await show();
      const risk = first(".lc-star[data-kind=observation]");
      await tap(risk);
      await tap(button("查看依据"));
      const support = qa.page().id === progress.id && qa.page().target === paragraphTarget(note.refs[0])
        && current()?.contains(observations()[0]);
      await tap(ref("反证",0));
      const counter = qa.page().id === relief.id && qa.page().target === paragraphTarget(note.counter[0])
        && current()?.contains(observations()[0]);
      state.library = [policy]; state.documents = [];
      const calls = [];
      window.veloom.loom2.core.inspect = async (doc, anchor) => {
        const e = policy.evidence.find(e => e.id === anchor);
        calls.push([doc, anchor]);
        const start = policy.body.indexOf(e.quote);
        return {content:policy.body, start, end:start + e.quote.length};
      };
      await show();
      const single = kind => first(".lc-star[data-kind=" + kind + "]");
      const second = () => all(".lc-star[data-kind=paragraph]").find(b=>b.title.startsWith("第 2 段"));
      await tap(second());
      const evidence = single("evidence");
      const mouse = (type,detail) => evidence.dispatchEvent(new MouseEvent(type,{detail,bubbles:true}));
      mouse("click",1); await wait();
      mouse("click",2); await wait();
      mouse("dblclick",2); await wait(); await wait();
      const exact = first(".lc-source mark")?.textContent === policy.evidence[1].quote;
      await tap(first("button[aria-label='关闭原件']"));
      await tap(button("查看第 1 段的原文"));
      const other = first(".lc-source mark")?.textContent === policy.evidence[0].quote;
      await tap(first("button[aria-label='关闭原件']"));
      await tap(second());
      await tap(all("button.lc-star-neighbor").find(b=>b.textContent.includes("原件依据")));
      await tap(button("查看原件"));
      const via = first(".lc-source mark")?.textContent === policy.evidence[1].quote;
      await tap(first("button[aria-label='关闭原件']"));
      const toggle = () => all(".lc-stars footer button").find(b=>b.textContent.startsWith("段落"));
      await tap(toggle());
      await tap(button("查看原件"));
      const filtered = first(".lc-source mark")?.textContent === policy.evidence[1].quote;
      await tap(first("button[aria-label='关闭原件']"));
      await tap(toggle());
      policy.paragraphs.splice(1); policy.evidence.splice(1); policy.body = policy.paragraphs[0].text;
      await show();
      const revoked = !first(".lc-star-inspector");
      await show(); await tap(single("evidence"));
      const simple = !button("查看第 1 段的原文") && !!button("查看原件");
      return {support,counter,exact,other,via,simple,filtered,revoked, anchors:calls.map(([id,k])=>id===policy.id?k:null)};
    };
  `);
  assert.deepEqual(report, { support:true, counter:true, exact:true, other:true, via:true, simple:true, filtered:true, revoked:true,
    anchors:["fact1","fact0","fact1","fact1"] });
});

test("Star headlines, open citations and the document lanes share the current sensitivity boundary", desktopOptions, async t=>{
  const report = await exerciseDesktop(t,app + `
    window.exercise = async () => {
      const when = state.coverage[0].until;
      state.progress = {status:"completed",startedAt:when,finishedAt:when,scopeRevision:state.options.revision,
        issues:[],calls:[],completed:1,total:1,stage:"S4",runId:"reading"};
      const message = "更新前的评估说明";
      qa.analysis.insights = [{kind:"risk",note:message,refs:[goal.evidence[0].id]}];
      window.veloom.loom2.core.inspect=async () => ({content:goal.body,start:0,end:goal.body.length});
      await show();
      const headline = () => first(".lc-observations .lc-citations button");
      const clear = () => !headline() && !first(".lc-source") && !document.body.textContent.includes(message);
      await tap(headline());
      const opened = first(".lc-source mark")?.textContent === goal.body;
      goal.risk="仅内部";
      await layout(930,false);
      const sealed = clear();
      goal.risk="";
      await layout(930,true);
      const restored = !!headline() && !first(".lc-source");
      qa.analysis.title = "接洽 person@example.test";
      state.matters = [{id:"track:"+"5".repeat(32),title:"对接 member@example.test",revision:1,topic:"投运",
        summary:"核对时间。",contextIds:[],documentRefs:qa.decision.documentRefs,participants:[],timeline:[],
        group:"运营组",domain:"work",status:"active",updatedAt:when}];
      await layout(930,true);
      const titles = !document.body.innerHTML.includes("@example.test") && clear() &&
        !!first(".lc-map-matter") && first(".lc-map-matter").textContent.includes("查看事项");
      await show(goal.id);
      const reader = !document.body.innerHTML.includes("@example.test") && !!first(".lc-adoptions button");
      await show(relief.id);
      const relation = !document.body.innerHTML.includes("@example.test") && !!first(".lc-adoptions button");
      state.matters[0].group = "inside@example.test";
      await show();
      await tap(all(".lc-catalog .vl-capsule-seg-btn").find(b => b.textContent.includes("事项")));
      const listing = !!first(".lc-matters") && !document.body.innerHTML.includes("@example.test");
      return {opened,sealed,restored,titles,reader,relation,listing};
    };
  `);
  assert.deepEqual(report,{opened:true,sealed:true,restored:true,titles:true,reader:true,relation:true,listing:true});
});

test("An empty library awaiting its first write never tells the user their filters hid the stars",desktopOptions,async t=>{
  const result=await exerciseDesktop(t,app + `
    window.exercise = async () => {
      state.documents = [{...qa.policyContext,status:"pending",documentRefs:undefined,evidence:[],proposals:[]}];
      state.library = [];
      await show();
      const status = () => first(".lc-sky [role=status]")?.textContent || "";
      const empty = !first(".lc-star") && status().includes("更新脉络") && !status().includes("未选择");
      state.library = [policy];
      await show();
      const visible = !!first(".lc-star") && !status();
      for (const toggle of all(".lc-stars footer button[aria-pressed=true]")) await tap(toggle);
      const hidden = status().includes("未选择");
      await tap(button("显示全部"));
      return {empty,visible,hidden,restored:!!first(".lc-star") && !status()};
    };
  `);
  assert.deepEqual(result,{empty:true,visible:true,hidden:true,restored:true});
});
