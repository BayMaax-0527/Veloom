import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BudgetStatusSnapshot, PermissionPolicy } from "../../../packages/shared/src/Types.js";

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

/**
 * Evaluates a Shell command against Deny list (highest precedence), Allow list,
 * and finally `requireConfirmForShell`.
 */
export function evaluateShellCommandPolicy(
  command: string,
  policy: Pick<PermissionPolicy, "requireConfirmForShell" | "shellAllowPatterns" | "shellDenyPatterns">
): ShellCommandDecision {
  const clean = command.trim().replace(/\s+/g, " ");
  if (!clean) return { decision: "deny", matchedRule: "empty" };

  // Split chained sub-commands so `ls && rm -rf /` still triggers deny rules!
  const segments = clean
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);

  const denyRules = policy.shellDenyPatterns ?? [];
  for (const rule of denyRules) {
    const trimmedRule = rule.trim();
    if (!trimmedRule) continue;
    if (matchGlobPattern(clean, trimmedRule, true)) {
      return { decision: "deny", matchedRule: trimmedRule };
    }
    for (const seg of segments) {
      if (matchGlobPattern(seg, trimmedRule, true)) {
        return { decision: "deny", matchedRule: trimmedRule };
      }
    }
  }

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

export async function isPathInsideTrustedExternalDirs(
  targetPath: string,
  trustedDirs: string[] | undefined
): Promise<boolean> {
  const dirs = (trustedDirs ?? []).map((d) => d.trim()).filter(Boolean);
  if (dirs.length === 0 || !targetPath.trim()) return false;

  const resolvedTarget = await realpath(resolve(targetPath)).catch(() => resolve(targetPath));
  for (const dir of dirs) {
    const resolvedDir = await realpath(resolve(dir)).catch(() => resolve(dir));
    const rel = relative(resolvedDir, resolvedTarget);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      return true;
    }
  }
  return false;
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
  if (!clean || /[\r\n\0\s;&|`$<>()]/.test(clean)) {
    return { ok: false, error: "命令格式无效" };
  }
  if (!isAbsolute(clean) && (clean.includes("/") || clean.includes("\\") || !SAFE_BIN_NAME_RE.test(clean))) {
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

function isContainedPath(target: string, root: string): boolean {
  const rel = relative(root, target);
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

export function isBlockedSensitiveHostPath(params: {
  realTargetPath: string;
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
}): { blocked: boolean; reason?: string } {
  const target = resolve(params.realTargetPath);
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
    if (isContainedPath(target, resolve(dir))) {
      return { blocked: true, reason: `受保护凭据目录（${basename(dir)}）` };
    }
  }
  if (params.dataDir) {
    const resolvedData = resolve(params.dataDir);
    const allowedSub = (params.allowedDataSubdirs ?? []).some((sub) => isContainedPath(target, resolve(sub)));
    if (isContainedPath(target, resolvedData) && !allowedSub) {
      return { blocked: true, reason: "Veloom 内部数据目录" };
    }
  }
  const mergedPatterns = Array.from(new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(params.protectedFilePatterns ?? [])]));
  const prot = isProtectedSensitiveFile(target, mergedPatterns);
  if (prot.protected) {
    return { blocked: true, reason: `受保护敏感文件规则（${prot.matchedRule}）` };
  }
  return { blocked: false };
}
