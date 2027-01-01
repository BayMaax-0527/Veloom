import { existsSync } from "node:fs";
import { cp, mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { buildCodexAdapter } from "./BuildCodexAdapter.js";
import { buildWorkspaceMcp } from "./BuildWorkspaceMcp.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function syncVeloomOfficeDir(srcDir: string, dstDir: string): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  const srcEntries = await readdir(srcDir, { withFileTypes: true });
  const expectedPy = new Set(
    srcEntries.filter((e) => e.isFile() && e.name.endsWith(".py")).map((e) => e.name)
  );
  if (existsSync(dstDir)) {
    const dstEntries = await readdir(dstDir, { withFileTypes: true });
    for (const entry of dstEntries) {
      if (entry.name.endsWith(".py") && !expectedPy.has(entry.name)) {
        await moveToSystemTrash(join(dstDir, entry.name));
      }
    }
  }
  await cp(srcDir, dstDir, {
    recursive: true,
    filter: (path) => path === srcDir || path.endsWith(".py"),
  });
}

await mkdir(join(root, "dist", "desktop"), { recursive: true });
await mkdir(join(root, "dist", "workspace-mcp"), { recursive: true });

await Promise.all([
  syncVeloomOfficeDir(join(root, "apps/desktop/src/VeloomOffice"), join(root, "dist/desktop/VeloomOffice")),
  buildCodexAdapter(root),
  build({
    entryPoints: ["SheetWorker", "BackupWorker"].map((name) => join(root, "apps/desktop/src", name + ".ts")),
    outdir: join(root, "dist/desktop"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minifySyntax: true,
    minifyWhitespace: true,
    external: ["electron", "docx", "exceljs", "jszip", "pdfjs-dist", "@xmldom/xmldom", "@napi-rs/canvas"],
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/CoreOfficeWorker.ts")],
    outfile: join(root, "dist/desktop/CoreOfficeWorker.js"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["pdfjs-dist", "@xmldom/xmldom", "@napi-rs/canvas"],
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/Main.ts")],
    outfile: join(root, "dist/desktop/main.js"),
    bundle: true,
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: [
      "electron",
      "@agentclientprotocol/sdk",
      "@modelcontextprotocol/sdk",
      "zod",
      "docx",
      "exceljs",
      "mammoth",
      "zip-stream",
      "jszip",
      "@xmldom/xmldom",
      "pdfjs-dist",
      "pdf-lib",
      "@pdf-lib/fontkit",
      "@napi-rs/canvas",
    ],
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/Preload.ts")],
    outfile: join(root, "dist/desktop/preload.cjs"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    sourcemap: true,
  }),
  buildWorkspaceMcp(root, join(root, "dist/workspace-mcp/server.js")),
  build({
    entryPoints: [join(root, "packages/workspace-mcp/src/Relay.ts")],
    outfile: join(root, "dist/workspace-mcp/relay.js"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["@modelcontextprotocol/sdk", "zod"],
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/SpeechWorkerProcess.ts")],
    outfile: join(root, "dist/desktop/speech-worker.cjs"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/ComputerUseProxyEntry.ts")],
    outfile: join(root, "dist/desktop/cua-proxy.js"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/ComputerUseObserverEntry.ts")],
    outfile: join(root, "dist/desktop/cua-observer.mjs"),
    bundle: true,
    minifySyntax: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: true,
  }),
]);

console.log(
  "Built Veloom backend bundles (main.js, CoreOfficeWorker.js, BackupWorker.js, SheetWorker.js, preload.cjs, speech-worker.cjs, cua-proxy.js, cua-observer.mjs, workspace-mcp/server.js)"
);
