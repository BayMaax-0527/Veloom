import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const uiRoot = dirname(fileURLToPath(import.meta.url));
const CANONICAL_LAYER_ORDER = "@layer tokens,base,vendor,components,themes,overrides;";

/**
 * Guarantees Veloom's canonical CSS Cascade Layer order survives Vite 8 / LightningCSS
 * minification and multi-chunk stylesheet splitting. Without this, a split CSS Module
 * chunk (e.g. ConfirmDialog-*.css) emitted before index-*.css would register `components`
 * before `base`, inverting the cascade so BaseReset overrides every component button.
 */
function enforceCascadeLayerOrderPlugin(): Plugin {
  return {
    name: "veloom-enforce-cascade-layer-order",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "asset" || !fileName.endsWith(".css")) continue;
        const source =
          typeof output.source === "string" ? output.source : Buffer.from(output.source).toString("utf8");
        if (!source.includes("@layer")) continue;
        if (source.startsWith(CANONICAL_LAYER_ORDER)) continue;
        const charsetMatch = source.match(/^@charset\s+[^;]+;/i);
        if (charsetMatch) {
          const head = charsetMatch[0];
          const rest = source.slice(head.length);
          if (!rest.startsWith(CANONICAL_LAYER_ORDER)) {
            output.source = `${head}${CANONICAL_LAYER_ORDER}${rest}`;
          }
        } else {
          output.source = `${CANONICAL_LAYER_ORDER}${source}`;
        }
      }
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const stylesheetRe = /([ \t]*<link\b[^>]*rel=["']stylesheet["'][^>]*>\r?\n?)/gi;
        const matches = [...html.matchAll(stylesheetRe)];
        if (matches.length <= 1) return html;
        const entryLinks = matches.filter((m) => /\/index-[^"']+\.css/i.test(m[0]));
        const otherLinks = matches.filter((m) => !/\/index-[^"']+\.css/i.test(m[0]));
        if (entryLinks.length === 0 || otherLinks.length === 0) return html;
        const ordered = [...entryLinks.map((m) => m[0]), ...otherLinks.map((m) => m[0])];
        let cursor = 0;
        return html.replace(stylesheetRe, () => ordered[cursor++] ?? "");
      },
    },
  };
}

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replaceAll("\\", "/");
  if (!normalized.includes("/node_modules/")) return undefined;
  if (normalized.includes("/node_modules/pdfjs-dist/")) return "vendor-pdf";
  if (normalized.includes("/node_modules/@xterm/")) return "vendor-terminal";
  if (normalized.includes("/node_modules/@xyflow/")) {
    return "vendor-flow";
  }
  if (normalized.includes("/node_modules/lucide-react/")) return "vendor-icons";
  if (normalized.includes("/node_modules/zod/")) return "vendor-validation";
  if (normalized.includes("/node_modules/@radix-ui/")) return "vendor-radix";
  if (
    normalized.includes("/node_modules/diff/") ||
    normalized.includes("/node_modules/mdast-util-") ||
    normalized.includes("/node_modules/micromark-")
  ) {
    return "vendor-markdown";
  }
  if (
    normalized.includes("/node_modules/react/") ||
    normalized.includes("/node_modules/react-dom/") ||
    normalized.includes("/node_modules/scheduler/")
  ) {
    return "vendor-react";
  }
  return undefined;
}

const sharedSrcRoot = resolve(uiRoot, "../shared/src");

export default defineConfig({
  root: uiRoot,
  base: "./",
  plugins: [react(), enforceCascadeLayerOrderPlugin()],
  resolve: {
    alias: [
      {
        find: /^@veloom\/shared\/(.+?)(?:\.js)?$/,
        replacement: `${sharedSrcRoot}/$1.ts`,
      },
      {
        find: "@veloom/shared",
        replacement: resolve(sharedSrcRoot, "Types.ts"),
      },
    ],
  },
  build: {
    outDir: resolve(uiRoot, "../../dist/ui"),
    emptyOutDir: true,
    target: "es2023",
    chunkSizeWarningLimit: 900,
    modulePreload: {
      resolveDependencies: (_filename, deps) =>
        deps.filter(
          (dep) =>
            !dep.includes("vendor-flow") && !dep.includes("vendor-pdf") && !dep.includes("vendor-terminal")
        ),
    },
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
