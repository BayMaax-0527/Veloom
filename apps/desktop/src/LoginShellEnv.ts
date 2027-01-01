import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { spawn } from "node:child_process";
import { readEnvPath } from "@veloom/shared/WinFsHelpers.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { isBlockedRuntimeEnvVarName } from "./SecurityRules.js";

const ENV_SENTINEL = "__VELOOM_ENV__";
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

export interface LoginShellEnvSnapshot {
  pathDirs: string[];
  vars: Record<string, string>;
  probedAt: number;
  shell: string | null;
}

let cachedSnapshot: LoginShellEnvSnapshot | null = null;
let inflightProbe: Promise<LoginShellEnvSnapshot> | null = null;

function pickLatestNvmNodeBins(nvmVersionsDir: string): string[] {
  if (!existsSync(nvmVersionsDir)) return [];
  try {
    const entries = readdirSync(nvmVersionsDir)
      .filter((name) => /^v?\d+\.\d+\.\d+/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return entries
      .slice(0, 3)
      .map((ver) => join(nvmVersionsDir, ver, "bin"))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

/**
 * Returns well-known user toolchain binary directories across macOS, Linux, and Windows
 * so GUI-launched processes find nvm/fnm/volta/mise/pyenv/cargo/go/bun/pnpm/Homebrew/Scoop tools.
 */
export function collectToolchainBinDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === "win32") {
    const profile = env.USERPROFILE?.trim() || homedir();
    const localAppData =
      env.LOCALAPPDATA?.trim() || (profile ? win32Path.join(profile, "AppData", "Local") : "");
    const appData = env.APPDATA?.trim() || (profile ? win32Path.join(profile, "AppData", "Roaming") : "");
    const choco = env.ChocolateyInstall?.trim() || "C:\\ProgramData\\chocolatey";
    const candidates = [
      profile ? win32Path.join(profile, "scoop", "shims") : "",
      localAppData ? win32Path.join(localAppData, "Microsoft", "WinGet", "Links") : "",
      win32Path.join(choco, "bin"),
      profile ? win32Path.join(profile, ".cargo", "bin") : "",
      profile ? win32Path.join(profile, "go", "bin") : "",
      profile ? win32Path.join(profile, ".bun", "bin") : "",
      profile ? win32Path.join(profile, ".volta", "bin") : "",
      localAppData ? win32Path.join(localAppData, "fnm_multishells") : "",
      localAppData ? win32Path.join(localAppData, "pnpm") : "",
      appData ? win32Path.join(appData, "npm") : "",
      env.NVM_SYMLINK?.trim() || "",
    ].filter(Boolean);
    return Array.from(new Set(candidates));
  }

  const home = env.HOME?.trim() || homedir();
  const rawDirs = [
    ...pickLatestNvmNodeBins(join(home, ".nvm", "versions", "node")),
    join(home, ".fnm", "current", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".pyenv", "shims"),
    join(home, ".cargo", "bin"),
    join(home, "go", "bin"),
    join(home, ".bun", "bin"),
    join(home, "Library", "pnpm"),
    join(home, ".local", "share", "pnpm"),
    join(home, ".conda", "bin"),
    join(home, "miniconda3", "bin"),
    join(home, "anaconda3", "bin"),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
  ];
  return Array.from(new Set(rawDirs.filter((d) => Boolean(d) && existsSync(d))));
}

function isSafeSnapshotVarName(name: string): boolean {
  if (!name || isBlockedRuntimeEnvVarName(name, { allowHome: true })) return false;
  if (/^(?:VELOOM|ELECTRON)_/i.test(name)) return false;
  if (/(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY)$/i.test(name)) return false;
  return /^(?:PATH|LANG|LC_.*|HOME|USER|SHELL|TERM|TMPDIR|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|http_proxy|https_proxy|no_proxy|all_proxy|NVM_DIR|FNM_DIR|VOLTA_HOME|PYENV_ROOT|CARGO_HOME|RUSTUP_HOME|GOPATH|GOROOT|BUN_INSTALL|PNPM_HOME|MISE_DATA_DIR|ASDF_DATA_DIR|CONDA_PREFIX|HOMEBREW_PREFIX)$/i.test(
    name
  );
}

function parseNullSeparatedEnv(raw: string): Record<string, string> {
  const idx = raw.indexOf(ENV_SENTINEL);
  if (idx < 0) return {};
  const payload = raw.slice(idx + ENV_SENTINEL.length);
  const vars: Record<string, string> = {};
  for (const entry of payload.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    if (!isSafeSnapshotVarName(key)) continue;
    vars[key] = val;
  }
  return vars;
}

export async function probeLoginShellEnvSnapshot(options?: {
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
}): Promise<LoginShellEnvSnapshot> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const fallbackDirs = collectToolchainBinDirs(platform, env);

  const shouldSkipProbe =
    platform === "win32" ||
    (!options?.force &&
      (process.env.VELOOM_SMOKE_TEST === "1" ||
        process.env.NODE_ENV === "test" ||
        process.env.VITEST === "true"));

  if (shouldSkipProbe) {
    return {
      pathDirs: fallbackDirs,
      vars: {},
      probedAt: Date.now(),
      shell: null,
    };
  }

  const shell =
    env.SHELL && existsSync(env.SHELL)
      ? env.SHELL
      : existsSync("/bin/zsh")
        ? "/bin/zsh"
        : existsSync("/bin/bash")
          ? "/bin/bash"
          : "/bin/sh";

  const timeoutMs = Math.max(500, Math.min(8_000, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const probedVars = await new Promise<Record<string, string>>((resolveVars) => {
    let settled = false;
    let output = "";
    const finish = (vars: Record<string, string>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveVars(vars);
    };
    const child = spawn(shell, ["-ilc", `printf '${ENV_SENTINEL}'; env -0`], {
      env: { ...env, TERM: env.TERM || "xterm-256color" },
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    });
    const timer = setTimeout(() => {
      killProcessTree(child, 300);
      finish({});
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 256 * 1024) {
        output += chunk.toString("utf8");
      }
    });
    child.once("error", () => finish({}));
    child.once("close", () => finish(parseNullSeparatedEnv(output)));
  });

  const probedPathDirs = readEnvPath(probedVars, platform)
    .split(":")
    .map((d) => d.trim())
    .filter(Boolean);

  return {
    pathDirs: Array.from(new Set([...probedPathDirs, ...fallbackDirs])),
    vars: probedVars,
    probedAt: Date.now(),
    shell,
  };
}

export function warmLoginShellEnvSnapshot(): Promise<LoginShellEnvSnapshot> {
  if (cachedSnapshot) return Promise.resolve(cachedSnapshot);
  if (!inflightProbe) {
    inflightProbe = probeLoginShellEnvSnapshot()
      .then((snap) => {
        cachedSnapshot = snap;
        inflightProbe = null;
        return snap;
      })
      .catch(() => {
        const fallback: LoginShellEnvSnapshot = {
          pathDirs: collectToolchainBinDirs(),
          vars: {},
          probedAt: Date.now(),
          shell: null,
        };
        cachedSnapshot = fallback;
        inflightProbe = null;
        return fallback;
      });
  }
  return inflightProbe;
}

export function getLoginShellEnvSnapshot(): LoginShellEnvSnapshot | null {
  return cachedSnapshot;
}

export function getLoginShellPathDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (cachedSnapshot && platform === process.platform) {
    return cachedSnapshot.pathDirs;
  }
  return collectToolchainBinDirs(platform, env);
}
