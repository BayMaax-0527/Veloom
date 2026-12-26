import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { findExecutable } from "./ProjectTerminalManager.js";

export type OsSandboxMode = "seatbelt" | "bwrap" | "win-job" | "env-only";

export interface PreparedSandboxedCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  mode: OsSandboxMode;
  cleanup?: () => void;
}

const EXPLICIT_SECRET_ENV_NAMES = new Set([
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "PYPI_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
]);

const SECRET_ENV_SUFFIX_RE = /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY)$/i;
const INTERNAL_HOST_ENV_RE = /^(?:VELOOM|ELECTRON)_/i;
const PROXY_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]);

let cachedBwrapProbe: { bin: string; usable: boolean } | null = null;

/**
 * Strips cloud/AI/VCS credentials and host-internal Electron/Veloom environment variables
 * before spawning user or model-requested subprocesses. Explicit `extraAllowed` keys (e.g.
 * user-configured custom runtime vars) are preserved verbatim.
 */
export function scrubSandboxEnv(
  rawEnv: NodeJS.ProcessEnv,
  extraAllowed?: ReadonlySet<string>
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v === undefined) continue;
    if (extraAllowed?.has(k)) {
      out[k] = v;
      continue;
    }
    if (INTERNAL_HOST_ENV_RE.test(k)) continue;
    if (EXPLICIT_SECRET_ENV_NAMES.has(k.toUpperCase())) continue;
    if (SECRET_ENV_SUFFIX_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function escapeSbplString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function isContainedOrEqual(parent: string, child: string): boolean {
  const normP = parent.endsWith(sep) ? parent : parent + sep;
  return child === parent || child.startsWith(normP);
}

function buildSeatbeltProfile(params: {
  writeRoots: string[];
  denyReadDirs: string[];
  extraReadDirs: string[];
  allowNetwork: boolean;
}): string {
  const lines: string[] = ["(version 1)", "(allow default)"];
  for (const denyDir of params.denyReadDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  for (const readDir of params.extraReadDirs) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(readDir)}"))`);
  }
  lines.push("(deny file-write*)");
  for (const root of params.writeRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`);
  }
  // Re-deny writes on sensitive dirs AFTER writeRoots so projectRoot === $HOME cannot write ~/.ssh, etc.
  for (const denyDir of params.denyReadDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd"))'
  );
  if (!params.allowNetwork) {
    // Block IP network while preserving AF_UNIX local sockets needed by Python asyncio/multiprocessing.
    lines.push("(deny network-outbound (remote ip))");
    lines.push("(deny network-inbound (local ip))");
  }
  return lines.join("\n");
}

function quoteWinArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function buildWindowsProcessArgumentsString(command: string, args: string[]): string {
  const base = command.trim().toLowerCase();
  const isCmd = base.endsWith("cmd.exe") || base === "cmd";
  if (isCmd) {
    // cmd.exe /d /s /c <command> expects raw command text after /c without MSVC \" escaping.
    const cIdx = args.findIndex((a) => a.toLowerCase() === "/c");
    if (cIdx >= 0 && cIdx < args.length - 1) {
      const prefix = args
        .slice(0, cIdx + 1)
        .map(quoteWinArg)
        .join(" ");
      const tail = args.slice(cIdx + 1).join(" ");
      return `${prefix} "${tail}"`;
    }
  }
  return args.map(quoteWinArg).join(" ");
}

function escapePowerShellSingleQuoted(value: string): string {
  // Escape ASCII single quote and Unicode smart quotes that PowerShell also treats as string delimiters.
  return value
    .replaceAll("'", "''")
    .replaceAll("\u2018", "''")
    .replaceAll("\u2019", "''")
    .replaceAll("\u201a", "''")
    .replaceAll("\u201b", "''");
}

export function buildWindowsJobWrapperScript(command: string, args: string[]): string {
  const argString = buildWindowsProcessArgumentsString(command, args);
  return [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class VeloomJob {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit;",
    "    public long PerJobUserTimeLimit;",
    "    public uint LimitFlags;",
    "    public UIntPtr MinimumWorkingSetSize;",
    "    public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit;",
    "    public UIntPtr Affinity;",
    "    public uint PriorityClass;",
    "    public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS {",
    "    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;",
    "    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;",
    "  }",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]',
    "  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    '  [DllImport("kernel32.dll")]',
    "  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpInfo, uint cbLength);",
    '  [DllImport("kernel32.dll")]',
    "  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "  public static IntPtr CreateKillOnCloseJob() {",
    "    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);",
    "    if (hJob == IntPtr.Zero) return IntPtr.Zero;",
    "    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "    info.BasicLimitInformation.LimitFlags = 0x2000;", // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    "    SetInformationJobObject(hJob, 9, ref info, (uint)Marshal.SizeOf(info));",
    "    return hJob;",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $src -Language CSharp | Out-Null",
    "$job = [VeloomJob]::CreateKillOnCloseJob()",
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    `$psi.FileName = '${escapePowerShellSingleQuoted(command)}'`,
    `$psi.Arguments = '${escapePowerShellSingleQuoted(argString)}'`,
    "$psi.UseShellExecute = $false",
    "$proc = [System.Diagnostics.Process]::Start($psi)",
    "if ($job -ne [IntPtr]::Zero -and $proc) { try { [void][VeloomJob]::AssignProcessToJobObject($job, $proc.Handle) } catch {} }",
    "$proc.WaitForExit()",
    "exit $proc.ExitCode",
  ].join("\n");
}

function sensitiveUserDirs(home: string): string[] {
  return [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, "Library", "Keychains"),
  ].filter((d) => existsSync(d));
}

function canonicalizePaths(paths: string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    const resolved = resolve(raw);
    out.add(resolved);
    try {
      const real = realpathSync(resolved);
      out.add(real);
    } catch {
      // directory may not exist yet
    }
  }
  return Array.from(out);
}

function realNonSymlinkDirs(paths: string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    try {
      const real = realpathSync(resolve(raw));
      const st = lstatSync(real);
      if (st.isDirectory() && !st.isSymbolicLink()) out.add(real);
    } catch {
      // ignore missing/unreadable dirs
    }
  }
  return Array.from(out);
}

function probeBwrapUsable(bwrapBin: string): boolean {
  if (cachedBwrapProbe && cachedBwrapProbe.bin === bwrapBin) return cachedBwrapProbe.usable;
  try {
    const res = spawnSync(bwrapBin, ["--ro-bind", "/", "/", "--", "/bin/true"], {
      timeout: 2000,
      stdio: "ignore",
    });
    const usable = res.status === 0;
    cachedBwrapProbe = { bin: bwrapBin, usable };
    return usable;
  } catch {
    cachedBwrapProbe = { bin: bwrapBin, usable: false };
    return false;
  }
}

/**
 * Wraps a subprocess command in a platform-native OS sandbox when available:
 * - macOS: Seatbelt (`/usr/bin/sandbox-exec`)
 * - Linux: Bubblewrap (`bwrap`, with fallback if unprivileged userns is restricted)
 * - Windows: PowerShell 5.1+ Job Object (`KILL_ON_JOB_CLOSE`)
 * Always applies `scrubSandboxEnv` even when falling back to `env-only`.
 */
export function prepareSandboxedCommand(params: {
  command: string;
  args: string[];
  cwd: string;
  projectRoot: string;
  dataDir?: string | null;
  env: NodeJS.ProcessEnv;
  allowNetwork?: boolean;
  extraAllowedEnvKeys?: ReadonlySet<string>;
  extraReadDirs?: string[];
  extraWriteDirs?: string[];
  platform?: NodeJS.Platform;
}): PreparedSandboxedCommand {
  const platform = params.platform ?? process.platform;
  const allowNetwork = params.allowNetwork !== false;
  const cleanEnv = scrubSandboxEnv(params.env, params.extraAllowedEnvKeys);
  if (!allowNetwork) {
    for (const k of PROXY_ENV_KEYS) delete cleanEnv[k];
  }
  if (process.env.VELOOM_DISABLE_OS_SANDBOX === "1") {
    return { command: params.command, args: params.args, env: cleanEnv, mode: "env-only" };
  }

  const home = cleanEnv.HOME?.trim() || homedir();
  const projectReal = (() => {
    try {
      return realpathSync(resolve(params.projectRoot));
    } catch {
      return resolve(params.projectRoot);
    }
  })();
  const rawDeny = [...sensitiveUserDirs(home)];
  if (params.dataDir?.trim() && existsSync(params.dataDir)) {
    const dataReal = (() => {
      try {
        return realpathSync(resolve(params.dataDir));
      } catch {
        return resolve(params.dataDir);
      }
    })();
    if (!isContainedOrEqual(projectReal, dataReal) && !isContainedOrEqual(dataReal, projectReal)) {
      rawDeny.push(params.dataDir);
    }
  }
  const denyDirs = canonicalizePaths(rawDeny);
  const extraReadDirs = canonicalizePaths((params.extraReadDirs ?? []).filter((d) => existsSync(d)));
  const writeRoots = canonicalizePaths([
    params.projectRoot,
    params.cwd,
    tmpdir(),
    ...(platform === "darwin" ? ["/private/tmp"] : []),
    ...(cleanEnv.TMPDIR ? [cleanEnv.TMPDIR] : []),
    ...(params.extraWriteDirs ?? []),
  ]);

  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = buildSeatbeltProfile({
      writeRoots,
      denyReadDirs: denyDirs,
      extraReadDirs,
      allowNetwork,
    });
    return {
      command: "/usr/bin/sandbox-exec",
      args: ["-p", profile, params.command, ...params.args],
      env: cleanEnv,
      mode: "seatbelt",
    };
  }

  if (platform === "linux") {
    const bwrapBin = findExecutable("bwrap", ["/usr/bin/bwrap", "/usr/local/bin/bwrap"]);
    if (bwrapBin && (params.platform === "linux" || probeBwrapUsable(bwrapBin))) {
      const bwrapArgs: string[] = [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--new-session",
        "--die-with-parent",
      ];
      if (existsSync("/dev/shm")) {
        bwrapArgs.push("--bind", "/dev/shm", "/dev/shm");
      }
      for (const readDir of realNonSymlinkDirs(extraReadDirs)) {
        bwrapArgs.push("--ro-bind", readDir, readDir);
      }
      for (const root of realNonSymlinkDirs(writeRoots)) {
        if (root !== "/tmp") {
          bwrapArgs.push("--bind", root, root);
        }
      }
      for (const denyDir of realNonSymlinkDirs(denyDirs)) {
        bwrapArgs.push("--tmpfs", denyDir);
      }
      if (!allowNetwork) {
        bwrapArgs.push("--unshare-net");
      }
      if (params.cwd && existsSync(params.cwd)) {
        bwrapArgs.push("--chdir", params.cwd);
      }
      bwrapArgs.push("--", params.command, ...params.args);
      return {
        command: bwrapBin,
        args: bwrapArgs,
        env: cleanEnv,
        mode: "bwrap",
      };
    }
  }

  if (platform === "win32") {
    const psBin = findExecutable("pwsh.exe", []) ?? findExecutable("powershell.exe", []);
    if (psBin) {
      const scriptPath = join(tmpdir(), `veloom-winjob-${randomUUID()}.ps1`);
      try {
        writeFileSync(scriptPath, buildWindowsJobWrapperScript(params.command, params.args), "utf8");
        return {
          command: psBin,
          args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
          env: cleanEnv,
          mode: "win-job",
          cleanup: () => {
            void moveToSystemTrash(scriptPath).catch(() => {});
          },
        };
      } catch {
        // fall through to env-only
      }
    }
  }

  return {
    command: params.command,
    args: params.args,
    env: cleanEnv,
    mode: "env-only",
  };
}
