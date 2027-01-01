import { basename, resolve } from "node:path";
import {
  canonicalizeHostPath,
  DEFAULT_SENSITIVE_PATTERNS,
  isBlockedSensitiveHostPath,
  isContainedPath,
  isProtectedSensitiveFile,
  matchGlobPattern,
} from "./SensitivePathRules.js";
import type { PermissionPolicy } from "./Types.js";

export type ShellCommandDecision = {
  decision: "deny" | "allow" | "ask";
  matchedRule?: string;
};

export interface ShellPolicyEvalContext {
  projectRoot?: string | null;
  cwd?: string | null;
  dataDir?: string | null;
}

const FILE_CONTENT_READ_COMMANDS = new Set(
  "cat head tail less more sed awk strings base64 xxd hexdump od nl tac rev cut grep rg type get-content gc".split(
    " "
  )
);

const AUTO_ALLOW_BLOCKED_WRAPPERS = new Set("env command builtin exec nohup nice timeout".split(" "));

const DANGEROUS_GIT_EXACT_FLAGS = new Set(
  (
    "--output -o --ext-diff --textconv --no-index -c --config-env --git-dir --work-tree " +
    "--exec-path --namespace --super-prefix --exec --upload-pack --receive-pack --paginate --pager"
  ).split(" ")
);

const DANGEROUS_GIT_PREFIX_FLAGS = (
  "--output= -o= --config-env= --git-dir= --work-tree= --exec-path= " +
  "--namespace= --super-prefix= --exec= --upload-pack= --receive-pack= --pager="
).split(" ");

const SENSITIVE_HOST_TOKEN_RE =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|Keychains|api-providers\.json|mail-accounts\.json|mcp-tokens\.json|web-search\.json|calendar-feeds\.json|preferences\.json|veloom\.sqlite|mcp\.json)(?:[\\/]|$)/i;

function extractBalancedDollarParen(command: string): string[] {
  const results: string[] = [];
  for (let i = 0; i < command.length - 1; i += 1) {
    if (command[i] === "$" && command[i + 1] === "(") {
      let depth = 1;
      let inSingle = false;
      let inDouble = false;
      let escaped = false;
      let j = i + 2;
      for (; j < command.length && depth > 0; j += 1) {
        const ch = command[j]!;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\" && !inSingle) {
          escaped = true;
          continue;
        }
        if (ch === "'" && !inDouble) {
          inSingle = !inSingle;
          continue;
        }
        if (ch === '"' && !inSingle) {
          inDouble = !inDouble;
          continue;
        }
        if (!inSingle && !inDouble) {
          if (ch === "(") depth += 1;
          else if (ch === ")") depth -= 1;
        }
      }
      if (depth === 0) {
        const inner = command.slice(i + 2, j - 1).trim();
        const isArithmetic = command[i + 2] === "(" && inner.endsWith(")");
        if (inner && !isArithmetic) {
          results.push(inner);
        } else if (isArithmetic) {
          results.push(inner.slice(1, -1).trim());
        }
      }
    }
  }
  return results;
}

function extractBalancedParens(command: string): string[] {
  const results: string[] = [];
  for (let i = 0; i < command.length; i += 1) {
    if (command[i] !== "(") continue;
    const prev = i > 0 ? command[i - 1]! : "";
    if (prev === "$") continue;
    if (i > 0 && !/[\s;|&<>=(]/.test(prev)) continue;
    let depth = 1;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let j = i + 1;
    for (; j < command.length && depth > 0; j += 1) {
      const ch = command[j]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
      }
    }
    if (depth === 0) {
      const inner = command.slice(i + 1, j - 1).trim();
      if (inner) results.push(inner);
    }
  }
  return results;
}

