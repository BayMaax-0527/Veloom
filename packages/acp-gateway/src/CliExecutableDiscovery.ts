import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { CliAuthStatusResult, CliOverrideConfig, ProviderInfo } from "../../shared/src/Types.js";
import type { AppBundleBinPaths } from "./CliAgentCatalog.js";

/**
 * Extracts a comparable numeric version tuple from CLI version banners such as
 * "opencode v2.5.1", "1.19.6", or "2026.12.10-beta.1".
 */
function parseSemverTuple(raw?: string | null): number[] | null {
  if (!raw) return null;
  const match = /(?:^|[^0-9.])v?(\d+(?:\.\d+){1,3})(?=$|[^0-9.])/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const parts = match[1].split(".").map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

export function compareSemverish(a?: string | null, b?: string | null): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa && !pb) return 0;
  if (pa && !pb) return 1;
  if (!pa && pb) return -1;
  const len = Math.max(pa!.length, pb!.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa![i] ?? 0;
    const vb = pb![i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveAppBundleCandidates(
  appBundleBinPaths?: AppBundleBinPaths,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (!appBundleBinPaths) return [];
  const list =
    platform === "darwin"
      ? appBundleBinPaths.darwin
      : platform === "win32"
        ? appBundleBinPaths.win32
        : appBundleBinPaths.linux;
  if (!Array.isArray(list) || list.length === 0) return [];
  return list.map(expandHomePath).filter((p) => isAbsolute(p));
}

export async function findAllCandidateExecutables(params: {
  command: string;
  env: NodeJS.ProcessEnv;
  extraDirs: string[];
  defaultBinDirs: string[];
  appBundleBinPaths?: AppBundleBinPaths;
  checkExecutable: (targetPath: string) => Promise<string | null>;
}): Promise<string[]> {
  const { command, env, extraDirs, defaultBinDirs, appBundleBinPaths, checkExecutable } = params;
  const clean = command.trim();
  if (!clean) return [];
  if (clean.includes("/") || clean.includes("\\")) {
    const direct = await checkExecutable(expandHomePath(clean));
    return direct ? [direct] : [];
  }

  const pathVal =
    env.PATH ??
    (process.platform === "win32"
      ? (Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "")
      : "");
  const pathDirs = pathVal
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => Boolean(d) && isAbsolute(d));
  const safeExtraDirs = extraDirs.map((d) => d?.trim() ?? "").filter((d) => Boolean(d) && isAbsolute(d));
  const candidateDirs = Array.from(new Set([...pathDirs, ...safeExtraDirs, ...defaultBinDirs]));

  const rawTargets: string[] = [
    ...candidateDirs.map((dir) => join(dir, clean)),
    ...resolveAppBundleCandidates(appBundleBinPaths),
  ];

  const found: string[] = [];
  const seenCanonical = new Set<string>();
  for (const target of rawTargets) {
    const okPath = await checkExecutable(target);
    if (!okPath) continue;
    const canonical = await realpath(okPath).catch(() => okPath);
    if (seenCanonical.has(canonical)) continue;
    seenCanonical.add(canonical);
    found.push(okPath);
  }
  return found;
}

export async function resolveBestExecutable(params: {
  command: string;
  versionArgs: string[];
  env: NodeJS.ProcessEnv;
  extraDirs: string[];
  defaultBinDirs: string[];
  appBundleBinPaths?: AppBundleBinPaths;
  checkExecutable: (targetPath: string) => Promise<string | null>;
  readVersion: (executable: string, versionArgs: string[], env: NodeJS.ProcessEnv) => Promise<string>;
}): Promise<{ path: string | null; version: string | null }> {
  const candidates = await findAllCandidateExecutables(params);
  if (candidates.length === 0) return { path: null, version: null };
  if (candidates.length === 1) {
    const version = await params.readVersion(candidates[0], params.versionArgs, params.env);
    return { path: candidates[0], version };
  }

  const probed = await Promise.all(
    candidates.map(async (path, index) => ({
      path,
      index,
      version: await params.readVersion(path, params.versionArgs, params.env),
    }))
  );

  // Pick the highest SemVer candidate (e.g. OpenCode.app v2.5.1 beats stale PATH npm 1.19.6);
  // break ties by original candidate search priority.
  probed.sort((a, b) => {
    const cmp = compareSemverish(b.version, a.version);
    if (cmp !== 0) return cmp;
    return a.index - b.index;
  });

  return { path: probed[0].path, version: probed[0].version };
}

function providerPriorityScore(
  provider: ProviderInfo,
  cliOverrides?: Record<string, CliOverrideConfig>
): number {
  const ov = cliOverrides?.[provider.id];
  let score = 0;
  if (ov?.cliPath?.trim()) score += 1000;
  if (ov?.addedByUser) score += 200;
  if (provider.catalogSource === "curated") score += 100;
  if (provider.ready) score += 20;
  if (!provider.hidden) score += 10;
  return score;
}

/**
 * Ensures two discovered providers resolving to the exact same canonical executable
 * (e.g. `opencode` and a legacy alias `opencode-v2` sharing `/.../opencode`) never
 * surface as duplicate installed entries.
 */
export async function deduplicateProvidersByRealpath(
  providers: ProviderInfo[],
  cliOverrides?: Record<string, CliOverrideConfig>
): Promise<ProviderInfo[]> {
  const canonicalByIdx = await Promise.all(
    providers.map(async (p) => {
      if (!p.cliInstalled || !p.cliPath) return null;
      return realpath(p.cliPath).catch(() => p.cliPath!);
    })
  );

  const winnerByCanonical = new Map<string, number>();
  for (let i = 0; i < providers.length; i += 1) {
    const canonical = canonicalByIdx[i];
    if (!canonical) continue;
    const prevIdx = winnerByCanonical.get(canonical);
    if (prevIdx === undefined) {
      winnerByCanonical.set(canonical, i);
      continue;
    }
    const prevScore = providerPriorityScore(providers[prevIdx], cliOverrides);
    const currScore = providerPriorityScore(providers[i], cliOverrides);
    if (currScore > prevScore) {
      winnerByCanonical.set(canonical, i);
    }
  }

  return providers.filter((p, idx) => {
    const canonical = canonicalByIdx[idx];
    if (!canonical) return true;
    const winnerIdx = winnerByCanonical.get(canonical);
    if (winnerIdx === idx) return true;
    // Keep explicitly user-pinned overrides with distinct custom paths, drop duplicate auto-discovered aliases
    return Boolean(cliOverrides?.[p.id]?.cliPath?.trim());
  });
}

export async function runCliAuthStatusProbe(params: {
  provider: Pick<ProviderInfo, "id" | "cliPath" | "cliInstalled">;
  env: NodeJS.ProcessEnv;
  forceRefresh: boolean;
  checkedAt: string;
  runCliSafe: (
    executable: string,
    args: string[],
    timeoutMs: number,
    env: NodeJS.ProcessEnv
  ) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
  stripAnsiAndSpinner: (raw: string) => string;
}): Promise<{ result: CliAuthStatusResult; cacheable: boolean }> {
  const { provider, env, forceRefresh, checkedAt, runCliSafe, stripAnsiAndSpinner } = params;
  const cliPath = provider.cliPath!;

  if (provider.id === "codex") {
    const res = await runCliSafe(cliPath, ["login", "status"], 5000, env);
    const out = stripAnsiAndSpinner(`${res.stdout}\n${res.stderr}`).trim();
    const firstLine =
      out
        .split(/\r?\n/)
        .find((l) => l.trim().length > 0)
        ?.trim() || null;
    if (/logged\s+in|authenticated/i.test(out) && !/not\s+logged\s+in|unauthenticated/i.test(out)) {
      return {
        cacheable: true,
        result: { providerId: provider.id, authStatus: "authenticated", detail: firstLine, checkedAt },
      };
    }
    if (
      /not\s+logged\s+in|unauthenticated|login\s+required/i.test(out) ||
      (!res.ok && res.exitCode !== null)
    ) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "needs_login",
          detail: firstLine || "尚未登录 Codex 账号",
          checkedAt,
        },
      };
    }
    return {
      cacheable: true,
      result: { providerId: provider.id, authStatus: "unknown", detail: firstLine, checkedAt },
    };
  }

  if (provider.id === "antigravity") {
    // Only invoke remote `agy models` check on explicit forceRefresh (e.g. "检测登录状态"),
    // keeping passive startup / list detection instant and offline-safe.
    if (!forceRefresh) {
      return {
        cacheable: false,
        result: { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt },
      };
    }
    const res = await runCliSafe(cliPath, ["models"], 8000, env);
    const out = stripAnsiAndSpinner(`${res.stdout}\n${res.stderr}`).trim();
    const modelLines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[a-z0-9][a-z0-9._-]{2,}\s+\S/i.test(l) && !/^Fetching/i.test(l));
    if (modelLines.length > 0) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "authenticated",
          detail: `已授权 · 可用 ${modelLines.length} 个官方模型`,
          checkedAt,
        },
      };
    }
    if (/not\s+logged|unauthenticat|sign\s+in|login|unauthorized|401/i.test(out)) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "needs_login",
          detail: "需要登录 Antigravity 账号",
          checkedAt,
        },
      };
    }
    return {
      cacheable: true,
      result: { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt },
    };
  }

  if (provider.id === "claude") {
    const res = await runCliSafe(cliPath, ["auth", "status"], 5000, env);
    const out = stripAnsiAndSpinner(`${res.stdout}\n${res.stderr}`).trim();
    if (
      /"loggedIn"\s*:\s*true|logged\s+in|authenticated/i.test(out) &&
      !/"loggedIn"\s*:\s*false|not\s+logged/i.test(out)
    ) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "authenticated",
          detail: "已登录 Claude 账号",
          checkedAt,
        },
      };
    }
    if (/"loggedIn"\s*:\s*false|not\s+logged|unauthenticated/i.test(out)) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "needs_login",
          detail: "需要登录 Claude 账号",
          checkedAt,
        },
      };
    }
    return {
      cacheable: true,
      result: { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt },
    };
  }

  if (provider.id === "copilot") {
    const res = await runCliSafe(cliPath, ["auth", "status"], 5000, env);
    const out = stripAnsiAndSpinner(`${res.stdout}\n${res.stderr}`).trim();
    if (/logged\s+in|authenticated/i.test(out) && !/not\s+logged|unauthenticated/i.test(out)) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "authenticated",
          detail: "已登录 GitHub Copilot",
          checkedAt,
        },
      };
    }
    if (/not\s+logged|unauthenticated|please\s+login/i.test(out)) {
      return {
        cacheable: true,
        result: {
          providerId: provider.id,
          authStatus: "needs_login",
          detail: "需要登录 GitHub 账号",
          checkedAt,
        },
      };
    }
    return {
      cacheable: true,
      result: { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt },
    };
  }

  if (provider.id === "opencode") {
    const result = await probeOpenCodeAuthStatus({
      cliPath,
      env,
      checkedAt,
      runCliSafe,
      stripAnsiAndSpinner,
    });
    return { cacheable: true, result };
  }

  return {
    cacheable: true,
    result: { providerId: provider.id, authStatus: "unknown", detail: null, checkedAt },
  };
}

