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
    | "legacy-cycle-stale-entry"
    | "no-new-patch-css"
    | "legacy-patch-css-stale-entry"
    | "no-raw-ipc-handle"
    | "no-lazy-global-css"
    | "raw-window-veloom-ceiling"
    | "deep-relative-cross-pkg-ceiling"
    | "loomer-purity";
  detail: string;
}

export interface ArchRulesReport {
  scannedFiles: number;
  runtimeSccCount: number;
  rawWindowVeloomFiles: number;
  deepRelativeCrossPkgImports: number;
  violations: ArchRuleViolation[];
}

/**
 * Unidirectional workspace dependency matrix.
 * Lower-layer packages must never depend on upper-layer applications or sibling domains.
 */
export const ALLOWED_PACKAGE_DEPS: Record<string, ReadonlySet<string>> = {
  "packages/loomer": new Set(),
  "packages/shared": new Set(["packages/loomer"]),
  "packages/config-store": new Set(["packages/shared"]),
  "packages/acp-gateway": new Set(["packages/shared"]),
  "packages/context-loom": new Set(["packages/loomer", "packages/shared"]),
  "packages/workspace-mcp": new Set(["packages/loomer", "packages/shared"]),
  "packages/ui": new Set(["packages/shared"]),
  "apps/desktop": new Set([
    "packages/loomer",
    "packages/shared",
    "packages/config-store",
    "packages/acp-gateway",
    "packages/context-loom",
    "packages/workspace-mcp",
  ]),
};

/**
 * Downward-only ratcheted baseline of legacy files participating in runtime circular SCCs.
 * Wave 6 eliminated all 6 apps/desktop runtime cycle members (24 -> 18, 0 desktop cycles).
 * Adding new members is forbidden, and any member removed from a cycle MUST be deleted from this set.
 */
export const LEGACY_RUNTIME_CYCLE_MEMBERS = new Set<string>();

/**
 * Downward-only ratcheted baseline of legacy mechanical split / override CSS files.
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
  "packages/ui/src/styles/theme/ThemeRightDevWorkbenchPart2.css",
  "packages/ui/src/styles/theme/ThemeWorkbenchPart2.css",
  "packages/ui/src/styles/theme/ThemeWorkbenchPart3.css",
]);

/**
 * Downward-only ceiling on non-test UI files directly accessing `window.veloom` (excl. `VeloomClient.ts`).
 * New UI modules must go through `useVeloomClient()` / `getVeloomClient()` / `tryGetVeloomClient()`.
 */
export const MAX_RAW_WINDOW_VELOOM_FILES = 0;

/**
 * Downward-only ceiling on non-test `../` relative imports crossing workspace package boundaries.
 * New cross-package imports must use `@veloom/shared` (and sibling `@veloom/*`) aliases.
 */
export const MAX_DEEP_RELATIVE_CROSS_PKG_IMPORTS = 0;

const PATCH_CSS_NAME_RE = /(?:Part\d+|Refined|Polish|DarkContrast)\.css$/;
const NODE_OR_ELECTRON_SPECIFIER_RE =
  /^(?:node:|electron(?:\/|$)|(?:fs|path|child_process|os|crypto|url|util|http|https|http2|net|tls|dns|dgram|stream|events|buffer|zlib|worker_threads|process|module|sqlite|vm|perf_hooks|readline|cluster|v8|inspector|assert|querystring|string_decoder|timers|tty|async_hooks|diagnostics_channel)(?:\/|$))/;

