import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { app, type BrowserWindow } from "electron";
import type { Call } from "./PackageBrowser.js";

export type Browser = ReturnType<typeof createDesktopBrowser>;
export function createDesktopBrowser(
  win: BrowserWindow,
  ctx: { root: string; profile: string; output: string; captures: string[]; libraryTree: string }
) {
  const { root, profile, output, captures, libraryTree } = ctx;
  const web = win.webContents;
  const read = <T = unknown>(script: string): Promise<T> => web.executeJavaScript(script);
  const call = (async (name: string, ...args: unknown[]) => {
    const method = name.includes(".") ? name : "loom2.core." + name;
    return read("window.veloom." + method + "(..." + JSON.stringify(args) + ")");
  }) as Call;
  const send = (name: string, options: object) => web.debugger.sendCommand(name, options);
  async function ready() {
    assert.equal(fileURLToPath(web.getURL()), join(libraryTree, "dist/ui/index.html"));
    assert.equal(app.getPath("userData"), profile);
    assert.equal(app.getPath("sessionData"), join(root, "Session"));
    assert.equal(await read("typeof require === 'undefined' && typeof process === 'undefined'"), true);
    assert.equal(win.getOpacity(), 0);
    assert.ok(!win.isFocused());
    web.debugger.attach();
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await until("公开 preload", () => read<boolean>("!!window.veloom?.loom2?.core?.overview"));
  }
  async function until<T>(label: string, check: () => Promise<T> | T) {
    const end = Date.now() + 6500;
    do {
      const value = await check();
      if (value) return value;
      await pause(60);
    } while (Date.now() < end);
    throw Error("没有等到 " + label);
  }
  async function resize(width: number, height: number, theme: "light" | "dark") {
    win.setContentSize(width, height, false);
    await until("窗口尺寸与主题", () =>
      read<boolean>(
        "innerWidth===" +
          width +
          " && innerHeight===" +
          height +
          " && document.documentElement.dataset.theme===" +
          JSON.stringify(theme)
      )
    );
    await pause(150);
  }
  async function shot(name: string) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await pause(160);
    const picture = await Promise.race([
      web.capturePage(),
      pause(3000).then(() => {
        throw Error("截屏超时 " + name);
      }),
    ]);
    assert.ok(!picture.isEmpty() && !win.isFocused() && !win.getOpacity());
    writeFileSync(join(output, name + ".png"), picture.toPNG(), { flag: "wx" });
    captures.push(name);
  }
  function element(css: string, includes = "", index = 0) {
    return (
      "[...document.querySelectorAll(" +
      JSON.stringify(css) +
      ")].filter(e=>e.getClientRects().length&&" +
      "e.innerText.replace(/\\s/g,'').includes(" +
      JSON.stringify(includes.replace(/\s/g, "")) +
      "))[" +
      index +
      "]"
    );
  }
  function see(css: string, includes = "") {
    return until(css + " " + includes, () => read<boolean>("!!" + element(css, includes)));
  }
  async function hover(css: string, includes = "") {
    await see(css, includes);
    const p = await read<{ x: number; y: number }>(`(()=>{const e=${element(css, includes)};
      e.scrollIntoView({block:"nearest"}); const r=e.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
    await pause(170);
  }
  async function click(css: string, includes = "", index = 0) {
    const find = element(css, includes, index);
    const hit = await until(css + " " + includes, () =>
      read<{ x: number; y: number } | null>(`(() => {
      const e = ${find};
      if (!e || e.disabled || e.closest("[inert]")) return null;
      const point = () => {
        const r = e.getBoundingClientRect();
        const x = r.left+r.width/2, y = r.top+r.height/2;
        return e.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      };
      if (!point()) e.scrollIntoView({block:"center",behavior:"instant"});
      return point();
    })()`)
    );
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...hit });
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, ...hit, button: "left", clickCount: 1 });
    }
    await pause(75);
  }
  async function key(key: string, code: string, modifiers = 0, commands?: string[]) {
    for (const type of ["keyDown", "keyUp"])
      await send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        modifiers,
        ...(key === "Enter"
          ? { windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r", unmodifiedText: "\r" } : {}) }
          : {}),
        ...(type === "keyDown" && commands ? { commands } : {}),
      });
  }
  async function type(css: string, text: string) {
    await click(css);
    const item = element(css);
    assert.equal(await read("document.activeElement===" + item), true, "输入框未聚焦 " + css);
    await key("a", "KeyA", 4, ["selectAll"]);
    await send("Input.insertText", { text });
    assert.equal(await read(item + ".value"), text);
  }
  async function pointer(css: string, gesture: "drag" | "double") {
    await see(css);
    const at = () =>
      read<{ x: number; y: number }>(
        `(()=>{const r=${element(css)}.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`
      );
    const p = await at();
    const action = (type: string, button: string, opts: object = {}) =>
      send("Input.dispatchMouseEvent", { type, ...p, button, ...opts });
    await action("mouseMoved", "none");
    await action("mousePressed", "left", { clickCount: 1 });
    if (gesture === "double") {
      await action("mouseReleased", "left", { clickCount: 1 });
      await pause(100);
      assert.deepEqual(await at(), p, "单击后过早移动了双击目标");
      await action("mousePressed", "left", { clickCount: 2 });
      await action("mouseReleased", "left", { clickCount: 2 });
    } else {
      const to = { x: p.x + 31, y: p.y - 17 };
      await action("mouseMoved", "left", { buttons: 1, ...to });
      await action("mouseReleased", "left", { ...to, clickCount: 1 });
      await pause(380);
      const moved = await at();
      assert.ok(Math.abs(moved.x - to.x) < 2 && Math.abs(moved.y - to.y) < 2, "拖动后星点应留在松手位置");
    }
  }
  const insert = (text: string) => send("Input.insertText", { text });
  return { call, read, ready, resize, shot, until, element, see, click, hover, key, type, pointer, insert };
}
