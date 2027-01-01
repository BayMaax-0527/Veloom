import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface RegexFileCount {
  file: string;
  count: number;
}

export interface RegexBaselineReport {
  scannedFiles: number;
  totalCjkRegexes: number;
  ceiling: number;
  exceeded: boolean;
  topFiles: RegexFileCount[];
}

/**
 * Frozen burn-down ceiling for CJK natural-language heuristic regexes across
 * apps/ and packages/ production source files.
 * Goal: monotonically ratchet this number downward as structured prompts/models replace regex heuristics.
 */
export const MAX_CJK_REGEX_BASELINE = 55;

const CJK_RE = /[\u4e00-\u9fff]/;
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

function decodeUnicodeEscapes(raw: string): string {
  return raw
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function hasCjk(raw: string): boolean {
  return CJK_RE.test(raw) || CJK_RE.test(decodeUnicodeEscapes(raw));
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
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
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else {
      const ext = extname(entry.name);
      if (SOURCE_EXTS.has(ext) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) {
        out.push(full);
      }
    }
  }
  return out;
}

function containsCjkStringExpr(node: ts.Expression, constAliases: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node)) {
    return constAliases.has(node.text);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return hasCjk(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    if (hasCjk(node.head.text)) return true;
    return node.templateSpans.some(
      (span) => hasCjk(span.literal.text) || containsCjkStringExpr(span.expression, constAliases)
    );
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return containsCjkStringExpr(node.left, constAliases) || containsCjkStringExpr(node.right, constAliases);
  }
  if (ts.isParenthesizedExpression(node)) {
    return containsCjkStringExpr(node.expression, constAliases);
  }
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "join" &&
    ts.isArrayLiteralExpression(node.expression.expression)
  ) {
    return node.expression.expression.elements.some(
      (el) => ts.isExpression(el) && containsCjkStringExpr(el, constAliases)
    );
  }
  return false;
}

function countCjkRegexesInFile(fileName: string, content: string): number {
  const kind = fileName.endsWith(".tsx") || fileName.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2023, false, kind);
  const cjkConstAliases = new Set<string>();
  const collectAliases = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      containsCjkStringExpr(node.initializer, cjkConstAliases)
    ) {
      cjkConstAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sf);

  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      if (hasCjk(node.text)) count += 1;
      return;
    }
    if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "RegExp" &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      if (containsCjkStringExpr(node.arguments[0]!, cjkConstAliases)) {
        count += 1;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return count;
}

export function checkRegexBaseline(
  repoRoot: string,
  ceiling: number = MAX_CJK_REGEX_BASELINE
): RegexBaselineReport {
  const files = [
    ...walkSourceFiles(join(repoRoot, "apps")),
    ...walkSourceFiles(join(repoRoot, "packages")),
    ...walkSourceFiles(join(repoRoot, "plugins")),
  ];
  let total = 0;
  const perFile: RegexFileCount[] = [];

  for (const file of files) {
    const rel = relative(repoRoot, file).replaceAll("\\", "/");
    const count = countCjkRegexesInFile(rel, readFileSync(file, "utf8"));
    if (count > 0) {
      total += count;
      perFile.push({ file: rel, count });
    }
  }

  perFile.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
  return {
    scannedFiles: files.length,
    totalCjkRegexes: total,
    ceiling,
    exceeded: total > ceiling,
    topFiles: perFile.slice(0, 10),
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const showReport = process.argv.includes("--report");
  const report = checkRegexBaseline(repoRoot);
  if (report.exceeded) {
    console.error(
      `Regex Burn-Down Guard FAILED: ${report.totalCjkRegexes} CJK regex(es) exceed ceiling ${report.ceiling}`
    );
    for (const item of report.topFiles) {
      console.error(`  ${String(item.count).padStart(4)}  ${item.file}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        scannedFiles: report.scannedFiles,
        totalCjkRegexes: report.totalCjkRegexes,
        ceiling: report.ceiling,
        headroom: report.ceiling - report.totalCjkRegexes,
        ...(showReport ? { topFiles: report.topFiles } : {}),
      })
    );
  }
}