const WORKSPACE_PACKAGE_ALIAS_MAP: Record<string, { pkgPath: string; rootEntry: string }> = {
  "@loomer/core": { pkgPath: "packages/loomer", rootEntry: "src/Index" },
  "@veloom/shared": { pkgPath: "packages/shared", rootEntry: "src/Types" },
  "@veloom/config-store": { pkgPath: "packages/config-store", rootEntry: "src/Store" },
  "@veloom/acp-gateway": { pkgPath: "packages/acp-gateway", rootEntry: "src/Index" },
  "@veloom/context-loom": { pkgPath: "packages/context-loom", rootEntry: "src/lite/LoomLiteDb" },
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
        ? `${meta.pkgPath}/src/${subpath.replace(/\.(?:js|ts|tsx)$/, "")}`
        : `${meta.pkgPath}/${meta.rootEntry}`;
      for (const cand of [`${base}.ts`, `${base}.tsx`, `${base}/Index.ts`, `${base}/Index.tsx`]) {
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
const VELOOM_CLIENT_GATEWAY_FILE = "packages/ui/src/services/VeloomClient.ts";

const RAW_IPC_MAIN_METHODS = new Set([
  "handle",
  "handleOnce",
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);
const VELOOOM_GLOBAL_ROOTS = new Set(["window", "globalThis", "self"]);

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAwaitExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

function isRequireLikeCall(expr: ts.Expression): ts.StringLiteralLike | null {
  const cur = unwrapTsExpr(expr);
  if (!ts.isCallExpression(cur) || cur.arguments.length !== 1) return null;
  const arg = cur.arguments[0]!;
  if (!ts.isStringLiteralLike(arg)) return null;
  if (ts.isIdentifier(cur.expression) && cur.expression.text === "require") return arg;
  if (
    ts.isCallExpression(cur.expression) &&
    ts.isIdentifier(cur.expression.expression) &&
    cur.expression.expression.text === "createRequire"
  ) {
    return arg;
  }
  return null;
}

function isElectronLoadCall(expr: ts.Expression): boolean {
  const cur = unwrapTsExpr(expr);
  if (!ts.isCallExpression(cur) || cur.arguments.length !== 1) return false;
  const arg = cur.arguments[0]!;
  if (!ts.isStringLiteralLike(arg) || arg.text !== "electron") return false;
  if (cur.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (isRequireLikeCall(cur)) return true;
  return false;
}

function analyzeSourceFile(
  fileName: string,
  content: string
): {
  imports: Array<{ specifier: string; isTypeOnly: boolean; isStaticDecl: boolean }>;
  rawIpcHandleLines: number[];
  hasWindowVeloomAccess: boolean;
} {
  const imports: Array<{ specifier: string; isTypeOnly: boolean; isStaticDecl: boolean }> = [];
  const rawIpcHandleLines: number[] = [];
  const rawIpcLineSet = new Set<number>();
  let hasWindowVeloomAccess = false;
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2023, false, kind);

  const electronNamespaceBindings = new Set<string>(["electron"]);
  const ipcMainBindings = new Set<string>(["ipcMain"]);
  const bannedIpcMethodBindings = new Set<string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text !== "electron") continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) electronNamespaceBindings.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        electronNamespaceBindings.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const orig = el.propertyName ? el.propertyName.text : el.name.text;
          if (orig === "ipcMain") ipcMainBindings.add(el.name.text);
        }
      }
    }
  }

  const isElectronModuleExpr = (expr: ts.Expression): boolean => {
    const cur = unwrapTsExpr(expr);
    if (isElectronLoadCall(cur)) return true;
    if (ts.isIdentifier(cur)) return electronNamespaceBindings.has(cur.text);
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "default") {
      return isElectronModuleExpr(cur.expression);
    }
    return false;
  };

  const isIpcMainExpr = (expr: ts.Expression): boolean => {
    const cur = unwrapTsExpr(expr);
    if (ts.isIdentifier(cur)) return ipcMainBindings.has(cur.text);
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "ipcMain") {
      return isElectronModuleExpr(cur.expression);
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      ts.isStringLiteralLike(cur.argumentExpression) &&
      cur.argumentExpression.text === "ipcMain"
    ) {
      return isElectronModuleExpr(cur.expression);
    }
    return false;
  };

  const extractIpcMethodFromExpr = (expr: ts.Expression): string | null => {
    const cur = unwrapTsExpr(expr);
    if (ts.isPropertyAccessExpression(cur) && RAW_IPC_MAIN_METHODS.has(cur.name.text)) {
      if (isIpcMainExpr(cur.expression)) return cur.name.text;
      const owner = unwrapTsExpr(cur.expression);
      if (ts.isPropertyAccessExpression(owner) && owner.name.text === "ipc") return cur.name.text;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      ts.isStringLiteralLike(cur.argumentExpression) &&
      RAW_IPC_MAIN_METHODS.has(cur.argumentExpression.text)
    ) {
      if (isIpcMainExpr(cur.expression)) return cur.argumentExpression.text;
      const owner = unwrapTsExpr(cur.expression);
      if (ts.isPropertyAccessExpression(owner) && owner.name.text === "ipc") {
        return cur.argumentExpression.text;
      }
    }
    return null;
  };

  const propagateIpcAliases = (): boolean => {
    let changed = false;
    const bindPattern = (pattern: ts.ObjectBindingPattern, init: ts.Expression): void => {
      const fromElec = isElectronModuleExpr(init);
      const fromIpc = !fromElec && isIpcMainExpr(init);
      if (!fromElec && !fromIpc) return;
      for (const el of pattern.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const prop = el.propertyName
          ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
            ? el.propertyName.text
            : null
          : el.name.text;
        if (!prop) continue;
        if (fromElec && prop === "ipcMain" && !ipcMainBindings.has(el.name.text)) {
          ipcMainBindings.add(el.name.text);
          changed = true;
        } else if (fromIpc && RAW_IPC_MAIN_METHODS.has(prop) && !bannedIpcMethodBindings.has(el.name.text)) {
          bannedIpcMethodBindings.add(el.name.text);
          changed = true;
        }
      }
    };
    const bindId = (id: ts.Identifier, init: ts.Expression): void => {
      if (isElectronModuleExpr(init)) {
        if (!electronNamespaceBindings.has(id.text)) {
          electronNamespaceBindings.add(id.text);
          changed = true;
        }
        return;
      }
      if (isIpcMainExpr(init)) {
        if (!ipcMainBindings.has(id.text)) {
          ipcMainBindings.add(id.text);
          changed = true;
        }
        return;
      }
      if (extractIpcMethodFromExpr(init) && !bannedIpcMethodBindings.has(id.text)) {
        bannedIpcMethodBindings.add(id.text);
        changed = true;
      }
    };
    const walk = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && n.initializer) {
        if (ts.isIdentifier(n.name)) bindId(n.name, n.initializer);
        else if (ts.isObjectBindingPattern(n.name)) bindPattern(n.name, n.initializer);
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left)
      ) {
        bindId(n.left, n.right);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    return changed;
  };

  for (let pass = 0; pass < 4; pass++) {
    if (!propagateIpcAliases()) break;
  }

  const recordRawIpc = (node: ts.Node): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (!rawIpcLineSet.has(line)) {
      rawIpcLineSet.add(line);
      rawIpcHandleLines.push(line);
    }
  };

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
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly, isStaticDecl: true });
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
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly, isStaticDecl: true });
      return;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      VELOOOM_GLOBAL_ROOTS.has(node.expression.text) &&
      node.name.text === "veloom"
    ) {
      hasWindowVeloomAccess = true;
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      VELOOOM_GLOBAL_ROOTS.has(node.expression.text) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "veloom"
    ) {
      hasWindowVeloomAccess = true;
    }
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0]!)
      ) {
        imports.push({ specifier: node.arguments[0]!.text, isTypeOnly: false, isStaticDecl: false });
        return;
      }
      const reqArg = isRequireLikeCall(node);
      if (reqArg) {
        imports.push({ specifier: reqArg.text, isTypeOnly: false, isStaticDecl: false });
      }
      const callee = unwrapTsExpr(node.expression);
      if (
        (ts.isIdentifier(callee) && bannedIpcMethodBindings.has(callee.text)) ||
        extractIpcMethodFromExpr(callee) !== null
      ) {
        recordRawIpc(node);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { imports, rawIpcHandleLines, hasWindowVeloomAccess };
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

const LOOMER_FORBIDDEN_IMPORT_RE = /^(?:@veloom(?:\/|$)|electron(?:\/|$))/;
const LOOMER_FORBIDDEN_TOKENS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /@veloom\//, label: "@veloom/*" },
  { pattern: /\bsurface_states\b/, label: "surface_states" },
  { pattern: /\bBlockedProviders\b/, label: "BlockedProviders" },
  { pattern: /\bSafeTrash\b/, label: "SafeTrash" },
];

