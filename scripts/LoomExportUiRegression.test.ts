import { build } from "esbuild";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import test from "node:test";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { writingPlan, writingSamples } from "./fixtures/WritingSamples.js";

const documents = [
  { id: "a", title: "春季产品计划", revision: 1, domain: "work", status: "current", body: "## 首轮安排" },
  {
    id: "b",
    title: "渠道部人员安排",
    revision: 1,
    domain: "work",
    status: "current",
    body: "薪酬明细",
    risk: "敏感",
  },
  {
    id: "c",
    title: "预算复核与签发计划",
    revision: 1,
    domain: "work",
    status: "history",
    body: "历史事项当前正文",
  },
  { id: "x", title: "撤权事项", revision: 1, domain: "work", status: "restricted", body: "不可读" },
];

const manuscripts = [writingSamples[0], writingSamples[3]].map((sample, i) => ({
  id: "matter" + i,
  revision: 3,
  title: "仅在事项显示",
  status: "current",
  domain: "work",
  body: "不应导出事项正文",
  evidence: [
    { id: "ref", source: "workspace:one", origin: "original", version: "current", start: 0, end: 10 },
  ],
  proposals: [
    {
      id: "proposal" + i,
      title: sample.title,
      kind: i ? "plan" : "document",
      state: "preview",
      target: "",
      request: "request",
      refs: ["ref"],
      edited: !i,
      risk: i ? "" : "请先核对外发范围",
      body: i ? writingPlan : sample.title + "\r\n\r\n" + sample.facts + "  \r\n",
    },
  ],
}));

const renderer = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { CoreExport } from "./packages/ui/src/components/CoreExport";
  import { FloatingToastViewport } from "./packages/ui/src/components/FloatingToast";
  import "./packages/ui/src/styles/Theme.css";
  import "./packages/ui/src/components/LoomCore.css";
  import "./packages/ui/src/components/CoreExport.css";
  const docs = DOCS;
  const root = createRoot(document.getElementById("app"));
  window.draw = (count, disabled, revision = 1) => {
    const selected = docs.slice(0,count).map((d,i) => i ? d : { ...d, revision });
    root.render(<div className="lc"><div className="lc-bar lc-top">
      <b>事项</b><CoreExport documents={selected} disabled={disabled}/></div>
      <FloatingToastViewport scope="app"/></div>);
  };
  const manuscripts = MANUSCRIPTS;
  window.preview = (index, disabled = false, patch = {}, stale = false) => {
    const item = manuscripts[index];
    const p = { ...item.proposals[0], ...patch };
    const doc = { ...item, proposals: [p] };
    root.render(<div className="lc"><section className="lc-proposal">
      <div className="lc-row"><b className="lc-kicker">{p.kind === "plan" ? "方案" : "待审文稿"}</b>
        <small>{p.edited ? "本人已修改" : "AI 建议"} · 仅供审阅</small></div>
      <h3>{p.title}</h3>
      {p.risk && <div className="lc-alert">可能含敏感信息，{p.risk}</div>}
      <div className="lc-draft">{p.body}</div>
      <div className="lc-row"><button>编辑预览</button>
        <CoreExport documents={[doc]} proposal={stale === null ? undefined : stale ? { ...p, body: "旧稿" } : p} disabled={disabled}/>
      </div>
    </section><FloatingToastViewport scope="app"/></div>);
  };
  window.draw(1, true);
  window.button = () => document.querySelector(".lc-export-button");
  window.boxes = () => [...document.querySelectorAll(".lc-export-list input")];
  window.all = () => document.querySelector(".lc-export-count input");
  window.go = () => document.querySelector(".lc-export .lc-primary");
  window.text = () => document.querySelector(".lc-export")?.innerText ?? "";
  window.fits = () => [...document.querySelectorAll(".lc-export, .lc-export > *, .lc-proposal, .lc-proposal > *")].every(e =>
    e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth + 1 &&
    e.getBoundingClientRect().bottom <= innerHeight + 1);
