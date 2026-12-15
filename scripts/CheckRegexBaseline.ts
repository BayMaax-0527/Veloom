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
export const MAX_CJK_REGEX_BASELINE = 999;

const CJK_RE = /[\u4e00-\u9fff]/;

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
      if (
        (ext === ".ts" || ext === ".tsx") &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".test.tsx")
      ) {
        out.push(full);
      }
    }
  }
  return out;
}

function containsCjkStringExpr(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return CJK_RE.test(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    if (CJK_RE.test(node.head.text)) return true;
    return node.templateSpans.some(
      (span) => CJK_RE.test(span.literal.text) || containsCjkStringExpr(span.expression)
    );
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return containsCjkStringExpr(node.left) || containsCjkStringExpr(node.right);
  }
  if (ts.isParenthesizedExpression(node)) {
    return containsCjkStringExpr(node.expression);
  }
  return false;
}

function countCjkRegexesInFile(fileName: string, content: string): number {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2023, false, kind);
  let count = 0;

  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      if (CJK_RE.test(node.text)) count += 1;
      return;
    }
    if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "RegExp" &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      if (containsCjkStringExpr(node.arguments[0]!)) {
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
  const files = [...walkSourceFiles(join(repoRoot, "apps")), ...walkSourceFiles(join(repoRoot, "packages"))];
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
