import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_CODE_FILE_LINES = 950;

export const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
]);

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "release",
  "assets",
  "public",
]);

export interface IronRuleViolation {
  file: string;
  rule: "max-lines" | "naming" | "no-permanent-delete";
  detail: string;
}

const PERMANENT_DELETE_CALL_RE = /(?:\bfs\s*\.\s*|\b)(?:rm|rmSync|unlink|unlinkSync)\s*\(/;
const ALLOW_ATOMIC_TEMP_COMMENT = /iron-rule-3-allow:\s*(?:atomic-temp|hardlink-move)/;

export function findPermanentDeleteViolations(relPath: string, content: string): IronRuleViolation[] {
  // Enforce Iron Rule #3 strictly on all production source files and operational scripts
  if (!relPath.startsWith("apps/") && !relPath.startsWith("packages/") && !relPath.startsWith("scripts/")) return [];
  if (relPath.endsWith(".test.ts") || relPath.endsWith(".test.tsx") || relPath.endsWith(".d.ts")) return [];
  const violations: IronRuleViolation[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    if (ALLOW_ATOMIC_TEMP_COMMENT.test(line)) continue;
    if (PERMANENT_DELETE_CALL_RE.test(line)) {
      violations.push({
        file: relPath,
        rule: "no-permanent-delete",
        detail: `第 ${i + 1} 行存在未获豁免的永久删除调用（铁则 #3 要求使用 shell.trashItem / moveToSystemTrash）`,
      });
    }
  }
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

const isMainEntry =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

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