`
  .replace("DOCS", JSON.stringify(documents))
  .replace("MANUSCRIPTS", JSON.stringify(manuscripts));

// Real Electron/React/IPC and filesystem. Stub only the two native dialogs in this isolated host.
const host = `
  const { app, BrowserWindow, dialog, ipcMain } = require("electron");
  const { join } = require("node:path");
  const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
  const assert = require("node:assert/strict");
  const { exportDocuments } = require("./CoreExport.cjs");
  const dir = join(__dirname, "copies");
  const docs = DOCS;
  const manuscripts = MANUSCRIPTS;
  app.setPath("userData", join(__dirname,"profile"));
  app.dock?.hide();
  (async () => {
    await app.whenReady();
    const win = new BrowserWindow({ width: 710, height: 620, frame: false, show: false,
      webPreferences: { preload: join(__dirname, "Preload.cjs"), backgroundThrottling: false,
        sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const rt = { mainWindow: win, isQuitting: false };
    let picks = 0, warnings = 0;
    const requests = [];
    dialog.showOpenDialog = async (owner, settings) => {
      assert.equal(owner, win);
      assert.ok(settings.properties.includes("openDirectory"));
      return { canceled: ++picks === 1, filePaths: [dir] };
    };
    dialog.showMessageBox = async (owner, settings) => {
      assert.equal(owner, win);
      assert.equal(settings.defaultId, settings.cancelId);
      warnings++;
      if (warnings === 3) return { response: 0 };
      return { response: 1 };
    };
    ipcMain.handle("export", (event, input) => {
      assert.equal(event.senderFrame, win.webContents.mainFrame);
      requests.push(input);
      return exportDocuments(rt, input, async () => ({
        options: { enabled: true, revision: 12, selection: { rules: "" } },
        documents: [...docs.map((d,i) => i ? d : {...d, revision: picks === 3 ? 3 : picks === 4 ? 2 : 1}), ...manuscripts],
        coverage: [{source:"workspace:one",status:"complete",blocks:1,processed:1,gaps:[]}],
      }), async digest => assert.match(digest, /^[a-f0-9]{64}$/));
    });
    const run = code => win.webContents.executeJavaScript(code, true);
    const until = async code => {
      for (let n = 0; n < 200; n++) {
        if (await run(code)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(code + " timed out. " + await run("document.body.innerText"));
    };
    const capture = async name => {
      assert.equal(await run("fits() && !document.querySelector('.vl-floating-toast')"), true);
      await run("Promise.allSettled(document.getAnimations().map(a => a.finished)).then(() => true)");
      await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      const picture = await win.webContents.capturePage();
      assert.ok(!picture.isEmpty());
      writeFileSync(join(__dirname, name + ".png"), picture.toPNG());
    };
    await win.loadFile(join(__dirname, "Index.html"));
    await until("button()?.disabled");
    await run("button().click(); draw(1, false)");
    await until("!button().disabled");
    assert.equal(requests.length, 0);
    await run("button().click()");
    await until("!button().disabled");
    assert.equal(picks, 1);
    assert.deepEqual(readdirSync(dir), []);
    await run("button().click()");
    await until("document.body.innerText.includes('已导出 Markdown 副本')");
    assert.equal(readdirSync(dir).length, 1);
    await run("draw(4, false)");
    await run("button().click()");
    await until("boxes().length === 3");
    assert.equal(await run("go().disabled && !text().includes('撤权事项')"), true);
    await run("boxes()[0].click(); boxes()[1].click()");
    await until("all().indeterminate && text().includes('1 篇可能包含敏感')");
    await run("draw(4, false, 2)");
    await until("!boxes()[0].checked && boxes()[1].checked && text().includes('权限已变化')");
    await run("draw(4, false, 1)");
    await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
    assert.equal(await run("boxes()[0].checked"), false, "a restored older revision requires a fresh checkmark");
    await run("draw(4, false, 2)");
    await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
    await run("boxes()[0].click()");
    await until("text().includes('已选 2 / 3')");
    await capture("Selection");
    await run("go().click()");
    await until("text().includes('已导出 1 篇') && text().includes('未完成')");
    assert.equal(warnings, 1);
    assert.equal(readdirSync(dir).length, 2);
    await capture("Results");
    await run("go().click()");
    await until("!text()");
    win.setContentSize(350, 540);
    await run("document.documentElement.dataset.theme='dark'; button().click()");
    await until("boxes().length === 3");
    await run("all().click()");
    await until("boxes().every(b => b.checked) && text().includes('已选 3 / 3')");
    await capture("All");
    await run("go().click()");
    await until("text().includes('已导出 3 篇')");
    assert.equal(warnings, 2);
    assert.equal(readdirSync(dir).length, 5);
    assert.deepEqual(requests[3].documents, [{id:"a",revision:2},{id:"b",revision:1},{id:"c",revision:1}]);
    assert.equal(requests.length, 4);
    await run("go().click()");
    await until("!text()");
    await run("preview(0, true)");
    await until("button()?.disabled && button().innerText.includes('导出文稿')");
    await run("button().click()");
    assert.equal(requests.length, 4);
    for (const args of ["{state:'changed'}", "{kind:'draft'}", "{kind:'patch'}", "{target:'target'}", "{},true", "{},null"]) {
      await run("preview(0,false," + args + ")");
      await until("!button()");
      await run("preview(0)");
      await until("button() && !button().disabled");
    }
    await capture("Manuscript");
    await run("button().click(); button().click()");
    await until("!button().disabled");
    assert.equal(warnings, 3);
    assert.equal(requests.length, 5);
    assert.equal(readdirSync(dir).length, 5);
    await run("button().click()");
    await until("document.body.innerText.includes('已另存 Markdown 副本')");
    assert.equal(warnings, 4);
    assert.deepEqual(requests[5], {documents:[{id:"matter0",revision:3,proposal:"proposal0"}]});
    const copied = i => readFileSync(join(dir, "脉络导出·" + manuscripts[i].proposals[0].title + ".md"), "utf8");
    assert.equal(copied(0), manuscripts[0].proposals[0].body);
    await run("document.documentElement.dataset.theme='light'; preview(1)");
    await until("button()?.innerText.includes('导出方案') && !document.querySelector('.vl-floating-toast')");
    await capture("Plan");
    await run("button().click()");
    await until("document.body.innerText.includes('已另存 Markdown 副本')");
    assert.equal(warnings, 4);
    assert.equal(requests.length, 7);
    assert.deepEqual(requests[6], {documents:[{id:"matter1",revision:3,proposal:"proposal1"}]});
    assert.equal(copied(1), "# " + manuscripts[1].proposals[0].title + "\\n\\n" + manuscripts[1].proposals[0].body);
    assert.equal(readdirSync(dir).length, 7);
    console.log("VERIFIED_MANUSCRIPTS");
    console.log("VERIFIED_EXPORT");
    app.quit();
  })().catch(e => { console.error(e); app.exit(1); });
`
  .replace("DOCS", JSON.stringify(documents))
  .replace("MANUSCRIPTS", JSON.stringify(manuscripts));

test("D Electron export UI exercises cancel, single, changed selection, partial receipt and all across themes", {
  timeout: 45000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      ? "requires display"
      : false,
}, async (t) => {
  const root = isolatedRoot(t);
  const repo = fileURLToPath(new URL("..", import.meta.url));
  await Promise.all([
    mkdir(join(root, "copies")),
    mkdir(join(root, "profile")),
    build({
      stdin: { contents: renderer, loader: "tsx", resolveDir: repo },
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: join(root, "Render.js"),
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    build({
      entryPoints: [join(repo, "apps/desktop/src/CoreExport.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: join(root, "CoreExport.cjs"),
      external: ["electron"],
    }),
    writeFile(
      join(root, "Index.html"),
      '<meta charset="utf-8"><link rel="stylesheet" href="Render.css">' +
        '<body style="margin:0;font-family:system-ui;background:var(--vl-bg)"><div id="app"></div><script src="Render.js"></script>'
    ),
    writeFile(join(root, "Host.cjs"), host),
    writeFile(
      join(root, "Preload.cjs"),
      `const {contextBridge,ipcRenderer}=require("electron");
      contextBridge.exposeInMainWorld("veloom",{loom2:{core:{exportDocuments:value=>ipcRenderer.invoke("export",value)}}});`
    ),
  ]);
  const electron = createRequire(import.meta.url)("electron") as string;
  const args = [
    "--use-mock-keychain",
    "--user-data-dir=" + join(root, "profile"),
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    join(root, "Host.cjs"),
  ];
  const env =
    process.platform === "darwin"
      ? {
          HOME: root,
          CFFIXED_USER_HOME: root,
          TMPDIR: root,
          LANG: "zh_CN.UTF-8",
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        }
      : process.env;
  const result = await promisify(execFile)(electron, args, { cwd: root, timeout: 35000, env });
  assert.match(result.stdout, /VERIFIED_EXPORT/, result.stderr || result.stdout);
  assert.match(result.stdout, /VERIFIED_MANUSCRIPTS/);
  const evidence = process.env.VELOOM_EXPORT_SCREENSHOTS;
  if (evidence) {
    for (const name of ["Selection", "Results", "All", "Manuscript", "Plan"]) {
      await copyFile(
        join(root, name + ".png"),
        join(evidence, "Export" + name + ".png"),
        constants.COPYFILE_EXCL
      );
    }
  }
});
