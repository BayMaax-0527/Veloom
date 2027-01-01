import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const MIB = 1024 * 1024;
const KIB = 1024;

export const DESKTOP_BUNDLE_BUDGETS_BYTES: Record<string, number> = {
  "dist/desktop/main.js": 5 * MIB,
  "dist/desktop/CoreOfficeWorker.js": 2 * MIB,
  "dist/desktop/BackupWorker.js": 2 * MIB,
  "dist/desktop/SheetWorker.js": 2 * MIB,
  "dist/desktop/speech-worker.cjs": 1.5 * MIB,
  "dist/desktop/cua-proxy.js": 256 * KIB,
  "dist/desktop/cua-observer.mjs": 128 * KIB,
  "dist/desktop/preload.cjs": 160 * KIB,
  "dist/workspace-mcp/server.js": 2.5 * MIB,
  "dist/workspace-mcp/relay.js": 512 * KIB,
};

export const OPTIONAL_DESKTOP_BUNDLE_BUDGETS_BYTES: Record<string, number> = {
  "dist/desktop/CodexEphemeral.mjs": 2.6 * MIB,
};

export const MAX_SINGLE_UI_JS_CHUNK_BYTES = 2 * MIB;
export const MAX_SINGLE_UI_CSS_CHUNK_BYTES = 850 * KIB;
export const MAX_TOTAL_UI_ASSETS_BYTES = 14 * MIB;
export const MAX_EAGER_UI_ENTRY_JS_BYTES = 1.6 * MIB;
// Actual post-Wave-7 transitive static graph (index + App + all static import/export edges) is ~2,870 KiB (2.80 MiB).
// 3.25 MiB leaves ~16% headroom while catching any heavy lazy vendor leak (e.g., 444 KiB vendor-pdf).
export const MAX_APP_STATIC_GRAPH_JS_BYTES = 3.25 * MIB;
export const FORBIDDEN_EAGER_UI_CHUNK_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|\/)vendor-pdf-[^/]+\.js$/i, label: "vendor-pdf (PDF.js)" },
  { pattern: /(?:^|\/)vendor-terminal-[^/]+\.js$/i, label: "vendor-terminal (xterm)" },
  { pattern: /(?:^|\/)vendor-flow-[^/]+\.js$/i, label: "vendor-flow (ReactFlow)" },
  { pattern: /(?:^|\/)MarkdownEditor-[^/]+\.js$/i, label: "MarkdownEditor (MDXEditor/Lexical)" },
  { pattern: /(?:^|\/)RichMarkdownSurface-[^/]+\.js$/i, label: "RichMarkdownSurface (MDXEditor/Lexical)" },
];

export interface BundleBudgetViolation {
  file: string;
  actualBytes: number;
  limitBytes: number;
  detail: string;
}

export interface BundleBudgetReport {
  desktopBundles: Array<{ file: string; bytes: number; limitBytes: number }>;
  uiTotalBytes: number;
  uiEagerGraphBytes: number;
  uiAppGraphBytes: number;
  uiAppGraphChunks: number;
  uiLargestJs: { file: string; bytes: number } | null;
  uiLargestCss: { file: string; bytes: number } | null;
  violations: BundleBudgetViolation[];
}

export function extractStaticEsmSpecifiers(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
  const specifiers: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specifiers.push(stmt.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      specifiers.push(stmt.moduleSpecifier.text);
    }
  }
  return specifiers;
}

function walkAssetFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkAssetFiles(full, out);
    else if (!entry.name.endsWith(".map")) out.push(full);
  }
  return out;
}

