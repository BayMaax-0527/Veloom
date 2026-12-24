import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import { isolatedRoot } from "./CoreSamples.js";

const host = `
  const { app, BrowserWindow } = require("electron");
  const { join } = require("node:path");
  app.setPath("userData", join(__dirname,"profile"));
  app.dock?.hide();
  (async () => {
    if (process.platform === "darwin" && process.env.VELOOM_VISUAL_DISPLAY !== "1") app.setActivationPolicy("prohibited");
    await app.whenReady();
    // The isolated display can map this window so frame-based interactions run in the foreground.
    const win = new BrowserWindow({ width: 980, height: 710, frame: false, show: process.env.VELOOM_VISUAL_DISPLAY === "1",
      webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const errors = [];
    win.webContents.on("console-message", (event, level, message) => {
      if (level === 3 || event.level === "error") errors.push(event.message || message);
    });
    await win.loadFile(join(__dirname, "Index.html"));
    const report = await win.webContents.executeJavaScript("window.exercise()", true);
    if (errors.length) throw new Error(errors.join("\\n"));
    console.log("RESULT " + JSON.stringify(report));
    app.quit();
  })().catch(e => { console.error(e); app.exit(1); });
`;

export const desktopOptions = {
  timeout: 45000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      ? "requires display"
      : false,
};

/** Run the actual React surface with only a local bridge supplied by the fixture. */
export async function exerciseDesktop<T>(
  t: TestContext,
  renderer: string,
  alias?: Record<string, string>
): Promise<T> {
  const root = isolatedRoot(t);
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  await Promise.all([
    mkdir(join(root, "profile")),
    build({
      stdin: { contents: renderer, loader: "tsx", resolveDir: repo },
      bundle: true,
      platform: "browser",
      alias,
      plugins: [
        {
          name: "vite-assets",
          setup(b) {
            b.onLoad({ filter: /\.mjs$/ }, async ({ suffix, path }) =>
              suffix === "?url" ? { contents: await readFile(path), loader: "file" } : undefined
            );
          },
        },
      ],
      format: "iife",
      outfile: join(root, "Render.js"),
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    writeFile(
      join(root, "Index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="Render.css">' +
        '<body style="margin:0;font-family:system-ui;background:var(--vl-bg)"><div id="app"></div><script src="Render.js"></script>'
    ),
    writeFile(join(root, "Host.cjs"), host),
  ]);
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
  const result = await promisify(execFile)(createRequire(import.meta.url)("electron") as string, args, {
    cwd: root,
    timeout: 35000,
    env,
  });
  const record = result.stdout.split("\n").find((s) => s.startsWith("RESULT "));
  if (!record) throw new Error(result.stderr || result.stdout);
  return JSON.parse(record.slice(7)) as T;
}
