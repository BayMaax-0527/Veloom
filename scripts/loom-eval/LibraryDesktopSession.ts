/** Bundled into a fresh temporary directory by LibraryDesktop.ts. Never a normal app entry. */
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, dialog, type BrowserWindow } from "electron";
import type { Call } from "./PackageBrowser.js";
import type { CoreState } from "../../packages/shared/src/LoomCoreTypes.js";
import { owner } from "../fixtures/CoreSamples.js";
import { model, samples, newTitle, newParagraph, query, type LocalReplay } from "./LibraryDesktopFixture.js";

declare const __LIBRARY_TREE__: string;
const root = dirname(fileURLToPath(import.meta.url));
const profile = join(root,"Profile");
const exportsDir = join(root,"Exports");
const projectPath = join(profile,"veloom-data/personal-workspace");
const { step,output,replay }:{step:"seed" | "exercise" | "reopen"; output:string; replay?:LocalReplay} =
  JSON.parse(process.env.VELOOM_LIBRARY_TEST ?? "{}");
delete process.env.VELOOM_LIBRARY_TEST;
let blockedRequests = 0, replayRequests = 0;
const errors: string[] = [];
const captures: string[] = [];
const checks: string[] = [];
let pick = "", picked = 0;
function isolate() {
  const info = lstatSync(root);
  assert.ok(process.platform === "darwin" && info.isDirectory() && info.uid === process.getuid?.() &&
    !(info.mode & 0o077) && dirname(root) === realpathSync("/tmp") && /^VeloomLibrary\.[a-zA-Z0-9]+$/.test(basename(root)));
  assert.ok(process.env.VELOOM_SMOKE_TEST === "1" && process.env.VELOOM_INTERACTIVE_SMOKE === "1" &&
    process.env.HOME === join(root,"Home") && process.env.CFFIXED_USER_HOME === process.env.HOME &&
    process.env.TMPDIR === root && !process.env.VELOOM_DEV_URL);
  assert.ok(["seed","exercise","reopen"].includes(step) && (step === "seed") === !!replay);
  assert.equal(realpathSync(output),output);
  assert.ok(/^LibraryDesktop\.[a-zA-Z0-9]+$/.test(basename(output)));
  assert.deepEqual(process.argv.filter(a => a.startsWith("--user-data-dir")),["--user-data-dir="+profile]);
  assert.ok(app.commandLine.hasSwitch("use-mock-keychain") && app.commandLine.hasSwitch("disable-background-networking"));
  if (replay) assert.match(replay.baseUrl,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  app.setName("VeloomLibraryAcceptance");
  app.setActivationPolicy("prohibited");
  const paths = {home:"Home", appData:"AppData", userData:"Profile", sessionData:"Session",
    logs:"Logs", crashDumps:"Crash", temp:""};
  for (const name of Object.keys(paths) as Array<keyof typeof paths>) {
    const folder = paths[name];
    const path = join(root,folder);
    assert.equal(realpathSync(path),path);
    app.setPath(name,path);
    assert.equal(app.getPath(name),path);
  }
  // The Chromium session may load the built application and the exact test
  // endpoint during generation. No remote origin or unrelated localhost port.
  app.on("session-created", session => {
    session.webRequest.onBeforeRequest((details, respond) => {
      const url = new URL(details.url);
      const network = ["http:","https:","ws:","wss:","ftp:"].includes(url.protocol);
      const allow = replay && details.method === "POST" && details.url === replay.baseUrl+"/chat/completions";
      if (network && !allow) blockedRequests++;
      if (allow) replayRequests++;
      respond({ cancel:network && !allow });
    });
  });
}

type Browser = ReturnType<typeof browser>;
function browser(win:BrowserWindow) {
  const web = win.webContents;
  const read = <T = unknown>(script:string):Promise<T> => web.executeJavaScript(script);
  const call = (async (name:string,...args:unknown[]) => {
    const method = name.includes(".") ? name : "loom2.core."+name;
    return read("window.veloom."+method+"(..."+JSON.stringify(args)+")");
  }) as Call;
  const send = (name:string,options:object) => web.debugger.sendCommand(name,options);
  async function ready() {
    assert.equal(fileURLToPath(web.getURL()),join(__LIBRARY_TREE__,"dist/ui/index.html"));
    assert.equal(app.getPath("userData"),profile);
    assert.equal(app.getPath("sessionData"),join(root,"Session"));
    assert.equal(await read("typeof require === 'undefined' && typeof process === 'undefined'"),true);
    assert.equal(win.getOpacity(),0);
    assert.ok(!win.isFocused());
    web.debugger.attach();
    await send("Emulation.setFocusEmulationEnabled",{enabled:true});
    await until("公开 preload",() => read<boolean>("!!window.veloom?.loom2?.core?.overview"));
  }
  async function until<T>(label:string, check:()=>Promise<T> | T) {
    const end = Date.now()+6500;
    do {
      const value = await check();
      if (value) return value;
      await pause(60);
    } while (Date.now()<end);
    throw Error("没有等到 "+label);
  }
  async function resize(width:number,height:number,theme:"light" | "dark") {
    win.setContentSize(width,height,false);
    await until("窗口尺寸与主题", () => read<boolean>("innerWidth==="+width+" && innerHeight==="+height+
      " && document.documentElement.dataset.theme==="+JSON.stringify(theme)));
    await pause(150);
  }
  async function shot(name:string) {
    await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:1,y:1});
    await pause(160);
    const picture = await Promise.race([
      web.capturePage(),
      pause(3000).then(() => { throw Error("截屏超时 "+name); }),
    ]);
    assert.ok(!picture.isEmpty() && !win.isFocused() && !win.getOpacity());
    writeFileSync(join(output,name+".png"),picture.toPNG(),{flag:"wx"});
    captures.push(name);
  }
  function element(css:string, includes="", index=0) {
    return "[...document.querySelectorAll("+JSON.stringify(css)+")].filter(e=>e.getClientRects().length&&"+
      "e.innerText.replace(/\\s/g,'').includes("+JSON.stringify(includes.replace(/\s/g,""))+"))["+index+"]";
  }
  function see(css:string,includes="") {
    return until(css+" "+includes,() => read<boolean>("!!"+element(css,includes)));
  }
  async function hover(css:string,includes="") {
    await see(css,includes);
    const p=await read<{x:number;y:number}>(`(()=>{const e=${element(css,includes)};
      e.scrollIntoView({block:"nearest"}); const r=e.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await send("Input.dispatchMouseEvent",{type:"mouseMoved",...p});
    await pause(170);
  }
  async function click(css:string,includes="",index=0) {
    const find = element(css,includes,index);
    const hit = await until(css+" "+includes,() => read<{x:number;y:number} | null>(`(() => {
      const e = ${find};
      if (!e || e.disabled || e.closest("[inert]")) return null;
      const point = () => {
        const r = e.getBoundingClientRect();
        const x = r.left+r.width/2, y = r.top+r.height/2;
        return e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      };
      if (!point()) e.scrollIntoView({block:"center",behavior:"instant"});
      return point();
    })()`));
    await send("Input.dispatchMouseEvent",{type:"mouseMoved",...hit});
    for (const type of ["mousePressed","mouseReleased"]) {
      await send("Input.dispatchMouseEvent",{type,...hit,button:"left",clickCount:1});
    }
    await pause(75);
  }
  async function key(key:string,code:string,modifiers=0,commands?:string[]) {
    for (const type of ["keyDown","keyUp"]) await send("Input.dispatchKeyEvent",{ type,key,code,modifiers,
      ...(key==="Enter"?{windowsVirtualKeyCode:13,...(type==="keyDown"?{text:"\r",unmodifiedText:"\r"}:{})}:{}),
      ...(type === "keyDown" && commands ? {commands} : {}) });
  }
  async function type(css:string,text:string) {
    await click(css);
    const item = element(css);
    assert.equal(await read("document.activeElement==="+item),true,"输入框未聚焦 "+css);
    await key("a","KeyA",4,["selectAll"]);
    await send("Input.insertText",{text});
    assert.equal(await read(item+".value"),text);
  }
  async function pointer(css:string,gesture:"drag"|"double") {
    await see(css);
    const at=()=>read<{x:number;y:number}>(`(()=>{const r=${element(css)}.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const p=await at();
    const action=(type:string,button:string,opts:object={})=>send("Input.dispatchMouseEvent",{type,...p,button,...opts});
    await action("mouseMoved","none");
    await action("mousePressed","left",{clickCount:1});
    if (gesture==="double") {
      await action("mouseReleased","left",{clickCount:1});
      await pause(100);
      assert.deepEqual(await at(),p,"单击后过早移动了双击目标");
      await action("mousePressed","left",{clickCount:2});
      await action("mouseReleased","left",{clickCount:2});
    } else {
      const to={x:p.x+31,y:p.y-17};
      await action("mouseMoved","left",{buttons:1,...to});
      await action("mouseReleased","left",{...to,clickCount:1});
      await pause(380);
      const moved=await at();
      assert.ok(Math.abs(moved.x-to.x)<2 && Math.abs(moved.y-to.y)<2,"拖动后星点应留在松手位置");
    }
  }
  return { call,read,ready,resize,shot,until,element,see,click,hover,key,type,pointer };
}

async function seed({call}:Browser, replay:LocalReplay) {
  const initial = await call("overview");
  assert.ok(!initial.options.enabled && !initial.options.mail.length && !initial.documents.length);
  const project = await call("projects.ensureDefault");
  assert.equal(project.path,projectPath);
  assert.equal(realpathSync(project.path),projectPath);
  for (const sample of samples) {
    assert.equal(basename(sample.locator),sample.locator);
    const path = join(projectPath,sample.locator);
    assert.ok((await call("files.createText",path,projectPath,sample.text)).ok);
    assert.equal(realpathSync(path),path);
    assert.equal(readFileSync(path,"utf8"),sample.text);
  }
  await call("providers.upsertApiProfile",{ name:"本地合成回放",protocol:"openai-compatible",enabled:true,
    apiKey:replay.token,id:"fixture",baseUrl:replay.baseUrl,defaultModel:model,models:[model] });
  await call("settings.setPreferences",{ onboardingCompleted:true,theme:"light",defaultProviderId:"api:fixture",
    loomBackgroundProviderId:"api:fixture",loomBackgroundModelId:model });
  await call("extensions.togglePlugin","veloom.context-loom",true);
  const { options } = await call("overview");
  assert.ok(options.enabled && !options.unavailable && !options.mail.length && options.model === model);
  assert.deepEqual(options.projects.map(p => p.id),[project.id]);
  await call("configure",{ ...owner,projectIds:[project.id],mailIds:[],
    automation:{cadence:"manual",events:false,independent:false,notifications:false} },options.revision);
  const progress = await call("run");
  assert.deepEqual(progress.issues,[]);
  assert.equal(progress.status,"completed");
  const state = await call("overview");
  assert.ok(state.coverage.every(c => c.category === "workspace" && c.status === "complete" && !c.gaps.length));
  verify(state);
  checks.push("合成工作区","生产内核读取与归纳","单待办及四份待审成果");
}

function verify(state:CoreState) {
  assert.ok(state.options.enabled && !state.options.scopeIssue && !state.options.mail.length);
  assert.equal(state.actions.length,1);
  const proposals = state.documents.flatMap(d => d.proposals);
  const plan = proposals.find(p => p.kind === "plan");
  assert.ok(plan?.taskId && state.actions[0].actionId === plan.id);
  assert.equal(proposals.length,4);
  assert.ok(proposals.every(p => p.state === "preview" && p.taskId === plan.taskId && !p.target &&
    !p.targetRef && p.documentRefs?.length && p.body.includes("年度预算")));
  assert.deepEqual(proposals.filter(p => p.kind === "document").map(p => p.artifact?.focus).sort(),
    ["市场部","财务部","销售部"].sort());
  const matter = state.matters?.find(m => m.topic === "年度预算");
  const policy = state.library?.find(d => d.body.includes("450元"));
  assert.ok(matter && policy && !policy.risk && policy.domain === "work");
  assert.ok(!policy.matterIds.length && policy.paragraphs[0].refs.length);
  return {plan,proposals,matter,policy};
}

const nav = ".vl-sidebar-nav-item";
const tab = ".lc-catalog .vl-capsule-seg-btn";
const tool = ".lc-detail .lc-toolbar button";
const paragraph = ".lc-memory section[aria-current]";
const selection = ".lc-proposal[data-selected]";
const listing = ".lc-library-list button";
const budgetLane = ".lc-doc-lane:has(.lc-map-matter)";
const value = (s:string) => JSON.stringify(s);

async function layout(b:Browser) {
  const overflow = await b.read<string[]>(`[...document.querySelectorAll(
    ".lc-detail,.lc-toolbar,.lc-catalog,.lc-library-list,.lc-doc-lane,.lc-memory,.lc-outputs,.lc-proposal,.lc-stars,.lc-star-inspector"
  )].filter(e=>e.clientWidth>0 && e.scrollWidth>e.clientWidth+2).map(e=>e.className)`);
  assert.deepEqual(overflow,[],"出现水平溢出");
}

async function focused(b:Browser,css:string) {
  await b.until("定位到可见对象 "+css,() => b.read<boolean>(`(() => {
    const e = ${b.element(css)};
    if (!e || document.activeElement!==e) return false;
    const top = e.closest("article")?.querySelector(".lc-toolbar")?.getBoundingClientRect().bottom || 0;
    const rect = e.getBoundingClientRect();
    return rect.top>=top-2 && rect.top<innerHeight && rect.left>=0 && rect.right<=innerWidth;
  })()`));
}

async function exported(b:Browser,selector:string,markdown:string,preview=false) {
  const before = readdirSync(exportsDir);
  const count = picked;
  pick = preview ? "另存待审内容为 Markdown 副本" : "导出 1 篇 Markdown 文档";
  await b.click(selector);
  await b.until("导出文件完整落盘",() => {
    const files = readdirSync(exportsDir).filter(name => !before.includes(name));
    if (files.length !== 1 || picked !== count+1) return false;
    const path = join(exportsDir,files[0]);
    assert.ok(/^脉络导出·.+\.md$/.test(files[0]) && realpathSync(path) === path);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077));
    return readFileSync(path,"utf8") === markdown;
  });
  await b.see(".vl-floating-toast.is-success",preview ? "已另存 Markdown 副本，仍待审阅" : "已导出 Markdown 副本");
  await b.shot(preview ? "06DraftExport" : "10LibraryExport");
  await b.click(".vl-floating-toast.is-success button[aria-label=关闭提示]");
}

