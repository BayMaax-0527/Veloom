import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface ArchRuleViolation {
  file: string;
  rule:
    | "package-boundary"
    | "ui-no-node-import"
    | "runtime-import-cycle"
    | "no-new-patch-css"
    | "no-raw-ipc-handle"
    | "no-lazy-global-css";
  detail: string;
}

export interface ArchRulesReport {
  scannedFiles: number;
  runtimeSccCount: number;
  violations: ArchRuleViolation[];
}

/**
 * Unidirectional workspace dependency matrix.
 * Lower-layer packages must never depend on upper-layer applications or sibling domains.
 */
export const ALLOWED_PACKAGE_DEPS: Record<string, ReadonlySet<string>> = {
  "packages/shared": new Set(),
  "packages/config-store": new Set(["packages/shared"]),
  "packages/acp-gateway": new Set(["packages/shared"]),
  "packages/context-loom": new Set(["packages/shared"]),
  "packages/workspace-mcp": new Set(["packages/shared"]),
  "packages/ui": new Set(["packages/shared"]),
  "apps/desktop": new Set([
    "packages/shared",
    "packages/config-store",
    "packages/acp-gateway",
    "packages/context-loom",
    "packages/workspace-mcp",
  ]),
};

/**
 * Frozen baseline of legacy files currently participating in runtime circular SCCs.
 * Zero new files may join an existing cycle or create a new runtime cycle.
 */
export const LEGACY_RUNTIME_CYCLE_MEMBERS = new Set([
  "apps/desktop/src/AcpProviderLaunchSync.ts",
  "apps/desktop/src/CliAgentAuth.ts",
  "apps/desktop/src/CliAgentInstaller.ts",
  "apps/desktop/src/MainIpcCliAgents.ts",
  "apps/desktop/src/MainRuntime.ts",
  "apps/desktop/src/ProviderMentionContext.ts",
  "packages/context-loom/src/core/ArtifactStatus.ts",
  "packages/context-loom/src/core/CaptureBacklog.ts",
  "packages/context-loom/src/core/DeadlineReview.ts",
  "packages/context-loom/src/core/Duties.ts",
  "packages/context-loom/src/core/DutyIdentity.ts",
  "packages/context-loom/src/core/Evidence.ts",
  "packages/context-loom/src/core/ExtractionOrder.ts",
  "packages/context-loom/src/core/Forget.ts",
  "packages/context-loom/src/core/Journal.ts",
  "packages/context-loom/src/core/LibraryCorrections.ts",
  "packages/context-loom/src/core/LibraryLinks.ts",
  "packages/context-loom/src/core/LibraryReadings.ts",
  "packages/context-loom/src/core/LibraryReview.ts",
  "packages/context-loom/src/core/MatterRecheck.ts",
  "packages/context-loom/src/core/Memory.ts",
  "packages/context-loom/src/core/Obligations.ts",
  "packages/context-loom/src/core/SourceVerification.ts",
  "packages/context-loom/src/core/WindowAging.ts",
]);

/**
 * Frozen baseline of legacy mechanical split / override CSS files.
 * New UI styles must live in domain-scoped *.module.css or component sheets, never *PartN/*Refined/*Polish patches.
 */
export const LEGACY_PATCH_CSS_FILES = new Set([
  "packages/ui/src/styles/theme/ThemeCommandPaletteRefined.css",
  "packages/ui/src/styles/theme/ThemeLightUsagePolish.css",
  "packages/ui/src/styles/theme/ThemeLoomConfigRefined.css",
  "packages/ui/src/styles/theme/ThemeMarkdownWysiwygPart2.css",
  "packages/ui/src/styles/theme/ThemeMediaAndDarkContrast.css",
  "packages/ui/src/styles/theme/ThemeMindmapEditorPart2.css",
  "packages/ui/src/styles/theme/ThemeModalsRefined.css",
  "packages/ui/src/styles/theme/ThemeOnboardingRefined.css",
  "packages/ui/src/styles/theme/ThemeQuickCaptureRefined.css",
  "packages/ui/src/styles/theme/ThemeRightDevWorkbenchPart2.css",
  "packages/ui/src/styles/theme/ThemeWorkbenchPart2.css",
  "packages/ui/src/styles/theme/ThemeWorkbenchPart3.css",
]);

const PATCH_CSS_NAME_RE = /(?:Part\d+|Refined|Polish|DarkContrast)\.css$/;
const NODE_OR_ELECTRON_SPECIFIER_RE =
  /^(?:node:|electron(?:\/|$)|(?:fs|path|child_process|os|crypto|url|util|http|https|net|stream|events|buffer|zlib|worker_threads|process|module)(?:\/|$))/;