export function checkBundleBudget(repoRoot: string): BundleBudgetReport {
  const violations: BundleBudgetViolation[] = [];
  const desktopBundles: Array<{ file: string; bytes: number; limitBytes: number }> = [];

  for (const [relFile, limitBytes] of Object.entries(DESKTOP_BUNDLE_BUDGETS_BYTES)) {
    const abs = join(repoRoot, relFile);
    if (!existsSync(abs)) {
      violations.push({
        file: relFile,
        actualBytes: 0,
        limitBytes,
        detail: `缺少构建产物 ${relFile}（请先运行 npm run build）`,
      });
      continue;
    }
    const bytes = statSync(abs).size;
    desktopBundles.push({ file: relFile, bytes, limitBytes });
    if (bytes > limitBytes) {
      violations.push({
        file: relFile,
        actualBytes: bytes,
        limitBytes,
        detail: `体积 ${(bytes / KIB).toFixed(1)} KiB 超过预算上限 ${(limitBytes / KIB).toFixed(1)} KiB`,
      });
    }
  }

  for (const [relFile, limitBytes] of Object.entries(OPTIONAL_DESKTOP_BUNDLE_BUDGETS_BYTES)) {
    const abs = join(repoRoot, relFile);
    if (!existsSync(abs)) continue;
    const bytes = statSync(abs).size;
    desktopBundles.push({ file: relFile, bytes, limitBytes });
    if (bytes > limitBytes) {
      violations.push({
        file: relFile,
        actualBytes: bytes,
        limitBytes,
        detail: `体积 ${(bytes / KIB).toFixed(1)} KiB 超过预算上限 ${(limitBytes / KIB).toFixed(1)} KiB`,
      });
    }
  }

  const uiDir = join(repoRoot, "dist/ui");
  const uiIndexPath = join(uiDir, "index.html");
  let uiEagerGraphBytes = 0;
  let uiAppGraphBytes = 0;
  let uiAppGraphChunks = 0;
  const CANONICAL_BUILT_LAYER_RE =
    /@layer\s+tokens\s*,\s*base\s*,\s*vendor\s*,\s*components\s*,\s*themes\s*,\s*overrides\s*;/;
  if (!existsSync(uiIndexPath)) {
    violations.push({
      file: "dist/ui/index.html",
      actualBytes: 0,
      limitBytes: 1,
      detail: "缺少前端构建产物 dist/ui/index.html（请先运行 npm run build）",
    });
  } else {
    const indexHtml = readFileSync(uiIndexPath, "utf8");
    const firstLinkIdx = indexHtml.search(/<link\b[^>]*rel=["']stylesheet["']/i);
    const layerDeclMatch = CANONICAL_BUILT_LAYER_RE.exec(indexHtml);
    if (!layerDeclMatch || (firstLinkIdx >= 0 && layerDeclMatch.index > firstLinkIdx)) {
      violations.push({
        file: "dist/ui/index.html",
        actualBytes: 0,
        limitBytes: 1,
        detail: "dist/ui/index.html 未在首个 stylesheet 前声明标准 @layer 层序",
      });
    }
    const linkHrefs = [
      ...indexHtml.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["']/gi),
    ].map((m) => m[1] ?? "");
    const entryCssIdx = linkHrefs.findIndex((href) => /\/index-[^/]+\.css$/i.test(href));
    if (entryCssIdx > 0) {
      violations.push({
        file: "dist/ui/index.html",
        actualBytes: entryCssIdx,
        limitBytes: 0,
        detail: `dist/ui/index.html 入口样式表未排在首位（当前顺序: ${linkHrefs.join(", ")}）`,
      });
    }

    // Verify lazy-only heavy vendor/editor chunks never leak into index.html OR the transitive static ESM
    // import/export graph reachable from entry index-*.js / App-*.js via TypeScript AST parsing
    // (100% immune to Rolldown minified `import{...}from"./chunk.js"` and `export{...}from"./chunk.js"`).
    const eagerJsRefs = [
      ...indexHtml.matchAll(/<script\b[^>]*src=["']([^"']+\.js)["']/gi),
      ...indexHtml.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*href=["']([^"']+\.js)["']/gi),
    ].map((m) => (m[1] ?? "").replace(/^\.\//, ""));
    const assetsDir = join(uiDir, "assets");
    const appShellChunks = existsSync(assetsDir)
      ? readdirSync(assetsDir)
          .filter((name) => /^App-[^/]+\.js$/i.test(name))
          .map((name) => `assets/${name}`)
      : [];

    const collectStaticGraph = (roots: string[]): Set<string> => {
      const visited = new Set<string>();
      const queue = [...roots];
      while (queue.length > 0) {
        const ref = queue.shift()!;
        if (!ref || visited.has(ref)) continue;
        visited.add(ref);
        const absRef = join(uiDir, ref);
        if (!existsSync(absRef)) continue;
        const src = readFileSync(absRef, "utf8");
        const refDir = dirname(absRef);
        for (const imported of extractStaticEsmSpecifiers(absRef, src)) {
          if (!imported.startsWith(".")) continue;
          const resolvedRel = relative(uiDir, resolve(refDir, imported)).replaceAll("\\", "/");
          if (!resolvedRel.startsWith("..") && !visited.has(resolvedRel)) {
            queue.push(resolvedRel);
          }
        }
      }
      return visited;
    };

    const eagerGraph = collectStaticGraph(eagerJsRefs);
    for (const ref of eagerGraph) {
      const absRef = join(uiDir, ref);
      if (existsSync(absRef)) uiEagerGraphBytes += statSync(absRef).size;
    }

    const appGraph = collectStaticGraph([...eagerJsRefs, ...appShellChunks]);
    uiAppGraphChunks = appGraph.size;
    for (const ref of appGraph) {
      const absRef = join(uiDir, ref);
      if (existsSync(absRef)) uiAppGraphBytes += statSync(absRef).size;
      for (const forbidden of FORBIDDEN_EAGER_UI_CHUNK_PATTERNS) {
        if (forbidden.pattern.test(ref)) {
          violations.push({
            file: `dist/ui/${ref}`,
            actualBytes: 1,
            limitBytes: 0,
            detail: `重型懒加载分块 ${forbidden.label} 泄漏到启动静态导入/预加载链中`,
          });
        }
      }
    }

    if (uiEagerGraphBytes > MAX_EAGER_UI_ENTRY_JS_BYTES) {
      violations.push({
        file: "dist/ui/index.html",
        actualBytes: uiEagerGraphBytes,
        limitBytes: MAX_EAGER_UI_ENTRY_JS_BYTES,
        detail: `启动首屏同步/预加载 JS 总量 ${(uiEagerGraphBytes / KIB).toFixed(1)} KiB 超过预算 ${(MAX_EAGER_UI_ENTRY_JS_BYTES / KIB).toFixed(1)} KiB`,
      });
    }
    if (uiAppGraphBytes > MAX_APP_STATIC_GRAPH_JS_BYTES) {
      violations.push({
        file: "dist/ui/assets/App-*.js",
        actualBytes: uiAppGraphBytes,
        limitBytes: MAX_APP_STATIC_GRAPH_JS_BYTES,
        detail: `App 首屏传递静态导入图 JS 总量 ${(uiAppGraphBytes / KIB).toFixed(1)} KiB（${uiAppGraphChunks} 个分块）超过预算 ${(MAX_APP_STATIC_GRAPH_JS_BYTES / KIB).toFixed(1)} KiB`,
      });
    }
  }

  const uiFiles = walkAssetFiles(uiDir);
  let uiTotalBytes = 0;
  let uiLargestJs: { file: string; bytes: number } | null = null;
  let uiLargestCss: { file: string; bytes: number } | null = null;

  for (const file of uiFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const bytes = statSync(file).size;
    const ext = extname(file);
    if (ext === ".js" || ext === ".mjs" || ext === ".css") {
      uiTotalBytes += bytes;
    }
    if (ext === ".js" || ext === ".mjs") {
      if (!uiLargestJs || bytes > uiLargestJs.bytes) uiLargestJs = { file: rel, bytes };
      if (bytes > MAX_SINGLE_UI_JS_CHUNK_BYTES) {
        violations.push({
          file: rel,
          actualBytes: bytes,
          limitBytes: MAX_SINGLE_UI_JS_CHUNK_BYTES,
          detail: `前端单 JS chunk ${(bytes / KIB).toFixed(1)} KiB 超过预算 ${(MAX_SINGLE_UI_JS_CHUNK_BYTES / KIB).toFixed(1)} KiB`,
        });
      }
    } else if (ext === ".css") {
      if (!uiLargestCss || bytes > uiLargestCss.bytes) uiLargestCss = { file: rel, bytes };
      if (bytes > MAX_SINGLE_UI_CSS_CHUNK_BYTES) {
        violations.push({
          file: rel,
          actualBytes: bytes,
          limitBytes: MAX_SINGLE_UI_CSS_CHUNK_BYTES,
          detail: `前端单 CSS chunk ${(bytes / KIB).toFixed(1)} KiB 超过预算 ${(MAX_SINGLE_UI_CSS_CHUNK_BYTES / KIB).toFixed(1)} KiB`,
        });
      }
      const cssSource = readFileSync(file, "utf8");
      if (cssSource.includes("@layer") && !CANONICAL_BUILT_LAYER_RE.test(cssSource.slice(0, 160))) {
        violations.push({
          file: rel,
          actualBytes: bytes,
          limitBytes: 1,
          detail: `构建产物 CSS chunk 缺少顶部标准 @layer 层序声明（存在层序倒挂风险）`,
        });
      }
    }
  }

  if (uiTotalBytes > MAX_TOTAL_UI_ASSETS_BYTES) {
    violations.push({
      file: "dist/ui",
      actualBytes: uiTotalBytes,
      limitBytes: MAX_TOTAL_UI_ASSETS_BYTES,
      detail: `前端 JS+CSS 总体积 ${(uiTotalBytes / MIB).toFixed(2)} MiB 超过预算 ${(MAX_TOTAL_UI_ASSETS_BYTES / MIB).toFixed(2)} MiB`,
    });
  }

  return {
    desktopBundles,
    uiTotalBytes,
    uiEagerGraphBytes,
    uiAppGraphBytes,
    uiAppGraphChunks,
    uiLargestJs,
    uiLargestCss,
    violations,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkBundleBudget(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Bundle Budget Gate FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations) {
      console.error(`  ${v.file}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        desktopBundleCount: report.desktopBundles.length,
        mainJsKiB: Math.round(
          (report.desktopBundles.find((b) => b.file.endsWith("main.js"))?.bytes ?? 0) / KIB
        ),
        uiTotalKiB: Math.round(report.uiTotalBytes / KIB),
        uiEagerGraphKiB: Math.round(report.uiEagerGraphBytes / KIB),
        uiAppGraphKiB: Math.round(report.uiAppGraphBytes / KIB),
        uiAppGraphChunks: report.uiAppGraphChunks,
        largestUiJs: report.uiLargestJs
          ? { file: report.uiLargestJs.file, kiB: Math.round(report.uiLargestJs.bytes / KIB) }
          : null,
      })
    );
  }
}