export async function probeOpenCodeAuthStatus(params: {
  cliPath: string;
  env: NodeJS.ProcessEnv;
  checkedAt: string;
  runCliSafe: (
    executable: string,
    args: string[],
    timeoutMs: number,
    env: NodeJS.ProcessEnv
  ) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
  stripAnsiAndSpinner: (raw: string) => string;
}): Promise<CliAuthStatusResult> {
  const { cliPath, env, checkedAt, runCliSafe, stripAnsiAndSpinner } = params;
  const res = await runCliSafe(cliPath, ["auth", "list"], 5000, env);
  const out = stripAnsiAndSpinner(`${res.stdout}\n${res.stderr}`).trim();

  if (/database is not empty and has no session table/i.test(out)) {
    return {
      providerId: "opencode",
      authStatus: "unknown",
      detail: "检测到 OpenCode 数据库版本冲突（旧版 v1 CLI 无法读取 v2 数据库），建议切换或升级至 v2 CLI",
      checkedAt,
    };
  }

  const lines = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(?:credentials?|provider\s+type|─+|━+|═+|┌|└|│)/i.test(l));

  const storedLines = lines.filter(
    (l) =>
      /\b(?:stored|oauth|api|key|token|configured|connected|env)\b/i.test(l) &&
      !/\b(?:no\s+credentials?|0\s+credentials?|none\s+configured|not\s+logged|unauthenticated)\b/i.test(l)
  );

  if (res.ok && storedLines.length > 0) {
    const summary = storedLines
      .slice(0, 2)
      .map((l) => l.split(/\s{2,}/)[0]?.trim() || l)
      .join(" / ");
    return {
      providerId: "opencode",
      authStatus: "authenticated",
      detail: `已登录 OpenCode（${summary}${storedLines.length > 2 ? ` 等 ${storedLines.length} 项` : ""}）`,
      checkedAt,
    };
  }

  if (
    res.ok &&
    (lines.length === 0 ||
      /\b(?:no\s+credentials?|0\s+credentials?|none\s+configured|not\s+logged)\b/i.test(out))
  ) {
    return {
      providerId: "opencode",
      authStatus: "needs_login",
      detail: "尚未配置 OpenCode 运营商授权，可在内置终端运行 opencode auth login",
      checkedAt,
    };
  }

  const firstErr = lines.at(-1)?.slice(0, 140) || null;
  return {
    providerId: "opencode",
    authStatus: "unknown",
    detail: firstErr,
    checkedAt,
  };
}
