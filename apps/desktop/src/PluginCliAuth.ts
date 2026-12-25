import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { promisify } from "node:util";
import { createPlatformAdapter, platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  resolveSafeSpawnCommand,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import { expandSearchBinDirs } from "../../../packages/acp-gateway/src/Index.js";
import type { PluginCliAuthProbeSpec } from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);

export function buildSenseCliEnv(
  extraSearchDirs: string[] = [],
  options?: { platform?: NodeJS.Platform; baseEnv?: NodeJS.ProcessEnv }
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const baseEnv = options?.baseEnv ?? process.env;
  const adapter =
    platform === process.platform && baseEnv === process.env
      ? platformAdapter
      : createPlatformAdapter(platform, baseEnv);
  const unixDefaults =
    platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
  const expandedExtra =
    platform === "win32"
      ? extraSearchDirs.flatMap((raw) => {
          const clean = raw?.trim();
          return clean
            ? [win32Path.join(clean, "node_modules", ".bin"), win32Path.join(clean, "bin"), clean]
            : [];
        })
      : expandSearchBinDirs(extraSearchDirs);
  const mergedPath = joinUniquePathDirs(
    [...expandedExtra, ...adapter.extraSystemBinDirs(), ...unixDefaults, readEnvPath(baseEnv, platform)],
    platform
  );
  const env = mergeProcessEnv(baseEnv, {}, platform);
  setSingleEnvPath(env, mergedPath, platform);
  return env;
}

export type GenericCliExec = (
  command: string,
  args: string[],
  signal?: AbortSignal
) => Promise<{ stdout: string; stderr: string }>;

export function createDefaultCliExec(extraSearchDirs: string[] = []): GenericCliExec {
  const env = buildSenseCliEnv(extraSearchDirs);
  return async (command, args, signal) => {
    const launch = resolveSafeSpawnCommand(command, args, env);
    const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
      env,
      signal,
      timeout: 45_000,
      maxBuffer: 6 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  };
}

export const defaultCliExec: GenericCliExec = createDefaultCliExec();

export function getByDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath || !dotPath.trim() || obj == null || typeof obj !== "object") return undefined;
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function unwrapStandardEnvelope(parsed: unknown): { payload: unknown; metaNextToken: string } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { payload: parsed, metaNextToken: "" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.success === false || rec.ok === false || (rec.outcome && rec.outcome !== "success")) {
    throw new Error(typeof rec.error === "string" && rec.error ? rec.error : "CLI 返回失败或结果不完整");
  }
  const metaNext = getByDotPath(rec, "meta.pagination.next_token");
  const metaNextToken = typeof metaNext === "string" && metaNext.trim() ? metaNext.trim() : "";
  return { payload: rec.data ?? rec.result ?? rec, metaNextToken };
}

export function pickFirstString(obj: Record<string, unknown>, paths: Array<string | undefined>): string {
  for (const rawPath of paths) {
    if (!rawPath) continue;
    for (const p of rawPath
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const val = p.includes(".") ? getByDotPath(obj, p) : obj[p];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (typeof val === "number" && Number.isFinite(val)) return String(val);
    }
  }
  return "";
}

function sanitizeArgValue(raw: string): string {
  return raw.replace(/[\0\r\n]+/g, "").trim();
}

function sanitizeUntrustedOptionValue(raw: string, label: string): string {
  const cleaned = sanitizeArgValue(raw);
  if (cleaned.startsWith("-")) {
    throw new Error(`安全拦截：远程 ${label} 不允许以 '-' 开头`);
  }
  return cleaned;
}

/**
 * Safely materialize declarative `argsTemplate` without shell interpolation.
 * Automatically drops optional flag+value pairs (like `--cursor {{cursor}}` or `--profile {{setting.defaultProfile}}`)
 * whenever their template variable resolves to empty.
 */
export function buildDeclarativeSenseArgv(
  template: string[],
  vars: {
    fromIso?: string;
    untilIso?: string;
    cursor?: string;
    page?: number;
    itemId?: string;
    profile?: string;
    query?: string;
    settings?: Record<string, string>;
  }
): string[] {
  const settings = vars.settings ?? {};
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const raw = template[i]!;
    const resolveVar = (key: string): string => {
      if (key === "fromIso") return sanitizeArgValue(vars.fromIso ?? "");
      if (key === "untilIso") return sanitizeArgValue(vars.untilIso ?? "");
      if (key === "cursor") return sanitizeUntrustedOptionValue(vars.cursor ?? "", "cursor");
      if (key === "page") return vars.page != null ? String(vars.page) : "";
      if (key === "itemId") return sanitizeUntrustedOptionValue(vars.itemId ?? "", "itemId");
      if (key === "profile") return sanitizeUntrustedOptionValue(vars.profile ?? "", "profile");
      if (key === "query") return sanitizeUntrustedOptionValue(vars.query ?? "", "query");
      if (key.startsWith("setting.")) {
        const sk = key.slice("setting.".length);
        return sanitizeArgValue(settings[sk] ?? "");
      }
      return "";
    };
    const pureMatch = raw.match(/^\{\{([^}]+)\}\}$/);
    if (pureMatch) {
      const val = resolveVar(pureMatch[1]!.trim());
      if (!val) {
        if (out.length > 0 && out[out.length - 1]!.startsWith("-")) out.pop();
        continue;
      }
      out.push(val);
      continue;
    }
    if (raw.includes("{{cursor}}") && !vars.cursor) continue;
    const expanded = raw.replace(/\{\{([^}]+)\}\}/g, (_m, keyRaw: string) => resolveVar(keyRaw.trim()));
    out.push(expanded);
  }
  return out;
}