const WORKSPACE_PACKAGE_ALIAS_MAP: Record<string, { pkgPath: string; rootEntry: string }> = {
  "@veloom/shared": { pkgPath: "packages/shared", rootEntry: "src/Types" },
  "@veloom/config-store": { pkgPath: "packages/config-store", rootEntry: "src/Store" },
  "@veloom/acp-gateway": { pkgPath: "packages/acp-gateway", rootEntry: "src/Index" },
  "@veloom/context-loom": { pkgPath: "packages/context-loom", rootEntry: "src/Index" },
  "@veloom/workspace-mcp": { pkgPath: "packages/workspace-mcp", rootEntry: "src/Server" },
  "@veloom/ui": { pkgPath: "packages/ui", rootEntry: "src/Main" },
  "@veloom/desktop": { pkgPath: "apps/desktop", rootEntry: "src/Main" },
};

function walkFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "release" ||
      entry.name === ".git"
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (exts.has(extname(entry.name))) out.push(full);
  }
  return out;
}

export function packageOf(relPath: string): string | null {
  const parts = relPath.split("/");
  if (parts.length < 2) return null;
  const candidate = `${parts[0]}/${parts[1]}`;
  return candidate in ALLOWED_PACKAGE_DEPS ? candidate : null;
}

function resolveSpecifierTarget(
  repoRoot: string,
  fromRel: string,
  specifier: string
): {
  targetPkg: string | null;
  targetFile: string | null;
} {
  for (const [alias, meta] of Object.entries(WORKSPACE_PACKAGE_ALIAS_MAP)) {
    if (specifier === alias || specifier.startsWith(`${alias}/`)) {
      const subpath = specifier === alias ? "" : specifier.slice(alias.length + 1);
      const base = subpath
        ? `${meta.pkgPath}/src/${subpath.replace(/\.js$/, "")}`
        : `${meta.pkgPath}/${meta.rootEntry}`;
      for (const cand of [`${base}.ts`, `${base}.tsx`]) {
        if (existsSync(join(repoRoot, cand))) return { targetPkg: meta.pkgPath, targetFile: cand };
      }
      return { targetPkg: meta.pkgPath, targetFile: null };
    }
  }

  if (specifier.startsWith(".")) {
    const joined = posix.normalize(posix.join(posix.dirname(fromRel), specifier));
    const stem = joined.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx)$/, "");
    let targetFile: string | null = null;
    for (const cand of [`${stem}.ts`, `${stem}.tsx`, joined]) {
      if (existsSync(join(repoRoot, cand))) {
        targetFile = cand;
        break;
      }
    }
    return { targetPkg: packageOf(targetFile ?? joined), targetFile };
  }

  return { targetPkg: null, targetFile: null };
}

const SECURE_IPC_GATEWAY_FILE = "apps/desktop/src/SecureIpc.ts";
const UI_ENTRY_STYLESHEET_OWNER = "packages/ui/src/Main.tsx";

function analyzeSourceFile(
  fileName: string,
  content: string
): {
  imports: Array<{ specifier: string; isTypeOnly: boolean }>;
  rawIpcHandleLines: number[];
} {
  const imports: Array<{ specifier: string; isTypeOnly: boolean }> = [];
  const rawIpcHandleLines: number[] = [];
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2023, false, kind);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
            !clause.name &&
            clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)
        );
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly =
        node.isTypeOnly ||
        Boolean(
          node.exportClause &&
            ts.isNamedExports(node.exportClause) &&
            node.exportClause.elements.length > 0 &&
            node.exportClause.elements.every((el) => el.isTypeOnly)
        );
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
      return;
    }
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        imports.push({ specifier: node.arguments[0]!.text, isTypeOnly: false });
        return;
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "ipcMain" &&
        (node.expression.name.text === "handle" ||
          node.expression.name.text === "handleOnce" ||
          node.expression.name.text === "on" ||
          node.expression.name.text === "once")
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        rawIpcHandleLines.push(line);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { imports, rawIpcHandleLines };
}

export function findStronglyConnectedCycles(graph: Map<string, string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongconnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) sccs.push(comp.sort());
    }
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indices.has(node)) strongconnect(node);
  }
  return sccs;
}

