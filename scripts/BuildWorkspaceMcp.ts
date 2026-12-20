import { build } from "esbuild";
import { join } from "node:path";

export function buildWorkspaceMcp(root: string, outfile: string) {
  return build({
    entryPoints: [join(root, "packages/workspace-mcp/src/Server.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: [
      "@modelcontextprotocol/sdk",
      "zod",
      "docx",
      "exceljs",
      "jszip",
      "mammoth",
      "pdfjs-dist",
      "@napi-rs/canvas",
    ],
    sourcemap: true,
  });
}
