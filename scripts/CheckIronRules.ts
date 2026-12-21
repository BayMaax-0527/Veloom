import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const MAX_CODE_FILE_LINES = 950;

export const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css"]);
const AST_SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "release", "assets", "public"]);

export interface IronRuleViolation {
  file: string;
  rule: "max-lines" | "naming" | "no-permanent-delete";
  detail: string;
}

const PERMANENT_DELETE_FN_NAMES = new Set(["rm", "rmSync", "unlink", "unlinkSync", "rmdir", "rmdirSync"]);
const CHILD_PROCESS_EXEC_NAMES = new Set([
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "spawn",
  "spawnSync",
]);
const FS_MODULE_SPECIFIER_RE = /^(?:node:)?fs(?:\/promises)?$/;
const CHILD_PROCESS_SPECIFIER_RE = /^(?:node:)?child_process$/;
const SHELL_PERMANENT_DELETE_CMD_RE = /(?:^|[;&|]\s*|\s)(?:\/bin\/)?(?:rm|unlink|rmdir)(?:\s|$)/;
const ALLOW_ATOMIC_TEMP_COMMENT = /iron-rule-3-allow:\s*(?:atomic-temp|hardlink-move)/;

function hasLineExemption(lines: string[], zeroBasedLine: number): boolean {
  const sameLine = lines[zeroBasedLine] ?? "";
  if (ALLOW_ATOMIC_TEMP_COMMENT.test(sameLine)) return true;
  const prevLine = zeroBasedLine > 0 ? (lines[zeroBasedLine - 1] ?? "") : "";
  if (prevLine.trim().startsWith("//") && ALLOW_ATOMIC_TEMP_COMMENT.test(prevLine)) return true;
  return false;
}

function extractStaticText(expr: ts.Expression): string | null {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    const parts = [expr.head.text];
    for (const span of expr.templateSpans) {
      parts.push(" _arg_ ", span.literal.text);
    }
    return parts.join("");
  }
  return null;
}

