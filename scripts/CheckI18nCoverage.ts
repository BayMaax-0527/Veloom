import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface I18nFileCount {
  file: string;
  count: number;
}

export interface I18nCoverageReport {
  scannedFiles: number;
  totalCjkStrings: number;
  filesWithCjk: number;
  stringCeiling: number;
  fileCeiling: number;
  exceeded: boolean;
  topFiles: I18nFileCount[];
}

/**
 * Downward-only AST burn-down ceilings for hardcoded user-facing CJK string literals
 * in packages/ui/src production source files.
 * Goal: monotonically ratchet both ceilings down to 0 so all UI copy flows through @veloom/shared/I18n.
 */
export const MAX_UI_CJK_STRINGS = 7573;
export const MAX_UI_CJK_FILES = 283;

const CJK_RE = /[\u4e00-\u9fff]/;
const ALLOW_COMMENT_RE = /i18n-allow-cjk\b/;
const ALLOWED_SELF_LABELS = new Set(["简体中文", "中文", "繁體中文", "简体中文 / English"]);
const CONSOLE_METHODS = new Set(["log", "warn", "error", "info", "debug", "trace"]);

function walkUiSourceFiles(dir: string, out: string[] = []): string[] {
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
      walkUiSourceFiles(full, out);
    } else {
      const ext = extname(entry.name);
      if (
        (ext === ".ts" || ext === ".tsx") &&
        !entry.name.endsWith(".test.ts") &&
        !entry.name.endsWith(".test.tsx") &&
        !entry.name.endsWith(".d.ts")
      ) {
        out.push(full);
      }
    }
  }
  return out;
}

function hasInlineExemption(lines: string[], sf: ts.SourceFile, node: ts.Node): boolean {
  const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const sameLine = lines[line] ?? "";
  if (ALLOW_COMMENT_RE.test(sameLine)) return true;
  const prevLine = line > 0 ? (lines[line - 1] ?? "") : "";
  return prevLine.trim().startsWith("//") && ALLOW_COMMENT_RE.test(prevLine);
}

function isInsideIgnoredContext(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur)) return true;
    if (ts.isTypeNode(cur)) return true;
    if (
      (ts.isNewExpression(cur) || ts.isCallExpression(cur)) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === "RegExp"
    ) {
      return true;
    }
    if (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression) &&
      ts.isIdentifier(cur.expression.expression) &&
      cur.expression.expression.text === "console" &&
      CONSOLE_METHODS.has(cur.expression.name.text)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

export function countHardcodedCjkInFile(fileName: string, content: string): number {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.ES2023, true, kind);
  const lines = content.split(/\r?\n/);
  let count = 0;

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const text = node.text.trim();
      if (
        text &&
        CJK_RE.test(text) &&
        !ALLOWED_SELF_LABELS.has(text) &&
        !hasInlineExemption(lines, sf, node)
      ) {
        count += 1;
      }
      return;
    }
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const text = node.text.trim();
      if (
        text &&
        CJK_RE.test(text) &&
        !ALLOWED_SELF_LABELS.has(text) &&
        !isInsideIgnoredContext(node) &&
        !hasInlineExemption(lines, sf, node)
      ) {
        count += 1;
      }
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return count;
}

export function checkI18nCoverage(
  repoRoot: string,
  stringCeiling: number = MAX_UI_CJK_STRINGS,
  fileCeiling: number = MAX_UI_CJK_FILES
): I18nCoverageReport {
  const files = walkUiSourceFiles(join(repoRoot, "packages/ui/src"));
  let totalCjkStrings = 0;
  const perFile: I18nFileCount[] = [];

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const count = countHardcodedCjkInFile(file, content);
    if (count > 0) {
      totalCjkStrings += count;
      perFile.push({
        file: relative(repoRoot, file).replaceAll("\\", "/"),
        count,
      });
    }
  }

  perFile.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
  return {
    scannedFiles: files.length,
    totalCjkStrings,
    filesWithCjk: perFile.length,
    stringCeiling,
    fileCeiling,
    exceeded: totalCjkStrings > stringCeiling || perFile.length > fileCeiling,
    topFiles: perFile,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const reportMode = process.argv.includes("--report");
  const report = checkI18nCoverage(repoRoot);
  if (reportMode) {
    console.log(
      JSON.stringify(
        {
          scannedFiles: report.scannedFiles,
          totalCjkStrings: report.totalCjkStrings,
          filesWithCjk: report.filesWithCjk,
          stringCeiling: report.stringCeiling,
          fileCeiling: report.fileCeiling,
          top30: report.topFiles.slice(0, 30),
        },
        null,
        2
      )
    );
  } else if (report.exceeded) {
    console.error(
      `I18n Coverage FAILED: ${report.totalCjkStrings} hardcoded CJK strings across ${report.filesWithCjk} UI files (ceilings: ${report.stringCeiling} strings / ${report.fileCeiling} files).`
    );
    for (const item of report.topFiles.slice(0, 20)) {
      console.error(`  ${item.count}\t${item.file}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        scannedFiles: report.scannedFiles,
        totalCjkStrings: report.totalCjkStrings,
        filesWithCjk: report.filesWithCjk,
        stringCeiling: report.stringCeiling,
        fileCeiling: report.fileCeiling,
        headroom: report.stringCeiling - report.totalCjkStrings,
      })
    );
  }
}