function normalizeShellSegmentVariants(segment: string): string[] {
  const variants = new Set<string>([segment]);
  let rest = segment.trim();
  while (rest) {
    const braceStart = rest.match(/^\{\s+/);
    if (braceStart) {
      rest = rest
        .slice(braceStart[0].length)
        .replace(/\s*\}$/, "")
        .trim();
      if (rest) variants.add(rest);
      continue;
    }
    const trimmedBraceEnd = rest.replace(/\s+\}$/, "").trim();
    if (trimmedBraceEnd !== rest && trimmedBraceEnd) {
      rest = trimmedBraceEnd;
      variants.add(rest);
      continue;
    }
    const assign = rest.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/);
    if (assign) {
      rest = rest.slice(assign[0].length).trim();
      if (rest) variants.add(rest);
      continue;
    }
    const envWithArgFlag = rest.match(
      /^env\s+(?:(?:-[uCS]|--unset|--chdir)\s+(?:"[^"]*"|'[^']*'|[^\s]+)\s+|(?:-[A-Za-z0-9-]+|--[A-Za-z0-9-]+(?:=[^\s]+)?)\s+|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*/
    );
    if (envWithArgFlag && envWithArgFlag[0].length > 0 && /^env\s+/.test(rest)) {
      rest = rest.slice(envWithArgFlag[0].length).trim();
      if (rest) variants.add(rest);
      continue;
    }
    const niceOrTimeout = rest.match(
      /^(?:nice\s+(?:-n\s+-?\d+\s+|-\d+\s+)?|timeout\s+(?:-[A-Za-z0-9-]+\s+(?:[^\s]+\s+)?)*\d+[smhd]?\s+|time\s+(?:-[a-z]\s+)*)/
    );
    if (niceOrTimeout && niceOrTimeout[0].length > 0) {
      rest = rest.slice(niceOrTimeout[0].length).trim();
      if (rest) variants.add(rest);
      continue;
    }
    const wrapper = rest.match(
      /^(?:command|builtin|exec|nohup|eval|xargs(?:\s+-[A-Za-z0-9]+)*|arch(?:\s+-[A-Za-z0-9_]+)*)\s+(?:-[A-Za-z0-9-]+\s+)*/
    );
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trim();
      if (rest) variants.add(rest);
      continue;
    }
    const shC = rest.match(
      /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+["']?([\s\S]+?)["']?$/i
    );
    if (shC?.[1]?.trim()) {
      rest = shC[1].trim();
      variants.add(rest);
      continue;
    }
    break;
  }
  const spaceIdx = rest.search(/\s/);
  const head = spaceIdx >= 0 ? rest.slice(0, spaceIdx) : rest;
  const tail = spaceIdx >= 0 ? rest.slice(spaceIdx) : "";
  // Normalize ANSI-C `$'...'` and shell quote fragments (`$'sudo'` -> `sudo`)
  const stripShellQuotes = (s: string) => s.replace(/\$'([^']*)'/g, "$1").replace(/["'\\]/g, "");
  const unquotedHead = stripShellQuotes(head);
  const unquotedTail = stripShellQuotes(tail);
  if (unquotedHead) {
    variants.add(`${unquotedHead}${tail}`);
    variants.add(`${unquotedHead}${unquotedTail}`);
    const baseHead = basename(unquotedHead);
    if (baseHead && baseHead !== unquotedHead) {
      variants.add(`${baseHead}${tail}`);
      variants.add(`${baseHead}${unquotedTail}`);
    }
  }
  return [...variants];
}