export interface DeclarativeCliAuthResult {
  authenticated: boolean;
  activeProfile: string | null;
  profiles: Array<{ id: string; label: string }>;
  error?: string;
}

/**
 * Universal declarative CLI auth & account-profile probe driven purely by `plugin.json` `cli.authProbe`.
 * Works identically for any CLI tool (zero vendor code).
 */
export async function probeDeclarativeCliAuth(params: {
  command: string;
  spec: PluginCliAuthProbeSpec;
  settings?: Record<string, string>;
  requestedProfile?: string;
  execCli?: GenericCliExec;
  signal?: AbortSignal;
}): Promise<DeclarativeCliAuthResult> {
  const execCli = params.execCli ?? defaultCliExec;
  const settings = params.settings ?? {};
  const spec = params.spec;
  const profiles: Array<{ id: string; label: string }> = [];
  let activeProfile: string | null =
    params.requestedProfile?.trim() ||
    (spec.profileSettingKey ? settings[spec.profileSettingKey]?.trim() || null : null);

  if (spec.profileListArgs && spec.profileListArgs.length > 0) {
    try {
      const argv = buildDeclarativeSenseArgv(spec.profileListArgs, { settings });
      const { stdout } = await execCli(params.command, argv, params.signal);
      const raw = JSON.parse(stdout.trim()) as unknown;
      const { payload } = unwrapStandardEnvelope(raw);
      const list =
        (spec.profileItemsPath
          ? (getByDotPath(raw, spec.profileItemsPath) ?? getByDotPath(payload, spec.profileItemsPath))
          : null) ??
        getByDotPath(payload, "profiles") ??
        (Array.isArray(payload) ? payload : []);
      if (Array.isArray(list)) {
        let currentCandidate: string | null = null;
        for (const row of list) {
          if (!row || typeof row !== "object") continue;
          const rec = row as Record<string, unknown>;
          const id = pickFirstString(rec, [spec.profileIdPath, "profile", "id", "name"]);
          if (!id) continue;
          const labelParts = (spec.profileLabelPaths ?? ["corpName", "userName", "label", "name"])
            .map((p) => pickFirstString(rec, [p]))
            .filter(Boolean);
          profiles.push({ id, label: labelParts.join(" / ") || id });
          if (spec.profileCurrentPath && getByDotPath(rec, spec.profileCurrentPath) === true) {
            currentCandidate = id;
          }
        }
        if (activeProfile === "default" && profiles.length > 0 && !profiles.some((p) => p.id === "default")) {
          activeProfile = null;
        }
        if (!activeProfile) {
          activeProfile = profiles.length === 1 ? profiles[0]!.id : currentCandidate;
        }
      }
    } catch {
      // Profile listing is best-effort; statusArgs remains authoritative
    }
  }

  if (profiles.length > 1 && !activeProfile) {
    return {
      authenticated: false,
      activeProfile: null,
      profiles,
      error: "检测到多个组织账号，请先选择要使用的账号",
    };
  }

  try {
    const argv = buildDeclarativeSenseArgv(spec.statusArgs, {
      settings,
      profile: activeProfile ?? "",
    });
    const { stdout } = await execCli(params.command, argv, params.signal);
    const raw = JSON.parse(stdout.trim()) as unknown;
    const { payload } = unwrapStandardEnvelope(raw);
    const authVal = spec.authenticatedPath
      ? (getByDotPath(raw, spec.authenticatedPath) ?? getByDotPath(payload, spec.authenticatedPath))
      : getByDotPath(payload, "authenticated");
    const tokenInvalid =
      payload &&
      typeof payload === "object" &&
      (payload as Record<string, unknown>).token_valid === false &&
      (payload as Record<string, unknown>).refresh_token_valid !== true;
    const authenticated = Boolean(authVal) && !tokenInvalid;
    return {
      authenticated,
      activeProfile,
      profiles,
      error: authenticated ? undefined : "尚未登录或授权已过期",
    };
  } catch (err) {
    return {
      authenticated: false,
      activeProfile,
      profiles,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
