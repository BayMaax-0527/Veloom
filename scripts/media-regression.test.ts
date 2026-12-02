import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("Electron binds media downloads to their originating project and reserves distinct filenames", {
  timeout: 35_000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    ? "requires an Electron display"
    : false,
}, async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-media-regression-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const worker = join(dir, "media-downloads.mjs");
  const renderer = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { MediaStudioWorkbench } from "./packages/ui/src/components/MediaStudioWorkbench";
    const root = createRoot(document.getElementById("app"));
    const noop = () => {};
    window.showPortals = (projectRoot, activePortalId, mountedPortals) => {
      root.render(<MediaStudioWorkbench
        project={{path: projectRoot}} visible activePortalId={activePortalId} mountedPortals={mountedPortals}
        portalUrls={{"google-image": location.origin + "/google", "codex-image": location.origin + "/codex"}}
        previewAsset={null} recentDownload={null} onLoadingPortalIdsChange={noop}
      />);
    };
  `;
  await Promise.all([
    build({
      entryPoints: [join(root, "scripts/fixtures/media-downloads.ts")],
      bundle: true, platform: "node", format: "esm", external: ["electron"], outfile: worker,
    }),
    build({
      stdin: { contents: renderer, resolveDir: root, loader: "tsx" },
      bundle: true, platform: "browser", format: "iife", outfile: join(dir, "renderer.js"),
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    writeFile(join(dir, "preload.cjs"), `
      const {contextBridge, ipcRenderer} = require("electron");
      contextBridge.exposeInMainWorld("veloom", {
        media: {setPortalContext: (options) => ipcRenderer.invoke("media-fixture:bind", options)}
      });
    `),
  ]);
  const electron = createRequire(import.meta.url)("electron") as string;
  const result = await promisify(execFile)(electron, [worker], { cwd: dir, timeout: 28_000 });
  assert.match(result.stdout, /VELOOM_MEDIA_VERIFIED/, result.stderr || result.stdout);
});
