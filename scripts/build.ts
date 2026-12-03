import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await mkdir(join(root, "dist", "desktop"), { recursive: true });
await mkdir(join(root, "dist", "workspace-mcp"), { recursive: true });

await Promise.all([
  build({
    entryPoints: [join(root, "apps/desktop/src/main.ts")],
    outfile: join(root, "dist/desktop/main.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron", "@agentclientprotocol/sdk", "@modelcontextprotocol/sdk", "zod", "exceljs", "mammoth", "jszip", "pdfjs-dist"],
    sourcemap: true,
  }),
  build({
    entryPoints: [join(root, "apps/desktop/src/preload.ts")],
    outfile: join(root, "dist/desktop/preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    sourcemap: true,
  }),
  build({
    entryPoints: ["server", "relay"].map((name) => join(root, `packages/workspace-mcp/src/${name}.ts`)),
    outdir: join(root, "dist/workspace-mcp"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["@modelcontextprotocol/sdk", "zod"],
    sourcemap: true,
  }),
]);

console.log("Built Veloom backend bundles (main.js, preload.cjs, workspace-mcp/server.js)");
