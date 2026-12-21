import { realpath } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BudgetStatusSnapshot, PermissionPolicy } from "./Types.js";

/**
 * Linear-time glob matcher supporting `*` and `?` without regex ReDoS risk.
 */
export function matchGlobPattern(input: string, pattern: string, caseInsensitive = false): boolean {
  const s = caseInsensitive ? input.toLowerCase() : input;
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

export type ShellCommandDecision = {
  decision: "deny" | "allow" | "ask";
  matchedRule?: string;
};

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
    const wrapper = rest.match(/^(?:command|builtin|exec|nohup)\s+(?:-[A-Za-z0-9-]+\s+)*/);
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trim();
      if (rest) variants.add(rest);
      continue;
    }
    break;
  }
  const spaceIdx = rest.search(/\s/);
  const head = spaceIdx >= 0 ? rest.slice(0, spaceIdx) : rest;
  const tail = spaceIdx >= 0 ? rest.slice(spaceIdx) : "";
  const unquotedHead = head.replace(/["'\\]/g, "");
  const unquotedTail = tail.replace(/["'\\]/g, "");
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
      // Output redirection / heredoc (>, >>, >|, &>, <<)
      if (ch === ">" || (ch === "<" && next === "<")) {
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

/**
 * Evaluates a Shell command against Deny list (highest precedence), Allow list,
 * and finally `requireConfirmForShell`.
 */
export function evaluateShellCommandPolicy(
  command: string,
  policy: Pick<PermissionPolicy, "requireConfirmForShell" | "shellAllowPatterns" | "shellDenyPatterns">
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
        if (matchGlobPattern(variant, trimmedRule, true)) {
          return { decision: "deny", matchedRule: trimmedRule };
        }
      }
    }
  }

  // Never auto-allow commands containing subshells, backticks, process substitution, or redirection
  if (!hasSubshellOrRedirect) {
    // Allowlist only auto-approves when EVERY chained segment matches an allow rule
    const allowRules = policy.shellAllowPatterns ?? [];
    if (allowRules.length > 0 && segments.length > 0) {
      const allAllowed = segments.every((seg) =>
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

export function isProtectedSensitiveFile(
  filePath: string,
  patterns: string[] | undefined
): { protected: boolean; matchedRule?: string } {
  const list = patterns ?? [];
  if (list.length === 0 || !filePath.trim()) return { protected: false };
  const normalized = filePath.replaceAll("\\", "/");
  const base = basename(normalized);
  const segments = normalized.split("/").filter(Boolean);

  for (const raw of list) {
    const rule = raw.trim();
    if (!rule) continue;
    if (
      matchGlobPattern(base, rule, true) ||
      matchGlobPattern(normalized, rule, true) ||
      segments.some((seg) => matchGlobPattern(seg, rule, true))
    ) {
      return { protected: true, matchedRule: rule };
    }
  }
  return { protected: false };
}

async function canonicalizeHostPathAsync(rawPath: string): Promise<string> {
  const resolved = resolve(rawPath);
  try {
    return await realpath(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = resolve(current, "..");
      if (parent === current) return resolved;
      tail.unshift(basename(current));
      current = parent;
      try {
        const realAncestor = await realpath(current);
        return join(realAncestor, ...tail);
      } catch {
        // continue walking upward
      }
    }
  }
}

export async function resolveTrustedExternalPath(
  targetPath: string,
  trustedDirs: string[] | undefined,
  baseDir?: string
): Promise<string | null> {
  const dirs = (trustedDirs ?? []).map((d) => d.trim()).filter(Boolean);
  if (dirs.length === 0 || !targetPath.trim()) return null;

  const candidate = baseDir && !isAbsolute(targetPath) ? resolve(baseDir, targetPath) : resolve(targetPath);
  const resolvedTarget = await canonicalizeHostPathAsync(candidate);
  for (const dir of dirs) {
    const resolvedDir = await canonicalizeHostPathAsync(resolve(dir));
    if (isContainedPath(resolvedTarget, resolvedDir)) {
      return resolvedTarget;
    }
  }
  return null;
}

export async function isPathInsideTrustedExternalDirs(
  targetPath: string,
  trustedDirs: string[] | undefined,
  baseDir?: string
): Promise<boolean> {
  return (await resolveTrustedExternalPath(targetPath, trustedDirs, baseDir)) !== null;
}

export function isBackgroundPausedByBudget(snapshot: BudgetStatusSnapshot): boolean {
  return Boolean(snapshot.pauseBackgroundOnLimit && (snapshot.dailyExceeded || snapshot.monthlyExceeded));
}

const BLOCKED_PROBE_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "dash",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "osascript",
  "open",
  "xdg-open",
  "sudo",
  "su",
  "doas",
  "env",
  "xargs",
  "curl",
  "wget",
  "rm",
  "dd",
  "chmod",
  "chown",
  "kill",
  "pkill",
  "eval",
]);

const SAFE_PROBE_ARG_RE = /^(--?(?:version|v|V|help|h)|-version|version|help|info|status)$/;
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._@+-]+$/;

export function validateCliProbeRequest(
  command: string,
  versionArgs?: string[]
): { ok: true; command: string; versionArgs: string[] } | { ok: false; error: string } {
  const clean = (command ?? "").trim();
  const abs = isAbsolute(clean);
  if (!clean || /[\r\n\0;&|`$<>()]/.test(clean) || (!abs && /\s/.test(clean))) {
    return { ok: false, error: "命令格式无效" };
  }
  if (!abs && (clean.includes("/") || clean.includes("\\") || !SAFE_BIN_NAME_RE.test(clean))) {
    return { ok: false, error: "探测命令仅允许可执行文件名或绝对路径" };
  }
  const base = basename(clean).toLowerCase();
  if (!SAFE_BIN_NAME_RE.test(base) || BLOCKED_PROBE_BINARIES.has(base)) {
    return { ok: false, error: `不允许探测系统脚本解释器或危险命令：${base}` };
  }
  const rawArgs = Array.isArray(versionArgs) && versionArgs.length > 0 ? versionArgs : ["--version"];
  if (rawArgs.length > 3) {
    return { ok: false, error: "版本探测参数数量过多" };
  }
  const safeArgs: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== "string") return { ok: false, error: "版本探测参数格式无效" };
    const trimmed = arg.trim();
    if (!SAFE_PROBE_ARG_RE.test(trimmed)) {
      return { ok: false, error: `不允许的版本探测参数：${trimmed}` };
    }
    safeArgs.push(trimmed);
  }
  return { ok: true, command: clean, versionArgs: safeArgs };
}

export function validateElectronFetchUrl(input: Parameters<typeof fetch>[0]): string {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : typeof input === "object" && input && "url" in input
          ? String(input.url)
          : "";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`无效的网络请求 URL：${raw.slice(0, 120)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`安全策略已阻止非 HTTP(S) 协议请求：${parsed.protocol}`);
  }
  return parsed.toString();
}

export function isContainedPath(target: string, root: string): boolean {
  const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
  const normTarget = caseInsensitive ? target.toLowerCase() : target;
  const normRoot = caseInsensitive ? root.toLowerCase() : root;
  const rel = relative(normRoot, normTarget);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

const DEFAULT_SENSITIVE_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
];

function canonicalizeHostPath(rawPath: string): string {
  const resolved = resolve(rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = resolve(current, "..");
      if (parent === current) return resolved;
      tail.unshift(basename(current));
      current = parent;
      try {
        const realAncestor = realpathSync(current);
        return join(realAncestor, ...tail);
      } catch {
        // continue walking upward
      }
    }
  }
}

export function isBlockedSensitiveHostPath(params: {
  realTargetPath: string;
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
}): { blocked: boolean; reason?: string } {
  const target = canonicalizeHostPath(params.realTargetPath);
  const home = homedir();
  const sensitiveDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".config", "gh"),
    join(home, "Library", "Keychains"),
  ];
  for (const dir of sensitiveDirs) {
    if (isContainedPath(target, canonicalizeHostPath(dir))) {
      return { blocked: true, reason: `受保护凭据目录（${basename(dir)}）` };
    }
  }
  if (params.dataDir) {
    const resolvedData = canonicalizeHostPath(params.dataDir);
    const allowedSub = (params.allowedDataSubdirs ?? []).some((sub) =>
      isContainedPath(target, canonicalizeHostPath(sub))
    );
    if (isContainedPath(target, resolvedData) && !allowedSub) {
      return { blocked: true, reason: "Veloom 内部数据目录" };
    }
  }
  const mergedPatterns = Array.from(
    new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(params.protectedFilePatterns ?? [])])
  );
  const prot = isProtectedSensitiveFile(target, mergedPatterns);
  if (prot.protected) {
    return { blocked: true, reason: `受保护敏感文件规则（${prot.matchedRule}）` };
  }
  return { blocked: false };
}