async function stars(b:Browser) {
  const count=(selector:string)=>b.read<number>("document.querySelectorAll("+value(selector)+").length");
  const panel=".lc-star-inspector";
  const policy=".lc-star[data-kind=document][aria-label*='差旅报销']";
  const task=".lc-star[data-kind=task]";
  const sky=".lc-stars-stage";
  await b.see(policy);
  assert.equal(await count(task),1);
  assert.equal(await count(".lc-star[data-kind=draft]"),3);
  assert.equal(await count(".lc-star[data-kind=plan]"),1);
  assert.ok(await b.read<boolean>(`(() => {
    const c=document.querySelector(".lc-sky canvas");
    if(!c || c.width<100 || c.height<100) return false;
    return c.getContext("2d").getImageData(0,0,c.width,c.height).data.some((n,i)=>i%4===3 && n>70);
  })()`),"星图没有绘出节点");
  const lines = "button[aria-label=显示全部连线]";
  const drawing = () => b.read<{ stars: number[][]; ink: number; traces: number[] }>(`(() => {
    const canvas = document.querySelector(".lc-sky canvas");
    const {data} = canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height);
    let ink = 0;
    for(let i=3;i<data.length;i+=4) ink += data[i];
    const stars = [...document.querySelectorAll(".lc-star")].map(e=>[e.offsetLeft,e.offsetTop]);
    // Chromium may change rasterizers after readback. Compare the paths
    // crossing each sample column, independent of edge antialiasing.
    const traces = [];
    for(let x=20; x<canvas.width; x+=47) {
      let last=-5;
      for(let y=0; y<canvas.height; y++) {
        if(data[4*(y*canvas.width+x)+3]<100) continue;
        if(y-last>3) traces.push(x*canvas.height+y);
        last=y;
      }
    }
    return {stars,ink,traces};
  })()`);
  await b.see(lines+"[aria-pressed=false]");
  const main = await drawing();
  const extra = (a:number[], b:number[]) => a.filter(y=>!b.some(v=>Math.abs(v-y)<=2));
  await b.click(lines);
  await b.see(lines+"[aria-pressed=true]");
  const all = await drawing();
  assert.deepEqual(all.stars,main.stars,"切换连线不应移动节点");
  assert.ok(all.ink > main.ink,"完整关系应绘出额外连线");
  const added = extra(all.traces,main.traces);
  assert.ok(added.length > 5,"应有多处新增的连线轨迹");
  await b.shot("01AllLinks");
  await b.click(lines);
  await b.see(lines+"[aria-pressed=false]");
  const restored = await drawing();
  assert.deepEqual(restored.stars,main.stars);
  assert.ok(restored.ink < all.ink);
  assert.deepEqual(extra(added,restored.traces),added,"收起次要关系后不应残留额外连线");
  assert.deepEqual(extra(main.traces,restored.traces),[],"收起次要关系后应保留全部原有轨迹");
  checks.push("全部连线开关实际增减画布连线，星点原位不动");
  await b.click(".lc-stars footer button","草稿");
  assert.equal(await count(".lc-star[data-kind=draft]"),0);
  await b.click(".lc-stars footer button","显示全部");
  assert.equal(await count(".lc-star[data-kind=draft]"),3);
  await b.click("button[aria-label=放大星图]");
  await b.see(".lc-star-scale","125%");
  await b.click("button[aria-label=复位星图]");
  await b.see(".lc-star-scale","100%");
  await b.pointer(policy,"drag");
  assert.equal(await count(panel),0);
  await b.click("button[aria-label=复位星图]");
  await b.click("button[aria-label=展开星图]");
  await b.see("button[aria-label=还原星图]");
  await b.shot("01StarExpanded");
  await b.click("button[aria-label=还原星图]");
  await b.pointer(policy,"double");
  await b.see(".lc-memory","450元");
  await b.click(tool,"返回");
  await b.see(policy);
  const point=()=>b.read("["+b.element(policy)+".offsetLeft,"+b.element(policy)+".offsetTop]");
  const unselected=await point();
  await b.click(policy);
  await b.see(panel,"450元");
  await b.key("Escape","Escape");
  assert.equal(await count(panel),0);
  assert.deepEqual(await point(),unselected,"关闭详情后文档星点应立即回到原位置");
  assert.ok(await b.read("document.activeElement==="+b.element(policy)),"关闭详情时键盘焦点应回到文档星点");
  await b.key("Enter","Enter");
  await b.see(panel,"450元");
  await b.key("Escape","Escape");
  assert.deepEqual(await point(),unselected,"键盘关闭详情后不能残留面板布局");
  await b.pointer(policy,"double");
  await b.see(".lc-memory","450元");
  await b.click(tool,"返回");
  await b.see(policy);
  checks.push("拖动与复位、星图展开还原、双击原位打开、Esc 关闭并以键盘再次打开","关闭节点后立即双击并返回原图");
  await b.click(policy);
  await b.see(panel,"450元");
  await b.shot("01StarSelected");
  await b.click(panel+" button","聚焦");
  await b.see(".lc-star-back");
  await b.see(".lc-star-focus","差旅报销");
  assert.equal(await count(".lc-star[data-kind=task]"),0);
  await b.shot("01Travel");
  await b.click(".lc-star[data-kind=evidence]");
  await b.click(panel+" button","查看原件");
  await b.see(".lc-source mark","450元");
  await b.shot("01StarOriginal");
  await b.click("button[aria-label=关闭原件]");
  await b.click(".lc-star[data-kind=paragraph]");
  await b.click(panel+" button","查看段落");
  await focused(b,paragraph);
  await b.see(paragraph,"450元");
  await b.click(tab,"全景");
  await b.click(task);
  await b.click(panel+" button","聚焦");
  await b.see(".lc-star-back");
  await b.see(".lc-star-focus","年度预算");
  assert.equal(await count(policy),0);
  const back="button[aria-label=返回上一页]", forward="button[aria-label=前进一页]";
  await b.click(back);
  await focused(b,paragraph);
  await b.click(back);
  await b.see(policy);
  assert.equal(await count(task),0,"切换聚焦后回退，应恢复原来的差旅文档星图");
  await b.click(forward);
  await focused(b,paragraph);
  await b.click(forward);
  await b.see(task);
  assert.equal(await count(policy),0,"前进应恢复预算聚焦");
  await b.click(back);
  await focused(b,paragraph);
  checks.push("跨两次聚焦前进和后退，恢复原图对象与原段落");
  await b.click(tool,"返回");
  await b.see(sky);
  if (await count(".lc-star-back")) await b.click(".lc-star-back");
  await b.click(task);
  await b.see(panel,"年度预算");
  await b.click(panel+" button","聚焦");
  await b.see(".lc-star-back");
  await b.see(".lc-star[data-kind=paragraph]");
  assert.equal(await count(".lc-star[data-kind=draft]"),3);
  assert.equal(await count(".lc-star[data-kind=plan]"),1);
  assert.equal(await count(policy),0);
  await b.see(".lc-star-focus","年度预算");
  await b.shot("01StarFocus");
  await b.click(".lc-star[data-kind=draft][aria-label*='市场部']");
  await b.click(panel+" button","查看草稿");
  await focused(b,selection);
  await b.see(selection,"市场部");
  await b.click(tool,"返回");
  await b.see(sky);
  if (await count(".lc-star-back")) await b.click(".lc-star-back");
  checks.push("星图实际绘制、缩放和类型过滤","聚焦文档到原件和准确段落","星图聚焦待办到一份方案及三份稿件，打开指定稿件");
}

