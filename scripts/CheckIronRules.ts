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
const UNIX_PERMANENT_DELETE_CMD_RE =
  /(?:^|[;&|]\s*|\s)(?:\/(?:usr\/(?:local\/)?)?bin\/)?(?:rm|unlink|rmdir|shred)(?:\s|$)/;
const UNIX_FIND_DELETE_CMD_RE = /(?:^|[;&|]\s*|\s)(?:\/(?:usr\/)?bin\/)?find\b[^\n;&|]*\s-delete(?:\s|$)/;
const WINDOWS_PERMANENT_DELETE_CMD_RE =
  /(?:^|[;&|\r\n]\s*|\bcmd(?:\.exe)?\s+\/[ck]\s+["']?|\s-(?:command|c)\s+["']?)(?:del|erase|rd|rmdir|remove-item|ri)(?:\.exe)?(?:\s|$)/i;
const DIRECT_DELETE_BIN_RE =
  /^(?:(?:\/(?:usr\/(?:local\/)?)?bin\/)?(?:rm|unlink|rmdir|shred)|(?:del|erase|rd|rmdir|remove-item|ri)(?:\.exe)?)$/i;
const ALLOW_ATOMIC_TEMP_COMMENT = /iron-rule-3-allow:\s*(?:atomic-temp|hardlink-move|secret-wipe)/;

/**
 * Audited allowlist of production files permitted to use inline `// iron-rule-3-allow:`
 * strictly for internal atomic temp staging, POSIX hardlink-move cleanup, or secret key wiping.
 * Arbitrary files cannot self-exempt without an explicit audited allowlist update.
 */
export const AUDITED_IRON_RULE_3_EXEMPT_FILES: ReadonlySet<string> = new Set([
  "apps/desktop/src/CliAgentInstaller.ts",
  "apps/desktop/src/OfficeDocumentTools.ts",
  "apps/desktop/src/OfficePreview.ts",
  "apps/desktop/src/OfficeProcessRunner.ts",
  "apps/desktop/src/PluginIconCache.ts",
  "apps/desktop/src/PortableRuntimeInstaller.ts",
  "apps/desktop/src/PortableRuntimeService.ts",
  "apps/desktop/src/SafeArchiveExtract.ts",
  "apps/desktop/src/ScannedPdfFallback.ts",
  "apps/desktop/src/ScheduledMcp.ts",
  "apps/desktop/src/SpeechAudioFile.ts",
  "apps/desktop/src/SpeechInstaller.ts",
  "packages/config-store/src/StorePlugins.ts",
  "packages/shared/src/DocumentOffice.ts",
  "packages/shared/src/OfficeXmlHelpers.ts",
  "packages/shared/src/ProjectFiles.ts",
  "packages/shared/src/StateFiles.ts",
  "packages/workspace-mcp/src/OfficeWriteApproval.ts",
  "scripts/PackageSigningHelpers.ts",
]);

function hasLineExemptionComment(lines: string[], zeroBasedLine: number): boolean {
  const sameLine = lines[zeroBasedLine] ?? "";
  if (ALLOW_ATOMIC_TEMP_COMMENT.test(sameLine)) return true;
  const prevLine = zeroBasedLine > 0 ? (lines[zeroBasedLine - 1] ?? "") : "";
  if (prevLine.trim().startsWith("//") && ALLOW_ATOMIC_TEMP_COMMENT.test(prevLine)) return true;
  return false;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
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

function isModuleLoadCall(expr: ts.Expression, specRe: RegExp): boolean {
  const cur = unwrapExpression(expr);
  if (!ts.isCallExpression(cur) || cur.arguments.length !== 1) return false;
  const arg = cur.arguments[0]!;
  if (!ts.isStringLiteralLike(arg) || !specRe.test(arg.text)) return false;
  if (cur.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isIdentifier(cur.expression) && cur.expression.text === "require") return true;
  if (
    ts.isCallExpression(cur.expression) &&
    ts.isIdentifier(cur.expression.expression) &&
    cur.expression.expression.text === "createRequire"
  ) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(cur.expression) &&
    ts.isIdentifier(cur.expression.expression) &&
    cur.expression.expression.text === "process" &&
    cur.expression.name.text === "getBuiltinModule"
  ) {
    return true;
  }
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

export function findPermanentDeleteViolations(
  relPath: string,
  content: string,
  options?: { allowedExemptFiles?: ReadonlySet<string> }
): IronRuleViolation[] {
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
            if (orig === "promises") {
              fsNamespaceBindings.add(el.name.text);
            } else if (PERMANENT_DELETE_FN_NAMES.has(orig)) {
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

  const isFsModuleExpr = (expr: ts.Expression): boolean => {
    const cur = unwrapExpression(expr);
    if (isModuleLoadCall(cur, FS_MODULE_SPECIFIER_RE)) return true;
    if (ts.isIdentifier(cur)) return fsNamespaceBindings.has(cur.text);
    if (ts.isPropertyAccessExpression(cur)) {
      const prop = cur.name.text;
      if ((prop === "promises" || prop === "default") && isFsModuleExpr(cur.expression)) return true;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      ts.isStringLiteralLike(cur.argumentExpression)
    ) {
      const prop = cur.argumentExpression.text;
      if ((prop === "promises" || prop === "default") && isFsModuleExpr(cur.expression)) return true;
    }
    return false;
  };

  const isChildProcessModuleExpr = (expr: ts.Expression): boolean => {
    const cur = unwrapExpression(expr);
    if (isModuleLoadCall(cur, CHILD_PROCESS_SPECIFIER_RE)) return true;
    if (ts.isIdentifier(cur)) return childProcessBindings.has(cur.text);
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "default") {
      return isChildProcessModuleExpr(cur.expression);
    }
    return false;
  };

  const extractFsDeleteMember = (expr: ts.Expression): string | null => {
    const cur = unwrapExpression(expr);
    if (ts.isPropertyAccessExpression(cur) && PERMANENT_DELETE_FN_NAMES.has(cur.name.text)) {
      if (isFsModuleExpr(cur.expression)) return cur.name.text;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      ts.isStringLiteralLike(cur.argumentExpression) &&
      PERMANENT_DELETE_FN_NAMES.has(cur.argumentExpression.text) &&
      isFsModuleExpr(cur.expression)
    ) {
      return cur.argumentExpression.text;
    }
    return null;
  };

  const extractChildProcessMember = (expr: ts.Expression): string | null => {
    const cur = unwrapExpression(expr);
    if (ts.isPropertyAccessExpression(cur) && CHILD_PROCESS_EXEC_NAMES.has(cur.name.text)) {
      if (isChildProcessModuleExpr(cur.expression)) return cur.name.text;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      ts.isStringLiteralLike(cur.argumentExpression) &&
      CHILD_PROCESS_EXEC_NAMES.has(cur.argumentExpression.text) &&
      isChildProcessModuleExpr(cur.expression)
    ) {
      return cur.argumentExpression.text;
    }
    return null;
  };

  // Fixed-point propagation of fs / fs.promises / child_process aliases, require(), and dynamic import()
  const collectAliases = (): boolean => {
    let changed = false;
    const bindObjectPattern = (pattern: ts.ObjectBindingPattern, init: ts.Expression): void => {
      const fromFs = isFsModuleExpr(init);
      const fromCp = !fromFs && isChildProcessModuleExpr(init);
      if (!fromFs && !fromCp) return;
      for (const el of pattern.elements) {
        if (!ts.isIdentifier(el.name)) continue;
        const propName = el.propertyName
          ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
            ? el.propertyName.text
            : null
          : el.name.text;
        if (!propName) continue;
        if (fromFs) {
          if (propName === "promises" && !fsNamespaceBindings.has(el.name.text)) {
            fsNamespaceBindings.add(el.name.text);
            changed = true;
          } else if (PERMANENT_DELETE_FN_NAMES.has(propName) && !bannedDirectBindings.has(el.name.text)) {
            bannedDirectBindings.set(el.name.text, propName);
            changed = true;
          }
        } else if (fromCp && CHILD_PROCESS_EXEC_NAMES.has(propName)) {
          if (!directChildProcessFns.has(el.name.text)) {
            directChildProcessFns.add(el.name.text);
            changed = true;
          }
        }
      }
    };

    const bindName = (name: ts.Identifier, init: ts.Expression): void => {
      if (isFsModuleExpr(init)) {
        if (!fsNamespaceBindings.has(name.text)) {
          fsNamespaceBindings.add(name.text);
          changed = true;
        }
        return;
      }
      const fsMember = extractFsDeleteMember(init);
      if (fsMember && !bannedDirectBindings.has(name.text)) {
        bannedDirectBindings.set(name.text, fsMember);
        changed = true;
        return;
      }
      if (isChildProcessModuleExpr(init)) {
        if (!childProcessBindings.has(name.text)) {
          childProcessBindings.add(name.text);
          changed = true;
        }
        return;
      }
      const cpMember = extractChildProcessMember(init);
      if (cpMember && !directChildProcessFns.has(name.text)) {
        directChildProcessFns.add(name.text);
        changed = true;
      }
    };

    const walkAliases = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) bindName(node.name, node.initializer);
        else if (ts.isObjectBindingPattern(node.name)) bindObjectPattern(node.name, node.initializer);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        bindName(node.left, node.right);
      }
      ts.forEachChild(node, walkAliases);
    };
    walkAliases(sf);
    return changed;
  };

  for (let pass = 0; pass < 4; pass++) {
    if (!collectAliases()) break;
  }

  const reportedLines = new Set<number>();
  const violations: IronRuleViolation[] = [];
  const allowedExemptFiles = options?.allowedExemptFiles;

  const recordViolation = (node: ts.Node, reason: string): void => {
    const lineIdx = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
    if (reportedLines.has(lineIdx)) return;
    const hasComment = hasLineExemptionComment(lines, lineIdx);
    if (hasComment) {
      if (!allowedExemptFiles || allowedExemptFiles.has(relPath)) return;
      reportedLines.add(lineIdx);
      violations.push({
        file: relPath,
        rule: "no-permanent-delete",
        detail: `第 ${lineIdx + 1} 行使用了未受审的 iron-rule-3-allow 豁免注释 [${reason}]（文件未列入 AUDITED_IRON_RULE_3_EXEMPT_FILES 受审白名单）`,
      });
      return;
    }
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
      DIRECT_DELETE_BIN_RE.test(text) ||
      UNIX_PERMANENT_DELETE_CMD_RE.test(text) ||
      UNIX_FIND_DELETE_CMD_RE.test(text) ||
      WINDOWS_PERMANENT_DELETE_CMD_RE.test(text)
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
    const second = callNode.arguments[1];
    if (firstText !== null && second && ts.isArrayLiteralExpression(second)) {
      const trimmedFirst = firstText.trim();
      const staticArgs: string[] = [];
      for (const el of second.elements) {
        if (!ts.isExpression(el)) continue;
        const argText = extractStaticText(el);
        if (argText !== null) staticArgs.push(argText);
      }
      // Catch `execFile("find", [dir, "-delete"])`
      if (/(?:^|[/\\])find$/i.test(trimmedFirst) && staticArgs.some((arg) => arg.trim() === "-delete")) {
        recordViolation(callNode, `child_process:${trimmedFirst}:-delete`);
        return;
      }
      // Also inspect `options.input` strings on shell `execFileSync`/`spawnSync` calls
      for (const candidate of [callNode.arguments[1], callNode.arguments[2]]) {
        if (!candidate || !ts.isObjectLiteralExpression(candidate)) continue;
        for (const prop of candidate.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : "";
          if (propName !== "input") continue;
          const inputText = extractStaticText(prop.initializer);
          if (inputText && isShellDeleteText(inputText)) {
            recordViolation(callNode, `child_process:stdin:${inputText.trim().slice(0, 24)}`);
            return;
          }
        }
      }
      // Also inspect `spawn("bash"|"sh"|"zsh"|"cmd"|"powershell"|"pwsh", ["-c"|"/c"|"-Command", "..."])`
      if (/(?:^|[/\\])(?:bash|sh|zsh|dash|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)$/i.test(trimmedFirst)) {
        for (const argText of staticArgs) {
          if (isShellDeleteText(argText)) {
            recordViolation(callNode, `child_process:${trimmedFirst}:${argText.trim().slice(0, 24)}`);
            return;
          }
        }
        const joinedArgs = staticArgs.join(" ");
        if (joinedArgs && isShellDeleteText(joinedArgs)) {
          recordViolation(callNode, `child_process:${trimmedFirst}:${joinedArgs.trim().slice(0, 24)}`);
          return;
        }
      }
    } else if (firstText !== null && second && ts.isObjectLiteralExpression(second)) {
      for (const prop of second.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName = ts.isIdentifier(prop.name)
          ? prop.name.text
          : ts.isStringLiteral(prop.name)
            ? prop.name.text
            : "";
        if (propName !== "input") continue;
        const inputText = extractStaticText(prop.initializer);
        if (inputText && isShellDeleteText(inputText)) {
          recordViolation(callNode, `child_process:stdin:${inputText.trim().slice(0, 24)}`);
          return;
        }
      }
    }
  };

  const isPermanentDeleteRef = (expr: ts.Expression): string | null => {
    const cur = unwrapExpression(expr);
    if (ts.isIdentifier(cur)) return bannedDirectBindings.get(cur.text) ?? null;
    return extractFsDeleteMember(cur);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = unwrapExpression(node.expression);
      if (ts.isIdentifier(expr)) {
        const mapped = bannedDirectBindings.get(expr.text);
        if (mapped) {
          recordViolation(node, expr.text === mapped ? mapped : `${expr.text}->${mapped}`);
        } else if (expr.text === "promisify" && node.arguments.length >= 1) {
          const ref = isPermanentDeleteRef(node.arguments[0]!);
          if (ref) recordViolation(node, `promisify(${ref})`);
        } else if (directChildProcessFns.has(expr.text)) {
          inspectStringArgForShellDelete(node);
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        if (prop === "apply" && ts.isIdentifier(expr.expression) && expr.expression.text === "Reflect") {
          const target = node.arguments[0];
          const ref = target ? isPermanentDeleteRef(target) : null;
          if (ref) recordViolation(node, `Reflect.apply(${ref})`);
        } else if (prop === "call" || prop === "apply") {
          const ref = isPermanentDeleteRef(expr.expression);
          if (ref) recordViolation(node, `${ref}.${prop}`);
        } else if (PERMANENT_DELETE_FN_NAMES.has(prop)) {
          const recv = ts.isIdentifier(expr.expression) ? expr.expression.text : "";
          if (isFsModuleExpr(expr.expression) || (recv && recv.toLowerCase().includes("fs"))) {
            recordViolation(node, recv ? `${recv}.${prop}` : `fs.${prop}`);
          }
        } else if (CHILD_PROCESS_EXEC_NAMES.has(prop) && isChildProcessModuleExpr(expr.expression)) {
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
        } else if (CHILD_PROCESS_EXEC_NAMES.has(prop) && isChildProcessModuleExpr(expr.expression)) {
          inspectStringArgForShellDelete(node);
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

export function checkIronRules(
  repoRoot: string,
  allowedExemptFiles: ReadonlySet<string> = AUDITED_IRON_RULE_3_EXEMPT_FILES
): IronRuleReport {
  const violations: IronRuleViolation[] = [];
  let totalFiles = 0;
  let maxLinesSeen = 0;
  let maxLinesFile = "";

  const activeExemptFiles = new Set<string>();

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
      if (allowedExemptFiles.has(relPath) && ALLOW_ATOMIC_TEMP_COMMENT.test(content)) {
        activeExemptFiles.add(relPath);
      }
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
      violations.push(...findPermanentDeleteViolations(relPath, content, { allowedExemptFiles }));
    }
  }

  walk(repoRoot);
  if (totalFiles >= 50) {
    for (const exemptFile of allowedExemptFiles) {
      if (!activeExemptFiles.has(exemptFile)) {
        violations.push({
          file: exemptFile,
          rule: "no-permanent-delete",
          detail:
            "AUDITED_IRON_RULE_3_EXEMPT_FILES 中的豁免条目已失效（未包含有效 iron-rule-3-allow 注释），请移除以单向收紧基线",
        });
      }
    }
  }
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
