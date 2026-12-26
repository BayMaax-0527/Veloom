import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const uiRoot = dirname(fileURLToPath(import.meta.url));
const CANONICAL_LAYER_ORDER = "@layer tokens,base,vendor,components,themes,overrides;";
const PDFJS_ASSET_SUBDIRS = [
  { subdir: "cmaps", extRe: /\.bcmap$/i },
  { subdir: "standard_fonts", extRe: /\.(?:pfb|ttf|otf)$/i },
] as const;

function resolvePdfJsPackageDir(): string | null {
  try {
    const req = createRequire(import.meta.url);
    return dirname(req.resolve("pdfjs-dist/package.json"));
  } catch {
    return null;
  }
}

/**
 * Exposes `pdfjs-dist/cmaps/` and `pdfjs-dist/standard_fonts/` under `pdfjs/`
 * in both Vite dev server and `dist/ui/` production builds so `PdfPreview.tsx`
 * renders CJK CIDFont PDFs and non-embedded standard fonts offline without
 * bloating JS/CSS chunks.
 */
function bundlePdfJsAssetsPlugin(): Plugin {
  return {
    name: "veloom-bundle-pdfjs-assets",
    generateBundle() {
      const pkgDir = resolvePdfJsPackageDir();
      if (!pkgDir) return;
      for (const { subdir, extRe } of PDFJS_ASSET_SUBDIRS) {
        const absDir = join(pkgDir, subdir);
        if (!existsSync(absDir)) continue;
        for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        )) {
          if (!entry.isFile() || !extRe.test(entry.name)) continue;
          this.emitFile({
            type: "asset",
            fileName: `pdfjs/${subdir}/${entry.name}`,
            source: readFileSync(join(absDir, entry.name)),
          });
        }
      }
    },
    configureServer(server) {
      const pkgDir = resolvePdfJsPackageDir();
      if (!pkgDir) return;
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split(/[?#]/)[0] ?? "";
        const match = /^\/pdfjs\/(cmaps|standard_fonts)\/([^/]+)$/.exec(rawUrl);
        if (!match) {
          next();
          return;
        }
        const subdir = match[1] as "cmaps" | "standard_fonts";
        let decodedName: string;
        try {
          decodedName = decodeURIComponent(match[2]!);
        } catch {
          res.statusCode = 400;
          res.end();
          return;
        }
        const spec = PDFJS_ASSET_SUBDIRS.find((item) => item.subdir === subdir);
        const safeName = basename(decodedName);
        if (!spec || safeName !== decodedName || safeName.includes("..") || !spec.extRe.test(safeName)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const filePath = join(pkgDir, subdir, safeName);
        if (!existsSync(filePath)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(readFileSync(filePath));
      });
    },
  };
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Ensures any CSS Module that omits an explicit `@layer` block is automatically
 * wrapped inside `@layer components { ... }` with the canonical layer preamble
 * before Vite compiles it, preventing unlayered styles from overriding layered UI rules.
 */
function wrapUnlayeredCssModulesPlugin(): Plugin {
  return {
    name: "veloom-wrap-unlayered-css-modules",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?")[0] ?? id;
      if (!cleanId.endsWith(".module.css")) return null;
      const clean = stripCssComments(code);
      if (!clean.trim() || /@layer\b/.test(clean)) return null;
      return {
        code: `${CANONICAL_LAYER_ORDER}\n@layer components {\n${code}\n}\n`,
        map: null,
      };
    },
  };
}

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
        const clean = stripCssComments(source).trim();
        if (!clean) continue;
        if (!source.includes("@layer")) {
          const charsetMatch = source.match(/^@charset\s+[^;]+;/i);
          if (charsetMatch) {
            const head = charsetMatch[0];
            const rest = source.slice(head.length);
            output.source = `${head}${CANONICAL_LAYER_ORDER}@layer components{${rest}}`;
          } else {
            output.source = `${CANONICAL_LAYER_ORDER}@layer components{${source}}`;
          }
          continue;
        }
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
  if (normalized.endsWith("/components/ProviderBrandIcon.tsx")) return "provider-brand-icons";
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
  plugins: [
    wrapUnlayeredCssModulesPlugin(),
    react(),
    bundlePdfJsAssetsPlugin(),
    enforceCascadeLayerOrderPlugin(),
  ],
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