export function findPermanentDeleteViolations(relPath: string, content: string): IronRuleViolation[] {
  // Enforce Iron Rule #3 strictly on all production source files, bundled plugins, and operational scripts
  if (
    !relPath.startsWith("apps/") &&
    !relPath.startsWith("packages/") &&
    !relPath.startsWith("plugins/") &&
    !relPath.startsWith("scripts/")
  ) {
    return [];
  }
  if (relPath.endsWith(".test.ts") || relPath.endsWith(".test.tsx") || relPath.endsWith(".d.ts")) {
    return [];
  }
  const ext = extname(relPath);
  if (!AST_SCRIPT_EXTENSIONS.has(ext)) return [];

  const lines = content.split(/\r?\n/);
  const kind = ext === ".tsx" || ext === ".jsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.ES2023, false, kind);

  const bannedDirectBindings = new Map<string, string>();
  const fsNamespaceBindings = new Set<string>(["fs", "fsp", "fsPromises"]);
  const childProcessBindings = new Set<string>(["cp", "childProcess", "child_process"]);
  const directChildProcessFns = new Set<string>(CHILD_PROCESS_EXEC_NAMES);

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    if (FS_MODULE_SPECIFIER_RE.test(spec)) {
      if (clause.name) fsNamespaceBindings.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          fsNamespaceBindings.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (PERMANENT_DELETE_FN_NAMES.has(orig)) {
              bannedDirectBindings.set(el.name.text, orig);
            }
          }
        }
      }
    } else if (CHILD_PROCESS_SPECIFIER_RE.test(spec)) {
      if (clause.name) childProcessBindings.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          childProcessBindings.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (CHILD_PROCESS_EXEC_NAMES.has(orig)) {
              directChildProcessFns.add(el.name.text);
            }
          }
        }
      }
    }
  }

  for (const fn of PERMANENT_DELETE_FN_NAMES) {
    if (!bannedDirectBindings.has(fn)) bannedDirectBindings.set(fn, fn);
  }

  const reportedLines = new Set<number>();
  const violations: IronRuleViolation[] = [];

  const recordViolation = (node: ts.Node, reason: string): void => {
    const lineIdx = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    if (reportedLines.has(lineIdx) || hasLineExemption(lines, lineIdx)) return;
    reportedLines.add(lineIdx);
    violations.push({
      file: relPath,
      rule: "no-permanent-delete",
      detail: `第 ${lineIdx + 1} 行存在未获豁免的永久删除调用 [${reason}]（铁则 #3 要求使用 shell.trashItem / moveToSystemTrash）`,
    });
  };

  const isShellDeleteText = (raw: string): boolean => {
    const text = raw.trim();
    return (
      text === "rm" ||
      text === "/bin/rm" ||
      text === "unlink" ||
      text === "/bin/unlink" ||
      text === "rmdir" ||
      text === "/bin/rmdir" ||
      SHELL_PERMANENT_DELETE_CMD_RE.test(text)
    );
  };

  const inspectStringArgForShellDelete = (callNode: ts.CallExpression): void => {
    const first = callNode.arguments[0];
    if (!first) return;
    const firstText = extractStaticText(first);
    if (firstText !== null && isShellDeleteText(firstText)) {
      recordViolation(callNode, `child_process:${firstText.trim().slice(0, 32)}`);
      return;
    }
    // Also inspect `spawn("bash"|"sh"|"zsh"|"cmd"|"powershell", ["-c"|"/c", "rm -rf ..."])`
    const second = callNode.arguments[1];
    if (
      firstText !== null &&
      /(?:^|[/\\])(?:bash|sh|zsh|dash|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)$/i.test(firstText.trim()) &&
      second &&
      ts.isArrayLiteralExpression(second)
    ) {
      for (const el of second.elements) {
        if (!ts.isExpression(el)) continue;
        const argText = extractStaticText(el);
        if (argText !== null && isShellDeleteText(argText)) {
          recordViolation(callNode, `child_process:${firstText.trim()}:${argText.trim().slice(0, 24)}`);
          return;
        }
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        const mapped = bannedDirectBindings.get(expr.text);
        if (mapped) {
          recordViolation(node, expr.text === mapped ? mapped : `${expr.text}->${mapped}`);
        } else if (directChildProcessFns.has(expr.text)) {
          inspectStringArgForShellDelete(node);
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        if (PERMANENT_DELETE_FN_NAMES.has(prop)) {
          const recv = ts.isIdentifier(expr.expression) ? expr.expression.text : "";
          if (!recv || fsNamespaceBindings.has(recv) || recv.toLowerCase().includes("fs")) {
            recordViolation(node, recv ? `${recv}.${prop}` : prop);
          }
        } else if (
          CHILD_PROCESS_EXEC_NAMES.has(prop) &&
          ts.isIdentifier(expr.expression) &&
          childProcessBindings.has(expr.expression.text)
        ) {
          inspectStringArgForShellDelete(node);
        }
      } else if (
        ts.isElementAccessExpression(expr) &&
        expr.argumentExpression &&
        ts.isStringLiteralLike(expr.argumentExpression)
      ) {
        const prop = expr.argumentExpression.text;
        if (PERMANENT_DELETE_FN_NAMES.has(prop)) {
          recordViolation(node, `["${prop}"]`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

export interface IronRuleReport {
  totalFiles: number;
  maxLinesSeen: number;
  maxLinesFile: string;
  violations: IronRuleViolation[];
}

/**
 * Strip recognized dot-suffixes (.test, .d, .module, and code extension)
 * and verify the primary stem is strict PascalCase without hyphens.
 */
export function isValidCodeFileName(fileName: string): { valid: boolean; reason?: string } {
  if (fileName.includes("-")) {
    return { valid: false, reason: `文件名包含禁用字符 "-"` };
  }
  const ext = extname(fileName);
  let stem = fileName.slice(0, fileName.length - ext.length);
  for (const suffix of [".test", ".d", ".module"]) {
    if (stem.endsWith(suffix)) {
      stem = stem.slice(0, stem.length - suffix.length);
    }
  }
  if (!/^[A-Z][A-Za-z0-9]*$/.test(stem)) {
    return {
      valid: false,
      reason: `主文件名 "${stem}" 非大驼峰 PascalCase（须匹配 ^[A-Z][A-Za-z0-9]*$）`,
    };
  }
  return { valid: true };
}

export function countCodeFileLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

export function checkIronRules(repoRoot: string): IronRuleReport {
  const violations: IronRuleViolation[] = [];
  let totalFiles = 0;
  let maxLinesSeen = 0;
  let maxLinesFile = "";

  function walk(currentDir: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!CODE_EXTENSIONS.has(extname(entry.name))) continue;

      totalFiles++;
      const relPath = relative(repoRoot, fullPath).replaceAll("\\", "/");
      const content = readFileSync(fullPath, "utf8");
      const lines = countCodeFileLines(content);
      if (lines > maxLinesSeen) {
        maxLinesSeen = lines;
        maxLinesFile = relPath;
      }
      if (lines > MAX_CODE_FILE_LINES) {
        violations.push({
          file: relPath,
          rule: "max-lines",
          detail: `${lines} 行，超过上限 ${MAX_CODE_FILE_LINES} 行`,
        });
      }
      const nameCheck = isValidCodeFileName(entry.name);
      if (!nameCheck.valid) {
        violations.push({
          file: relPath,
          rule: "naming",
          detail: nameCheck.reason ?? "文件名不符合 PascalCase 铁则",
        });
      }
      violations.push(...findPermanentDeleteViolations(relPath, content));
    }
  }

  walk(repoRoot);
  return { totalFiles, maxLinesSeen, maxLinesFile, violations };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkIronRules(repoRoot);
  if (report.violations.length > 0) {
    const lineViolations = report.violations.filter((v) => v.rule === "max-lines");
    const nameViolations = report.violations.filter((v) => v.rule === "naming");
    const deleteViolations = report.violations.filter((v) => v.rule === "no-permanent-delete");
    console.error(
      `Iron Rules FAILED: ${lineViolations.length} file(s) > ${MAX_CODE_FILE_LINES} lines, ${nameViolations.length} file(s) with invalid naming, ${deleteViolations.length} permanent-delete violation(s) (total scanned: ${report.totalFiles})`
    );
    for (const v of report.violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        totalFiles: report.totalFiles,
        maxLinesSeen: report.maxLinesSeen,
        maxLinesFile: report.maxLinesFile,
        limit: MAX_CODE_FILE_LINES,
      })
    );
  }
}