function checkLoomerPurity(repoRoot: string): ArchRuleViolation[] {
  const violations: ArchRuleViolation[] = [];
  const loomerExts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
  const loomerFiles = [
    ...walkFiles(join(repoRoot, "packages/loomer/src"), loomerExts),
    ...walkFiles(join(repoRoot, "packages/loomer/tests"), loomerExts),
  ];

  for (const file of loomerFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const content = readFileSync(file, "utf8");
    const { imports } = analyzeSourceFile(rel, content);

    for (const imp of imports) {
      if (LOOMER_FORBIDDEN_IMPORT_RE.test(imp.specifier)) {
        violations.push({
          file: rel,
          rule: "loomer-purity",
          detail: `packages/loomer/{src,tests} 严禁导入 "${imp.specifier}"（独立开源包须保持零 @veloom/* 与零 electron 依赖）`,
        });
      }
    }

    const kind = rel.endsWith(".tsx") || rel.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ES2023, false, kind);
    const scanRequire = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        LOOMER_FORBIDDEN_IMPORT_RE.test(node.arguments[0]!.text)
      ) {
        violations.push({
          file: rel,
          rule: "loomer-purity",
          detail: `packages/loomer/{src,tests} 严禁通过 require() 导入 "${node.arguments[0]!.text}"`,
        });
      }
      ts.forEachChild(node, scanRequire);
    };
    scanRequire(sf);

    for (const { pattern, label } of LOOMER_FORBIDDEN_TOKENS) {
      if (pattern.test(content)) {
        violations.push({
          file: rel,
          rule: "loomer-purity",
          detail: `packages/loomer/{src,tests} 严禁出现宿主耦合引用 "${label}"`,
        });
      }
    }
  }

  const loomerPkgPath = join(repoRoot, "packages/loomer/package.json");
  if (existsSync(loomerPkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(loomerPkgPath, "utf8")) as {
        license?: string;
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (pkg.license !== "Apache-2.0") {
        violations.push({
          file: "packages/loomer/package.json",
          rule: "loomer-purity",
          detail: `packages/loomer/package.json 的 license 必须为 "Apache-2.0"（实际: "${String(pkg.license ?? "")}"）`,
        });
      }
      const depNames = Object.keys(pkg.dependencies ?? {}).sort();
      if (depNames.length !== 1 || depNames[0] !== "zod") {
        violations.push({
          file: "packages/loomer/package.json",
          rule: "loomer-purity",
          detail: `packages/loomer/package.json 的 dependencies 必须且仅能包含 "zod"（实际: [${depNames.join(", ")}]）`,
        });
      }
      for (const field of ["optionalDependencies", "peerDependencies"] as const) {
        for (const dep of Object.keys(pkg[field] ?? {})) {
          if (LOOMER_FORBIDDEN_IMPORT_RE.test(dep)) {
            violations.push({
              file: "packages/loomer/package.json",
              rule: "loomer-purity",
              detail: `packages/loomer/package.json 的 ${field} 严禁声明 "${dep}"`,
            });
          }
        }
      }
    } catch (err) {
      violations.push({
        file: "packages/loomer/package.json",
        rule: "loomer-purity",
        detail: `无法解析 packages/loomer/package.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return violations;
}

export function checkArchRules(
  repoRoot: string,
  legacyCycleBaseline: ReadonlySet<string> = LEGACY_RUNTIME_CYCLE_MEMBERS
): ArchRulesReport {
  const violations: ArchRuleViolation[] = [];
  const tsFiles = [
    ...walkFiles(join(repoRoot, "apps"), new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"])),
    ...walkFiles(join(repoRoot, "packages"), new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"])),
  ];
  const cssFiles = walkFiles(join(repoRoot, "packages/ui/src"), new Set([".css"]));
  const existingCssRelSet = new Set<string>();

  // 1. No new mechanical *PartN/*Refined/*Polish/*DarkContrast patch CSS files + downward ratchet
  for (const file of cssFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    existingCssRelSet.add(rel);
    if (PATCH_CSS_NAME_RE.test(rel) && !LEGACY_PATCH_CSS_FILES.has(rel)) {
      violations.push({
        file: rel,
        rule: "no-new-patch-css",
        detail:
          "禁止新建 *PartN/*Refined/*Polish/*DarkContrast 补丁样式表，请改用领域 *.module.css 或组件内聚样式",
      });
    }
  }
  for (const legacyCss of LEGACY_PATCH_CSS_FILES) {
    if (!existingCssRelSet.has(legacyCss) && existsSync(join(repoRoot, "packages/ui/src"))) {
      violations.push({
        file: legacyCss,
        rule: "legacy-patch-css-stale-entry",
        detail: "该历史补丁 CSS 已移除，请同步从 LEGACY_PATCH_CSS_FILES 中删除以单向收紧基线",
      });
    }
  }

  // 2. Package dependency boundaries, UI Node/Electron isolation, runtime dependency graph, and adoption ratchets
  const runtimeGraph = new Map<string, string[]>();
  let rawWindowVeloomFiles = 0;
  let deepRelativeCrossPkgImports = 0;

  for (const file of tsFiles) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const fromPkg = packageOf(rel);
    if (!fromPkg) continue;
    const isTestOrDts = rel.endsWith(".test.ts") || rel.endsWith(".test.tsx") || rel.endsWith(".d.ts");
    // ViteConfig.ts is a build-time Node script, not browser UI runtime code
    const isUiRuntime = rel.startsWith("packages/ui/src/");
    const content = readFileSync(file, "utf8");
    const { imports, rawIpcHandleLines, hasWindowVeloomAccess } = analyzeSourceFile(rel, content);
    const runtimeDeps = new Set<string>();

    if (!isTestOrDts && isUiRuntime && rel !== VELOOM_CLIENT_GATEWAY_FILE && hasWindowVeloomAccess) {
      rawWindowVeloomFiles++;
    }

    if (rel !== SECURE_IPC_GATEWAY_FILE && rawIpcHandleLines.length > 0) {
      violations.push({
        file: rel,
        rule: "no-raw-ipc-handle",
        detail: `禁止裸调 ipcMain.handle/on/addListener 或 *.ipc.*（行 ${rawIpcHandleLines.slice(0, 5).join(", ")}），必须统一经 SecureIpc.ts 的 createScopedIpcRegistrar/registerSecureIpc 注册`,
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
        if (!isTestOrDts && imp.isStaticDecl && imp.specifier.startsWith("../")) {
          deepRelativeCrossPkgImports++;
        }
      }
      if (!imp.isTypeOnly && targetFile) {
        runtimeDeps.add(targetFile);
      }
    }

    runtimeGraph.set(rel, [...runtimeDeps].sort());
  }

  if (rawWindowVeloomFiles > MAX_RAW_WINDOW_VELOOM_FILES) {
    violations.push({
      file: "packages/ui/src",
      rule: "raw-window-veloom-ceiling",
      detail: `直接访问 window.veloom 的前端文件数（${rawWindowVeloomFiles}）超过单向收敛上限（${MAX_RAW_WINDOW_VELOOM_FILES}）；新增调用须走 VeloomClient`,
    });
  }

  if (deepRelativeCrossPkgImports > MAX_DEEP_RELATIVE_CROSS_PKG_IMPORTS) {
    violations.push({
      file: "packages/shared",
      rule: "deep-relative-cross-pkg-ceiling",
      detail: `跨包深层相对导入数（${deepRelativeCrossPkgImports}）超过单向收敛上限（${MAX_DEEP_RELATIVE_CROSS_PKG_IMPORTS}）；新增跨包导入须走 @veloom/* 别名`,
    });
  }

  // 3. Runtime circular dependency guard (Tarjan SCC baseline + downward-only ratchet)
  const sccs = findStronglyConnectedCycles(runtimeGraph);
  const activeCycleMembers = new Set<string>();
  for (const scc of sccs) {
    for (const member of scc) activeCycleMembers.add(member);
    const newMembers = scc.filter((f) => !legacyCycleBaseline.has(f));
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

  // Only enforce stale-entry ratchet when scanning a real workspace containing context-loom
  if (existsSync(join(repoRoot, "packages/context-loom/src/core"))) {
    for (const legacyMember of legacyCycleBaseline) {
      if (!activeCycleMembers.has(legacyMember)) {
        violations.push({
          file: legacyMember,
          rule: "legacy-cycle-stale-entry",
          detail: "该文件已脱离运行时循环依赖，请从 LEGACY_RUNTIME_CYCLE_MEMBERS 中移除以单向锁死解耦成果",
        });
      }
    }
  }

  // 4. Standalone @loomer/core OSS purity guard
  violations.push(...checkLoomerPurity(repoRoot));

  return {
    scannedFiles: tsFiles.length + cssFiles.length,
    runtimeSccCount: sccs.length,
    rawWindowVeloomFiles,
    deepRelativeCrossPkgImports,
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
        rawWindowVeloomFiles: report.rawWindowVeloomFiles,
        deepRelativeCrossPkgImports: report.deepRelativeCrossPkgImports,
        violations: 0,
      })
    );
  }
}