async function graph(b:Browser,state:CoreState) {
  const { matter } = verify(state);
  await b.click(nav,"脉络");
  await b.see(budgetLane);
  await layout(b);
  await b.shot("01Overview");
  await stars(b);
  await b.read(b.element(budgetLane)+".scrollIntoView({block:'center',behavior:'instant'})");
  await layout(b);
  await b.shot("01Records");
  await b.click(budgetLane+" .lc-minor button","聚焦");
  await b.see(".lc-map-head","回到全景");
  assert.equal(await b.read("document.querySelectorAll('.lc-doc-lane').length"),1);
  await b.click(".lc-map-head button","回到全景");
  await b.see(".lc-doc-lane","差旅报销");
  await b.click(budgetLane+" .lc-minor button","第 1 段");
  await focused(b,paragraph);
  await b.click(paragraph+" .lc-adoptions summary");
  await b.see(paragraph+" .lc-adopter",matter.title);
  await b.shot("02Paragraph");
  await b.click(paragraph+" .lc-adopter",matter.title);
  await b.see(".lc-tracked h1",matter.title);
  await b.see(".lc-timeline","进展记录");
  await b.shot("03Matter");
  await b.click(".lc-tracked .lc-citation","第 1 段");
  await focused(b,paragraph);
  assert.equal(await b.read(b.element(paragraph)+".getAttribute('aria-label')"),"第 1 段");
  await b.click(tool,"返回");
  await b.see(".lc-tracked h1",matter.title);
  await b.click(tool,"返回");
  await focused(b,paragraph);
  await b.click(tool,"返回");
  await b.see(budgetLane);
  await b.click(tab,"事项");
  await b.see(".lc-index button",matter.title);
  await layout(b);
  await b.shot("03MatterList");
  checks.push("全景与聚焦","段落、事项和返回位置");
}