function splitShellSegments(
  command: string,
  depth = 0
): {
  segments: string[];
  hasSubshellOrRedirect: boolean;
} {
  const segments: string[] = [];
  let hasSubshellOrRedirect = false;
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    const trimmed = current.trim().replace(/\s+/g, " ");
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";
    const prev = i > 0 ? command[i - 1]! : "";

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle) {
      // Command substitution $(...) or backticks `...` (active even inside double quotes)
      if ((ch === "$" && next === "(") || ch === "`") {
        hasSubshellOrRedirect = true;
      }
    }

    if (!inSingle && !inDouble) {
      // Process substitution <(...), >(...), or zsh =(...)
      if (
        ((ch === "<" || ch === ">") && next === "(") ||
        (ch === "=" && next === "(" && (i === 0 || /[\s;|&(]/.test(prev)))
      ) {
        hasSubshellOrRedirect = true;
      }
      if (ch === "(" || ch === ")") {
        hasSubshellOrRedirect = true;
      }
      // Input/output redirection and heredoc (<, <<, >, >>, >|, &>)
      if (ch === ">" || ch === "<") {
        hasSubshellOrRedirect = true;
      }
      // Line breaks always separate shell commands
      if (ch === "\n" || ch === "\r") {
        pushCurrent();
        continue;
      }
      // Chained operators: &&, ||, ;, |, and standalone background &
      if (ch === ";") {
        pushCurrent();
        continue;
      }
      if (ch === "|" && next === "|") {
        pushCurrent();
        i += 1;
        continue;
      }
      if (ch === "|") {
        pushCurrent();
        continue;
      }
      if (ch === "&" && next === "&") {
        pushCurrent();
        i += 1;
        continue;
      }
      if (ch === "&" && next === ">") {
        hasSubshellOrRedirect = true;
        current += ch;
        continue;
      }
      if (ch === "&" && prev !== ">" && prev !== "<") {
        pushCurrent();
        continue;
      }
    }
    current += ch;
  }
  pushCurrent();

  // Recursively extract embedded command/process substitutions and leading/nested subshells
  if (hasSubshellOrRedirect && depth < 6) {
    for (const inner of extractBalancedDollarParen(command)) {
      if (inner) segments.push(...splitShellSegments(inner, depth + 1).segments);
    }
    for (const inner of extractBalancedParens(command)) {
      if (inner) segments.push(...splitShellSegments(inner, depth + 1).segments);
    }
    for (const match of command.matchAll(/`([^`]+)`/g)) {
      const inner = match[1]?.trim();
      if (inner) segments.push(...splitShellSegments(inner, depth + 1).segments);
    }
  }

  return { segments, hasSubshellOrRedirect };
}

function hasUnquotedVariableExpansion(segment: string): boolean {
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === "$") return true;
  }
  return false;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;
  const push = () => {
    if (hasToken || current.length > 0) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      push();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  push();
  return tokens;
}

function isDangerousGitAutoAllowArgs(args: readonly string[]): boolean {
  let seenSubcommand = false;
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (
      DANGEROUS_GIT_EXACT_FLAGS.has(lower) ||
      DANGEROUS_GIT_PREFIX_FLAGS.some((prefix) => lower.startsWith(prefix)) ||
      arg === "-C" ||
      (arg.length > 2 && (arg.startsWith("-C") || arg.startsWith("-c")))
    ) {
      return true;
    }
    if (!seenSubcommand && arg === "-p") return true;
    if (!seenSubcommand && !arg.startsWith("-")) seenSubcommand = true;
  }
  return false;
}

function isUnsafeAutoAllowPathToken(
  token: string,
  mergedSensitivePatterns: string[],
  isFileReader: boolean,
  isFlagToken: boolean,
  context?: ShellPolicyEvalContext
): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("~")) return true;
  if (/^(?:\/|\\|[A-Za-z]:)/.test(trimmed)) return true;
  if (trimmed === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return true;
  if (SENSITIVE_HOST_TOKEN_RE.test(trimmed)) return true;
  if (isProtectedSensitiveFile(trimmed, mergedSensitivePatterns).protected) return true;

  if (isFileReader && !isFlagToken) {
    if (/[*?[\]]/.test(trimmed)) return true;
    const normalized = trimmed.replaceAll("\\", "/");
    if (normalized.split("/").some((seg) => seg.startsWith(".") && seg !== ".")) {
      return true;
    }
  }

  if (context?.projectRoot && !isFlagToken) {
    const baseDir = context.cwd || context.projectRoot;
    const realRoot = canonicalizeHostPath(context.projectRoot);
    const candidate = canonicalizeHostPath(resolve(baseDir, trimmed));
    if (!isContainedPath(candidate, realRoot)) return true;
    const hostCheck = isBlockedSensitiveHostPath({
      realTargetPath: candidate,
      dataDir: context.dataDir,
      protectedFilePatterns: mergedSensitivePatterns,
    });
    if (hostCheck.blocked) return true;
  }

  return false;
}

// Only distinguishes search terms and filenames from desktop automation code.
// This does not grant permission or exempt any path from the normal policy.
export function isPlainFileInspection(command: string): boolean {
  const { segments, hasSubshellOrRedirect } = splitShellSegments(command);
  return (
    !hasSubshellOrRedirect &&
    segments.length > 0 &&
    segments.every((segment) => {
      if (hasUnquotedVariableExpansion(segment)) return false;
      const [program, ...args] = tokenizeShellSegment(segment);
      if (
        !program ||
        !/^(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail|nl|cut|wc|ls|stat|grep|egrep|fgrep|rg)$/.test(program)
      )
        return false;
      return !args.some((arg) => arg === "--pre" || arg.startsWith("--pre="));
    })
  );
}

export function isShellSegmentSafeForAutoAllow(
  segment: string,
  protectedFilePatterns?: string[],
  context?: ShellPolicyEvalContext
): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{") || trimmed.endsWith("}")) return false;
  if (hasUnquotedVariableExpansion(trimmed)) return false;

  const tokens = tokenizeShellSegment(trimmed);
  if (tokens.length === 0) return false;
  const cmdToken = tokens[0]!;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmdToken)) return false;
  if (/^(?:~|\/|\\|[A-Za-z]:)/.test(cmdToken) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cmdToken)) {
    return false;
  }
  const cmdBase = basename(cmdToken.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  if (!cmdBase || AUTO_ALLOW_BLOCKED_WRAPPERS.has(cmdBase)) return false;

  const args = tokens.slice(1);
  if (cmdBase === "git" && isDangerousGitAutoAllowArgs(args)) {
    return false;
  }

  const mergedSensitivePatterns = Array.from(
    new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(protectedFilePatterns ?? [])])
  );
  const isFileReader = FILE_CONTENT_READ_COMMANDS.has(cmdBase);
  let pastDoubleDash = false;

  for (const arg of args) {
    if (arg === "--" && !pastDoubleDash) {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && arg.startsWith("-") && arg.length > 1) {
      const eqIdx = arg.indexOf("=");
      const tail =
        eqIdx > 0 && eqIdx < arg.length - 1
          ? arg.slice(eqIdx + 1)
          : (!arg.startsWith("--") && arg.length > 2) || /[/\\~]|\.\./.test(arg)
            ? arg.slice(2)
            : "";
      if (tail && isUnsafeAutoAllowPathToken(tail, mergedSensitivePatterns, isFileReader, false, context)) {
        return false;
      }
      continue;
    }
    if (isUnsafeAutoAllowPathToken(arg, mergedSensitivePatterns, isFileReader, false, context)) {
      return false;
    }
  }
  return true;
}

function matchesSemanticShellDenyRule(segment: string, rule: string): boolean {
  const ruleLower = rule.trim().toLowerCase().replace(/\s+/g, " ");
  const tokens = tokenizeShellSegment(segment);
  if (tokens.length === 0) return false;
  const cmdBase = basename(tokens[0]!.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  const args = tokens.slice(1);
  if (cmdBase === "rm" && (/^rm\s+-rf\s+\/\*?$/.test(ruleLower) || /^rm\s+-rf\s+~\*?$/.test(ruleLower))) {
    let hasRec = false;
    let hasForce = false;
    let pastDd = false;
    const targets: string[] = [];
    for (const a of args) {
      if (a === "--" && !pastDd) {
        pastDd = true;
        continue;
      }
      if (!pastDd && a.startsWith("--")) {
        if (a === "--recursive") hasRec = true;
        else if (a === "--force") hasForce = true;
      } else if (!pastDd && a.startsWith("-") && a.length > 1) {
        if (/[rR]/.test(a)) hasRec = true;
        if (a.includes("f")) hasForce = true;
      } else targets.push(a);
    }
    if (!hasRec || !hasForce) return false;
    const isHome = ruleLower.includes("~");
    return targets.some((t) =>
      isHome
        ? t.startsWith("~") || t === "$HOME" || t.startsWith("$HOME/") || /^\$\{HOME\}/.test(t)
        : t.startsWith("/")
    );
  }
  if (cmdBase === "dd" && /^dd\s+if=\*$/.test(ruleLower)) {
    return args.some((a) => /^if=/i.test(a) || /^of=\/dev\//i.test(a));
  }
  if (
    cmdBase === "git" &&
    (/^git\s+push\s+--force\*?$/.test(ruleLower) || /^git\s+push\s+-f\*?$/.test(ruleLower))
  ) {
    let subIdx = -1;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (
        a === "-C" ||
        a === "-c" ||
        a === "--git-dir" ||
        a === "--work-tree" ||
        a === "--namespace" ||
        a === "--config-env" ||
        a === "--exec-path" ||
        a === "--super-prefix"
      ) {
        i += 1;
        continue;
      }
      if (a.startsWith("-")) continue;
      subIdx = i;
      break;
    }
    if (subIdx < 0 || args[subIdx]!.toLowerCase() !== "push") return false;
    let pastDd = false;
    for (const a of args.slice(subIdx + 1)) {
      if (a === "--" && !pastDd) {
        pastDd = true;
        continue;
      }
      if (!pastDd && a.startsWith("--")) {
        if (
          a === "--force" ||
          a === "--force-with-lease" ||
          a.startsWith("--force-with-lease=") ||
          a === "--force-if-includes"
        )
          return true;
      } else if (!pastDd && a.startsWith("-") && a.length > 1) {
        if (a.includes("f")) return true;
      } else if (a.startsWith("+") && a.length > 1) return true;
    }
  }
  return false;
}

/**
 * Evaluates a Shell command against Deny list (highest precedence), Allow list,
 * and finally `requireConfirmForShell`.
 */
export function evaluateShellCommandPolicy(
  command: string,
  policy: Pick<PermissionPolicy, "requireConfirmForShell" | "shellAllowPatterns" | "shellDenyPatterns"> &
    Partial<Pick<PermissionPolicy, "protectedFilePatterns">>,
  context?: ShellPolicyEvalContext
): ShellCommandDecision {
  const raw = command.trim();
  if (!raw) return { decision: "deny", matchedRule: "empty" };
  const clean = raw.replace(/\s+/g, " ");

  // Split chained sub-commands including newlines, background `&`, and nested substitutions
  const { segments, hasSubshellOrRedirect } = splitShellSegments(raw);

  const denyRules = policy.shellDenyPatterns ?? [];
  for (const rule of denyRules) {
    const trimmedRule = rule.trim();
    if (!trimmedRule) continue;
    if (matchGlobPattern(clean, trimmedRule, true)) {
      return { decision: "deny", matchedRule: trimmedRule };
    }
    for (const seg of segments) {
      for (const variant of normalizeShellSegmentVariants(seg)) {
        if (
          matchGlobPattern(variant, trimmedRule, true) ||
          matchesSemanticShellDenyRule(variant, trimmedRule)
        ) {
          return { decision: "deny", matchedRule: trimmedRule };
        }
      }
    }
  }

  // Never auto-allow commands containing subshells, backticks, process substitution, or redirection
  if (!hasSubshellOrRedirect) {
    // Allowlist only auto-approves when EVERY chained segment matches an allow rule AND passes strict safety checks
    const allowRules = policy.shellAllowPatterns ?? [];
    if (allowRules.length > 0 && segments.length > 0) {
      const allAllowed = segments.every(
        (seg) =>
          isShellSegmentSafeForAutoAllow(seg, policy.protectedFilePatterns, context) &&
          allowRules.some((rule) => {
            const trimmedRule = rule.trim();
            return trimmedRule.length > 0 && matchGlobPattern(seg, trimmedRule, true);
          })
      );
      if (allAllowed) {
        const firstMatch = allowRules.find((r) => r.trim() && matchGlobPattern(segments[0], r.trim(), true));
        return { decision: "allow", matchedRule: firstMatch?.trim() };
      }
    }
  }

  return { decision: policy.requireConfirmForShell ? "ask" : "allow" };
}