export function checkArchRules(repoRoot: string): ArchRulesReport {
  const violations: ArchRuleViolation[] = [];
  const tsFiles = [
    ...walkFiles(join(repoRoot, "apps"), new Set([".ts", ".tsx"])),
    ...walkFiles(join(repoRoot, "packages"), new Set([".ts", ".tsx"])),
  ];
  const cssFiles = walkFiles(join(repoRoot, "packages/ui/src"), new Set([".css"]));

  // 1. No new mechanical *PartN/*Refined/*Polish/*DarkContrast patch CSS files
  for (const file of cssFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    if (PATCH_CSS_NAME_RE.test(rel) && !LEGACY_PATCH_CSS_FILES.has(rel)) {
      violations.push({
        file: rel,
        rule: "no-new-patch-css",
        detail:
          "禁止新建 *PartN/*Refined/*Polish/*DarkContrast 补丁样式表，请改用领域 *.module.css 或组件内聚样式",
      });
    }
  }

  // 2. Package dependency boundaries, UI Node/Electron isolation, and runtime dependency graph
  const runtimeGraph = new Map<string, string[]>();
  for (const file of tsFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const fromPkg = packageOf(rel);
    if (!fromPkg) continue;
    // ViteConfig.ts is a build-time Node script, not browser UI runtime code
    const isUiRuntime = rel.startsWith("packages/ui/src/");
    const content = readFileSync(file, "utf8");
    const { imports, rawIpcHandleLines } = analyzeSourceFile(rel, content);
    const runtimeDeps = new Set<string>();

    if (
      rel.startsWith("apps/desktop/src/") &&
      rel !== SECURE_IPC_GATEWAY_FILE &&
      rawIpcHandleLines.length > 0
    ) {
      violations.push({
        file: rel,
        rule: "no-raw-ipc-handle",
        detail: `禁止裸调 ipcMain.handle/handleOnce（行 ${rawIpcHandleLines.slice(0, 5).join(", ")}），必须统一经 SecureIpc.ts 的 createScopedIpcRegistrar/registerSecureIpc 注册`,
      });
    }

    for (const imp of imports) {
      if (isUiRuntime && !imp.isTypeOnly && NODE_OR_ELECTRON_SPECIFIER_RE.test(imp.specifier)) {
        violations.push({
          file: rel,
          rule: "ui-no-node-import",
          detail: `渲染层禁止直接导入 Node/Electron 运行时模块: "${imp.specifier}"`,
        });
        continue;
      }

      if (
        isUiRuntime &&
        rel !== UI_ENTRY_STYLESHEET_OWNER &&
        imp.specifier.endsWith(".css") &&
        !imp.specifier.endsWith(".module.css")
      ) {
        const normalizedCssTarget = imp.specifier.startsWith(".")
          ? posix.normalize(posix.join(posix.dirname(rel), imp.specifier))
          : imp.specifier;
        const isVendorLayerCss = normalizedCssTarget.startsWith("packages/ui/src/styles/vendor/");
        if (!isVendorLayerCss) {
          violations.push({
            file: rel,
            rule: "no-lazy-global-css",
            detail: `组件层禁止直接导入非模块全局样式 "${imp.specifier}"（会引发懒加载级联竞态）；请改用 *.module.css，或由 styles/ComponentStyles.css 统一按序托管`,
          });
        }
      }

      const { targetPkg, targetFile } = resolveSpecifierTarget(repoRoot, rel, imp.specifier);
      if (targetPkg && targetPkg !== fromPkg) {
        const allowed = ALLOWED_PACKAGE_DEPS[fromPkg];
        if (!allowed?.has(targetPkg)) {
          violations.push({
            file: rel,
            rule: "package-boundary",
            detail: `禁止跨包依赖 ${fromPkg} -> ${targetPkg}（导入 "${imp.specifier}"）`,
          });
        }
      }
      if (!imp.isTypeOnly && targetFile) {
        runtimeDeps.add(targetFile);
      }
    }

    runtimeGraph.set(rel, [...runtimeDeps].sort());
  }

  // 3. Runtime circular dependency guard (Tarjan SCC baseline)
  const sccs = findStronglyConnectedCycles(runtimeGraph);
  for (const scc of sccs) {
    const newMembers = scc.filter((f) => !LEGACY_RUNTIME_CYCLE_MEMBERS.has(f));
    if (newMembers.length > 0) {
      for (const file of newMembers) {
        violations.push({
          file,
          rule: "runtime-import-cycle",
          detail: `新增运行时循环依赖成员（SCC 共 ${scc.length} 个文件）: ${scc.slice(0, 6).join(" <-> ")}${scc.length > 6 ? " ..." : ""}`,
        });
      }
    }
  }

  return {
    scannedFiles: tsFiles.length + cssFiles.length,
    runtimeSccCount: sccs.length,
    violations,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkArchRules(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Architecture Rules FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        scannedFiles: report.scannedFiles,
        legacyRuntimeSccBaseline: report.runtimeSccCount,
        violations: 0,
      })
    );
  }
}