async function duties(b:Browser,state:CoreState) {
  const { plan,proposals } = verify(state);
  assert.deepEqual(await b.read(`[...document.querySelectorAll(${value(tab)})].map(e=>e.title)`),
    ["脉络星图与近期进展","事项","文档"]);
  await b.click(nav,"待办");
  await b.see(".vl-todo-row-title",plan.title);
  assert.equal(await b.read("document.querySelectorAll('.vl-todo-row-title').length"),1);
  await b.shot("04Todo");
  await b.click(".vl-todo-row-open",plan.title);
  for (const item of [plan,...proposals.filter(p => p.kind==="document")]) {
    if (item !== plan) await b.click(".lc-siblings button",item.title);
    await focused(b,selection);
    assert.equal(await b.read(b.element(selection)+".id"),"lc-"+item.id);
    assert.equal(await b.read(b.element(selection+" .lc-draft")+".textContent"),item.body);
    assert.equal(await b.read("document.querySelectorAll('.lc-siblings button').length"),3);
    assert.equal(await b.read("document.querySelectorAll('.lc-proposal').length"),1,"同组稿件切换时只展开当前预览");
    await layout(b);
    if (item === plan) {
      await b.click(selection+" .lc-plan-map summary");
      assert.equal(await b.read("document.querySelectorAll('.lc-plan-branch').length"),4);
      assert.equal(await b.read("document.querySelector('.lc-plan-map[open] + .lc-draft').getClientRects().length"),0);
      assert.equal(await b.read("document.querySelector('.lc-plan-map[open] + .lc-draft').textContent"),item.body);
      await b.shot("05Plan");
      await b.click(selection+" .lc-plan-map summary");
      await b.see(selection+" .lc-draft");
      await b.click(selection+" .lc-plan-map summary");
      const issue = "财务部编制口径。";
      await b.click(selection+" .lc-plan-branch.is-decision button",issue);
      const editor = b.element("textarea[aria-label=待审正文]");
      await b.until("导图定位至原文",() => b.read<boolean>(`(() => {
        const field = ${editor};
        return field && document.activeElement===field && field.value.slice(field.selectionStart,field.selectionEnd)===${value(issue)};
      })()`));
      await b.shot("05PlanSelection");
      await b.click(selection+" .lc-proposal-actions button","保存并预览");
      await b.see(selection+" .lc-draft");
      await b.click(selection+" .lc-plan-map summary");
      checks.push("方案导图定位到准确的待决定原文");
      continue;
    }
    const { focus,proof } = item.artifact!;
    const ref = item.documentRefs?.find(r => r.refs.includes(proof));
    const doc = state.library?.find(d => d.id === ref?.id);
    const position = doc?.paragraphs.findIndex(p => p.id === ref?.anchor);
    assert.ok(ref && doc && typeof position === "number" && position >= 0);
    const label = "第 "+(position+1)+" 段";
    const own = selection+" + .lc-cited .lc-citation";
    await b.see(own,doc.title+" · "+label);
    assert.equal(await b.read("document.querySelectorAll("+value(own)+").length"),item.documentRefs!.length);
    if (focus !== "市场部") continue;
    await b.shot("06Draft");
    await exported(b,selection+" .lc-export-button",item.body,true);
    await b.click(own,doc.title+" · "+label);
    await focused(b,paragraph);
    assert.equal(await b.read(b.element(paragraph)+".getAttribute('aria-label')"),label);
    await b.click(paragraph+" .lc-adoptions summary");
    await b.see(paragraph+" .lc-outputs",item.title);
    await b.click(paragraph+" .lc-adopter","市场部进度.md");
    await b.see(".lc-source mark","市场部尚未提交年度预算");
    assert.equal(await b.read(b.element(".lc-source mark")+".textContent"),doc.evidence.find(e=>e.id===proof)!.quote);
    await b.shot("07Original");
    await b.click("button[aria-label=关闭原件]");
    await b.click(paragraph+" .lc-outputs button",item.title);
    await focused(b,selection);
    assert.equal(await b.read(b.element(selection)+".id"),"lc-"+item.id);
  }
  checks.push("一条待办跳转方案与三份独立稿件","稿件回指段落、原件和同份稿件","待审文稿导出及原文校验");
}

