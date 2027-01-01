import { app } from "electron";
import assert from "node:assert/strict";
import { realpathSync, lstatSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
// Only launched by scripts/SurfaceDesktop.ts, with a temporary HOME and a pre-seeded profile.
const step = process.env.STEP;
const tree = fileURLToPath(new URL("../../", import.meta.url));
const root = realpathSync(process.env.TMPDIR);
const out = realpathSync(process.env.VELOOM_SURFACE_OUTPUT);
assert.ok(step === "exercise" || step === "reopen");
assert.equal(dirname(root), realpathSync("/tmp"));
assert.match(basename(root), /^VeloomSurface\.[a-zA-Z0-9]+$/);
assert.equal(lstatSync(root).mode & 0o077, 0);
assert.equal(lstatSync(root).uid, process.getuid());
assert.equal(process.env.HOME, join(root, "Home"));
assert.equal(process.env.CFFIXED_USER_HOME, process.env.HOME);
assert.equal(process.env.VELOOM_SMOKE_TEST, "1");
assert.equal(process.env.VELOOM_INTERACTIVE_SMOKE, "1");
assert.equal(app.commandLine.getSwitchValue("user-data-dir"), join(root, "Profile"));
assert.ok(
  app.commandLine.hasSwitch("use-mock-keychain") && app.commandLine.hasSwitch("disable-background-networking")
);
app.setName("VeloomSurfaceAcceptance");
app.setActivationPolicy("prohibited");
for (const [k, p] of Object.entries({
  home: "Home",
  appData: "AppData",
  userData: "Profile",
  sessionData: "Session",
  logs: "Logs",
  crashDumps: "Crash",
  temp: "",
}))
  app.setPath(k, join(root, p));
const wait = (n) => new Promise((r) => setTimeout(r, n));
app.once("browser-window-created", (_, win) => {
  win.setOpacity(0);
  win.setFocusable(false);
  win.setIgnoreMouseEvents(true);
  win.setSkipTaskbar(true);
  win.webContents.setBackgroundThrottling(false);
  const wc = win.webContents;
  const errors = [];
  let formFailure;
  wc.on("did-fail-load", (_event, _code, reason, url) => {
    if (url.startsWith("https://surface.invalid/form")) formFailure = reason;
  });
  wc.on("console-message", (e) => {
    if (e.level === "error" && !e.message.includes("https://surface.invalid/"))
      errors.push(e.message.slice(0, 320));
  });
  const read = (code) => wc.executeJavaScript(code, true);
  const verifyStage = async () => {
    const frame = 'document.querySelector("iframe[title=应用预览]")';
    await until(frame + "?.clientHeight>=320");
    await read(frame + ".scrollIntoView({block:'center'})");
    const bounds = await read(`(() => {
      const frame = ${frame}, box = frame.getBoundingClientRect();
      return { width: box.width, height: box.height, parent: frame.parentElement.clientWidth,
        viewport: innerHeight, visible: document.elementFromPoint(box.x + box.width/2, box.y + box.height/2) === frame,
        sandbox: frame.getAttribute("sandbox") };
    })()`);
    console.log("preview", bounds);
    assert.ok(bounds.visible && bounds.width > 0 && Math.abs(bounds.parent - bounds.width) < 2);
    assert.ok(Math.abs(bounds.height - Math.max(320, Math.min(540, bounds.viewport * 0.48))) < 2);
    assert.equal(bounds.sandbox, "allow-scripts allow-forms");
  };
  const shot = async (name) => {
    await wait(280);
    writeFileSync(join(out, name + ".png"), (await wc.capturePage()).toPNG());
  };
  const until = async (expr, attempts = 80) => {
    for (let i = 0; i < attempts; i++) {
      if (await read(expr)) return;
      await wait(80);
    }
    throw Error(expr);
  };
  const click = async (selector) => {
    const expr = "document.querySelector(" + JSON.stringify(selector) + ")";
    await until(expr + "!==null");
    await read(expr + ".click()");
    await wait(120);
  };
  const button = async (s) => {
    const expr =
      'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()===' +
      JSON.stringify(s) +
      ")";
    await until("!!" + expr);
    await read(expr + ".click()");
    await wait(120);
  };
  wc.once("did-finish-load", async () => {
    try {
      win.setContentSize(1440, 950);
      await wait(1250);
      await until('document.querySelector(".vl-project-folder-btn")!==null', 150);
      if (!(await read('!!document.querySelector(".msg-body [data-veloom-surface]")'))) {
        if (!(await read('!!document.querySelector(".vl-session-open")')))
          await click(".vl-project-folder-btn");
        await click(".vl-session-open");
      }
      await until('document.querySelectorAll("input[type=range]").length>=3');
      console.log("panels", await read('document.querySelectorAll("[data-veloom-surface]").length'));
      assert.equal(await read('!!document.querySelector("iframe[title=应用预览]")'), false);
      const set = async (i, n) => {
        await read(
          '(()=>{const el=document.querySelectorAll("input[type=range]")[' +
            i +
            ']; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,' +
            n +
            ');el.dispatchEvent(new Event("input",{bubbles:true}))})()'
        );
        await wait(120);
      };
      if (step === "exercise") {
        await set(0, 200);
        await set(2, 15);
        await until('document.body.innerText.includes("335.07")');
        await read('document.querySelector("[data-veloom-surface]").scrollIntoView({block:"start"})');
        const reference = 'document.querySelector("[data-surface-references]")';
        await until(reference + '?.innerText.includes("200") && ' + reference + '?.innerText.includes("15")');
        await shot("DesktopPanel");
        await click("[data-surface-references] button");
        assert.equal(await read("!!" + reference), false);
        assert.equal(await read('document.querySelector("input[type=range]").value'), "200");
        await click('[aria-label="在右栏打开面板"]');
        await until('document.querySelectorAll("input[type=range]").length===6');
        // Clicking open-in-workbench again must deduplicate the Surface tab and hide the dead left-edge Send-to-AI pill
        const tabCountBefore = await read('document.querySelectorAll(".rp-tab").length');
        await click('[aria-label="在右栏打开面板"]');
        assert.equal(await read('document.querySelectorAll(".rp-tab").length'), tabCountBefore);
        assert.equal(await read('!!document.querySelector(".rp-send-ai-btn")'), false);
        const values = () => read('Array.from(document.querySelectorAll("input[type=range]"),el=>el.value)');
        assert.deepEqual(await values(), ["200", "3.5", "15", "200", "3.5", "15"]);
        await set(3, 250);
        assert.deepEqual(await values(), ["250", "3.5", "15", "250", "3.5", "15"]);
        console.log("synced", await values());
        await until(reference + '?.innerText.includes("250")');
        await shot("DesktopSide");
        // Verify right-workbench panel itself provides working "引用到草稿" action
        await read(
          'Array.from(document.querySelectorAll(".right-pane button")).find(b=>b.textContent.trim()==="引用到草稿")?.click()'
        );
        await wait(160);
        assert.equal(await read("!!" + reference), false);
        console.log("drafts", await read('Array.from(document.querySelectorAll("textarea"),t=>t.value)'));
        await until(
          'Array.from(document.querySelectorAll("textarea")).some(t=>t.value.includes("250")&&t.value.includes("15"))'
        );
        await read(
          'window.themeEvents=[];window.blocked=[];window.addEventListener("message",e=>{if(e.data?.type==="localForm")window.formValue=e.data.value;if(e.data?.type==="scrollResult")window.scrollResult=e.data;if(e.data?.type==="blocked")window.blocked.push(e.data.kind);if(e.data?.type==="testTheme") window.themeEvents.push(e.data)})'
        );
        await button("运行");
        await until('window.themeEvents.length>0 && window.formValue==="250"');
        await until('document.body.innerText.includes("继续测算")');
        await verifyStage();
        const scale = 'button[title="切换自动微缩适配与 100% 原始尺寸"]';
        await click(scale);
        await until(`document.querySelector('${scale}').getAttribute("aria-pressed")==="false"`);
        await read(
          'document.querySelector("iframe[title=应用预览]").contentWindow.postMessage({type:"testScroll"},"*")'
        );
        await until("window.scrollResult?.top>0");
        const scroll = await read("window.scrollResult");
        console.log("original size scroll", scroll);
        assert.ok(scroll.bottom > 0 && scroll.bottom <= scroll.viewport + 1);
        await shot("OriginalSize");
        await click(scale);
        assert.equal(
          await read(
            'Array.from(document.querySelectorAll("textarea")).some(t=>t.value.includes("继续测算"))'
          ),
          false
        );
        await read('document.documentElement.dataset.theme="dark"');
        await until('window.themeEvents.at(-1)?.scheme==="dark"');
        const themes = await read("[window.themeEvents[0],window.themeEvents.at(-1)]");
        assert.equal(themes[0].id, themes[1].id);
        assert.notEqual(themes[0].bg, themes[1].bg);
        console.log("theme", themes);
        const blocked = await read("window.blocked");
        console.log("blocked by sandbox CSP", blocked);
        assert.ok(blocked.includes("img-src") && blocked.includes("connect-src"));
        await button("填入草稿");
        await until(
          'Array.from(document.querySelectorAll("textarea")).some(t=>t.value.includes("继续测算"))'
        );
        await read(
          'document.querySelector("iframe[title=应用预览]").contentWindow.postMessage({type:"tryExternalForm"},"*")'
        );
        for (let i = 0; i < 80 && !formFailure; i++) await wait(80);
        assert.equal(formFailure, "ERR_BLOCKED_BY_CSP");
        for (let i = 0; i < 5 && !(await read('window.blocked.includes("form-action")')); i++) await wait(50);
        console.log("offline form", formFailure, await read("window.blocked"));
        await button("停止");
        await until('!document.querySelector("iframe[title=应用预览]")');
      } else {
        await until('document.querySelector("input[type=range]").value==="250"');
        const restored = await read(
          'Array.from(document.querySelectorAll("input[type=range]"),el=>el.value)'
        );
        assert.deepEqual(restored, ["250", "3.5", "15"]);
        assert.equal(await read('!!document.querySelector("[data-surface-references]")'), false);
        console.log("restored", restored);
      }
      await button("转为 Loomi 待办");
      await button("个人");
      await until('document.body.innerText.includes("已添加到 Loomi 待办")');
      await click('button[title^="Loomi"]');
      await until('document.querySelector("[role=log] [data-veloom-surface] input[type=checkbox]")!==null');
      await until('document.querySelector("[role=log] [data-chart-type]")!==null');
      assert.equal(await read('!!document.querySelector("[role=log] [data-veloom-surface=app]")'), true);
      if (step === "exercise") {
        const toggle = "[role=log] [data-veloom-surface] input[type=checkbox]";
        await click(toggle);
        await until('document.querySelector("[data-surface-references]")?.innerText.includes("核实成本")');
        await shot("LoomiReference");
        await click("[data-surface-references] button");
        assert.equal(await read('!!document.querySelector("[data-surface-references]")'), false);
        await click(toggle);
        await click(toggle);
        await button("引用到草稿");
        await until('document.querySelector("#agent-input").value.includes("cost")');
        await until('document.querySelector("[aria-label=选择范围，当前为个人]")!==null');
        console.log("Loomi draft", await read('document.querySelector("#agent-input").value'));
        await shot("DesktopLoomi");
        const originalDraft = await read('document.querySelector("#agent-input").value');
        await button("运行");
        await until('document.body.innerText.includes("核对样品需要几步？")');
        await verifyStage();
        await shot("LoomiAppRequest");
        assert.equal(await read('document.querySelector("#agent-input").value'), originalDraft);
        await button("填入草稿");
        await until('document.querySelector("#agent-input").value.includes("核对样品需要几步？")');
        assert.equal(
          await read('document.querySelector("#agent-input").value'),
          originalDraft + "\n离线应用建议的追问：核对样品需要几步？"
        );
        await shot("LoomiAppDraft");
        await button("停止");
        await read(`document.querySelector("#agent-input").focus();
          window.dispatchEvent(new KeyboardEvent("keydown",{key:"f",metaKey:true}))`);
        const list = 'document.querySelectorAll("[data-testid=loomi-timeline-search] [role=option]")';
        await until(list + ".length===20");
        await button("加载更多结果");
        await until(list + ".length>=24");
        await read(`(()=>{
          const date=document.querySelector('[data-testid=loomi-timeline-search] input[type=date]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(date,${JSON.stringify(process.env.VELOOM_ARCHIVE_DATE)});
          date.dispatchEvent(new Event("input",{bubbles:true}));
        })()`);
        await until(
          list + `.length===20 && Array.from(` + list + `).every(item=>item.innerText.includes("归档记录"))`
        );
        await button("加载更多结果");
        await until(list + ".length===23");
        await read(list + "[22].scrollIntoView({block:'nearest'})");
        await shot("LoomiSearchPage");
        await button("今天");
        await until("Array.from(" + list + ').some(item=>item.innerText.includes("本地试算清单"))');
        assert.equal(
          await read("Array.from(" + list + ').some(item=>item.innerText.includes("归档记录"))'),
          false
        );
        await shot("LoomiSearchToday");
        await click('[data-testid=loomi-timeline-search] button[aria-label="关闭搜索"]');
      }
      await until('document.querySelector("[role=log] [data-veloom-surface] input[type=checkbox]").checked');
      console.log("loomi mixed content and checklist", step);
      await wait(400);
      assert.deepEqual(errors, []);
      console.log("SURFACE_OK", step);
      app.quit();
    } catch (e) {
      console.log("Failed:", String(e), await read("document.body.innerText.slice(0,1400)"));
      await shot("ProbeFailure");
      app.exit(1);
    }
  });
});
await import(pathToFileURL(join(tree, "dist/desktop/main.js")).href);
