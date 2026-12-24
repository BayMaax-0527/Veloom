import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("usage settings preserve scoped ledger receipts and share only explicitly requested CLI probes", {
  timeout: 35_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      ? "requires an Electron display"
      : false,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-usage-settings-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const fixture = fileURLToPath(new URL("./fixtures/UsageSettings.ts", import.meta.url));
  await Promise.all([
    build({
      entryPoints: [fixture],
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: join(dir, "fixture.js"),
      define: { "process.env.NODE_ENV": '"development"' },
    }),
    writeFile(
      join(dir, "index.html"),
      '<meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><div id="app"></div><script src="fixture.js"></script>'
    ),
    writeFile(
      join(dir, "host.cjs"),
      `
      const { app, BrowserWindow } = require("electron");
      const path = require("node:path");
      app.setPath("userData", path.join(__dirname, "profile"));
      (async () => {
        if (process.platform === "darwin") app.setActivationPolicy("prohibited");
        await app.whenReady();
        const win = new BrowserWindow({ width: 720, height: 680, frame: false, show: false, webPreferences: { backgroundThrottling: false } });
        await win.loadFile(path.join(__dirname, "index.html"));
        await win.webContents.executeJavaScript("window.verifyUsageSettings()", true);
        win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        win.webContents.sendInputEvent({ type: "char", keyCode: "\\r" });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        await win.webContents.executeJavaScript("window.verifyUsageDisclosure()", true);
        console.log("VELOOM_USAGE_SETTINGS_VERIFIED");
        app.quit();
      })().catch(e => { console.error(e); app.exit(1); });
    `
    ),
  ]);
  const electron = createRequire(import.meta.url)("electron") as string;
  const result = await promisify(execFile)(electron, [join(dir, "host.cjs")], { cwd: dir, timeout: 27_000 });
  assert.match(result.stdout, /VELOOM_USAGE_SETTINGS_VERIFIED/, result.stderr || result.stdout);
});