async function edit(b:Browser,state:CoreState) {
  const { policy } = verify(state);
  await b.click(tab,"文档");
  await b.see(listing,policy.title);
  await layout(b);
  await b.shot("08Library");
  await b.click(listing,"年度预算");
  await b.see(".lc-memory","市场部和销售部");
  const bodyText=await b.read<string>("document.querySelector('.lc-memory').innerText");
  assert.doesNotMatch(bodyText,/第 \d+ 段|份稿件|项待办|条依据|个事项/);
  assert.equal(await b.read("document.querySelectorAll('.lc-proof,.lc-adoptions[open]').length"),0);
  await layout(b);
  await b.shot("08Reading");
  await b.click(tool,"来源");
  await b.see(".lc-reading-sources","市场部进度.md");
  await b.click(".lc-reading-sources .lc-list button","市场部进度.md");
  await b.see(".lc-source mark","市场部尚未提交");
  await b.click("button[aria-label=关闭原件]");
  await b.click("button[aria-label=关闭来源]");
  await b.click(tool,"返回");
  await b.see(listing,policy.title);
  checks.push("打开文档只显示正文，按需查来源并回到原段");

  await b.type("input[aria-label=搜索文档]","450元");
  assert.equal(await b.read("document.querySelectorAll("+value(listing)+").length"),1);
  await b.click(listing,policy.title);
  await focused(b,paragraph);
  await b.click(tool,"编辑");
  await b.type("input[aria-label=文档标题]",newTitle);
  const body = policy.body+"\n\n"+newParagraph;
  await b.type("textarea[aria-label=文档正文]",body);
  await b.click(tool,"保存");
  await b.see(".lc-toolbar","已保存");
  await b.shot("09Saved");
  const saved = verify(await b.call("overview")).policy;
  assert.equal(saved.id,policy.id);
  assert.ok(saved.revision > policy.revision && saved.author === "human");
  assert.equal(saved.title,newTitle);
  assert.equal(saved.body,body);
  await b.click(tool,"阅读");
  await b.see(".lc-memory",newParagraph);
  await b.click(tool,"历史差异");
  await b.see(".lc-diff ins",newParagraph);
  await b.shot("10History");
  await b.click(".lc-versions button","收起");
  await exported(b,".lc-toolbar .lc-export-button","# "+newTitle+"\n\n"+body);
  await b.click(tool,"返回");
  await b.click(listing,newTitle);
  await b.see(".lc-memory",newParagraph);
  await b.click("button[aria-label=切换深色主题]");
  await b.until("深色生效",() => b.read<boolean>("document.documentElement.dataset.theme==='dark'"));
  await b.shot("11DarkWide");
  checks.push("文档目录和正文筛选","手改、保存、历史差异和重新打开","文档完整导出并比对字节","深色主题");
}

