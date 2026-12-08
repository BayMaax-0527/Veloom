import { realpath } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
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
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..")) {
      return true;
    }
  }
  return false;
}

export function isBackgroundPausedByBudget(snapshot: BudgetStatusSnapshot): boolean {
  return Boolean(snapshot.pauseBackgroundOnLimit && (snapshot.dailyExceeded || snapshot.monthlyExceeded));
}