async function exercise(b:Browser) {
  const state = await b.call("overview");
  await b.resize(1360,840,"light");
  await graph(b,state);
  await duties(b,state);
  await edit(b,state);
  assert.equal(picked,2);
}

async function reopen(b:Browser) {
  await b.resize(980,710,"dark");
  const { policy } = verify(await b.call("overview"));
  assert.equal(policy.title,newTitle);
  assert.ok(policy.body.endsWith(newParagraph) && policy.body.includes(query));
  const history = await b.call("history",policy.id);
  assert.ok(history[0].author === "model" && !history[0].body.includes(query));
  assert.equal(history.at(-1)?.body,policy.body);
  await b.click(nav,"脉络");
  await b.click(tab,"全景");
  await b.see(".lc-star[data-kind=document][aria-label*='境内差旅']");
  await b.shot("11DarkStar");
  await b.click(".lc-star[data-kind=document][aria-label*='境内差旅']");
  await b.see(".lc-star-inspector",newTitle);
  await layout(b);
  await b.shot("11DarkStarSelected");
  await b.click(".lc-star-inspector button","聚焦");
  await b.see(".lc-star-focus",newTitle);
  await layout(b);
  await b.shot("11DarkStarFocus");
  await b.click(".lc-star-back");
  await b.click(tab,"文档");
  await b.see(listing,newTitle);
  await layout(b);
  await b.shot("12DarkNarrow");
  await b.key("k","KeyK",4);
  await b.type("input[aria-label=搜索工作台]",query);
  await b.see(".cmdk-item",newTitle);
  await b.see(".cmdk-item-snippet",query);
  await b.shot("13GlobalSearch");
  await b.click(".cmdk-item",newTitle);
  await focused(b,paragraph);
  await b.see(paragraph,newParagraph);
  assert.equal(await b.read(b.element(paragraph)+".getAttribute('aria-label')"),"第 2 段");
  await layout(b);
  await b.shot("14SearchHit");
  checks.push("冷启动版本和历史","窄窗文档目录","全局搜索命中本人新段落");
  await b.click(nav,"新对话");
  const toggle = ".lv2-composer-loom-switch";
  await b.see(toggle);
  if (await b.read(b.element(toggle)+".getAttribute('aria-checked')") !== "true") await b.click(toggle);
  await b.see(".vl-welcome-row",newTitle);
  await b.shot("14Welcome");
  await b.hover(".vl-welcome-row",newTitle);
  await b.click(".vl-welcome-row-ask[aria-label*='境内差旅']");
  await b.see(".vl-att-file-name",newTitle);
  await b.see(".vl-att-file-meta","第 "+policy.revision+" 版");
  await b.click("button[aria-label^='移除脉络引用']");
  checks.push("欢迎卡片带入手改后的当前版本并移除");
  await b.type("textarea.composer-textarea","@境内差旅");
  await b.see(".composer-popover-item",newTitle);
  await b.shot("15Mention");
  await b.click(".composer-popover-item",newTitle);
  await b.see(".vl-att-file-name",newTitle);
  await b.see(".vl-att-file-meta","第 "+policy.revision+" 版");
  await b.shot("16Attached");
  await b.click("button[aria-label^='移除脉络引用']");
  assert.equal(await b.read("document.querySelectorAll('.vl-att-file-name').length"),0);
  checks.push("新对话 @ 选取当前版本并移除，未发送");
  await b.resize(1360,840,"dark");
  await b.click("button[aria-label=展开右侧栏]");
  await b.click(".rp-guide-tile","内容索引");
  await b.see(".rcat-cat-label","脉络事项");
  await b.see(".rcat-cat-label","脉络文档");
  await b.see(".rcat-item-btn","4 份稿件");
  await b.type("input[aria-label=筛选内容目录]",query);
  await b.see(".rcat-item-btn",newTitle);
  assert.equal(await b.read("document.querySelectorAll('.rcat-item-btn').length"),1);
  await b.shot("17SideCatalog");
  await b.click(".rcat-item-btn",newTitle);
  await b.see(".lc-detail.is-compact .lc-memory",newParagraph);
  await b.see(".lc-detail.is-compact "+paragraph,newParagraph);
  assert.equal(await b.read(b.element(".lc-detail.is-compact "+paragraph)+".getAttribute('aria-label')"),"第 2 段");
  await layout(b);
  await b.shot("18SideDocument");
  await b.click(".lc-top button","在脉络中查看");
  await b.see(".lv2-page .lc-memory",newParagraph);
  await b.see(".lv2-page "+paragraph,newParagraph);
  assert.equal(await b.read(b.element(".lv2-page "+paragraph)+".getAttribute('aria-label')"),"第 2 段");
  await b.see(".lv2-page .lc-toolbar","v"+policy.revision);
  checks.push("右栏按正文查找、打开当前版本、返回脉络主视图，均命中第 2 段");
  for (const sample of samples) assert.equal(readFileSync(join(projectPath,sample.locator),"utf8"),sample.text);
  assert.equal(readdirSync(exportsDir).length,2);
  checks.push("原件未修改，只有两份显式副本");
}

async function run(win:BrowserWindow) {
  const b = browser(win);
  try {
    await b.ready();
    if (step === "seed") await seed(b,replay!);
    else if (step === "exercise") await exercise(b);
    else await reopen(b);
    assert.equal(blockedRequests,0,"拦截到非预期联网");
    assert.equal(replayRequests>0,step==="seed");
    assert.deepEqual(errors,[],"发生渲染错误");
    assert.equal(pick,"");
    assert.ok(!win.isFocused() && !win.getOpacity());
    win.webContents.debugger.detach();
    console.log("LIBRARY_RESULT "+JSON.stringify({step,passed:true,checks,captures,picked,blockedRequests,replayRequests}));
    app.quit();
  } catch (error) {
    console.error(error);
    if (step !== "seed") {
      console.log(await b.read("document.body.innerText.slice(0,2500)").catch(() => ""));
      await b.shot(step+"Failure").catch(() => {});
    }
    app.exit(1);
  }
}

isolate();
app.once("browser-window-created",(_event,win) => {
  // macOS needs a backing surface for capturePage. This independent window
  // stays fully transparent, never activates and does not take system input.
  win.setOpacity(0);
  win.setFocusable(false);
  win.setIgnoreMouseEvents(true);
  win.setSkipTaskbar(true);
  win.excludedFromShownWindowsMenu = true;
  win.webContents.setBackgroundThrottling(false);
  win.webContents.on("console-message",event => { if (event.level === "error") errors.push(event.message.slice(0,300)); });
  win.webContents.once("did-finish-load",() => { void run(win); });
  dialog.showOpenDialog = (async (owner:BrowserWindow,options:Electron.OpenDialogOptions) => {
    assert.ok(owner === win && pick && options.title === pick && options.properties?.includes("openDirectory") &&
      options.properties.includes("dontAddToRecent") && realpathSync(exportsDir) === exportsDir);
    picked++;
    pick = "";
    return {canceled:false,filePaths:[exportsDir]};
  }) as typeof dialog.showOpenDialog;
});
await import(pathToFileURL(join(__LIBRARY_TREE__,"dist/desktop/main.js")).href);
