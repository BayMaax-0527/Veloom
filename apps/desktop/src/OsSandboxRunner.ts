import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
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

function isContainedOrEqualPosix(parent: string, child: string): boolean {
  const normP = parent === "/" ? "/" : parent.replace(/\/+$/, "");
  const normC = child === "/" ? "/" : child.replace(/\/+$/, "");
  if (normP === "/") return normC.startsWith("/");
  return normC === normP || normC.startsWith(`${normP}/`);
}

function posixDepth(p: string): number {
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return 0;
  return trimmed.split("/").filter(Boolean).length;
}

function collectIntermediateAncestors(parent: string, child: string): string[] {
  const out: string[] = [];
  let cur = resolve(child);
  const stop = resolve(parent);
  if (!isContainedOrEqual(stop, cur) || cur === stop) return out;
  while (cur !== stop) {
    const next = resolve(cur, "..");
    if (next === cur) break;
    cur = next;
    out.push(cur);
    if (cur === stop) break;
  }
  return out.reverse();
}

export type BwrapMountKind = "ro-bind" | "bind" | "tmpfs" | "mask-file";

interface PreviousInput {
  path: string;
  directory: boolean;
}

export interface BwrapMountSpec {
  path: string;
  kind: BwrapMountKind;
}

/**
 * Computes Bubblewrap mount arguments in strict parent-before-child order so
 * broader mounts (e.g. `--tmpfs <dataDir>` or `--bind $HOME`) never clobber
 * narrower carved-out mounts (`--ro-bind <dataDir>/runtime/portable-py`) or
 * narrower denials (`--tmpfs $HOME/.ssh`).
 *
 * Security invariants:
 * - `"/"` and `"/tmp"` are never re-mounted (base `--ro-bind / /` and `--tmpfs /tmp` win).
 * - Sensitive user dirs (`~/.ssh`, `~/.aws`, ...) can NEVER be pierced by read/write carve-outs.
 * - Ambient `baseWriteRoots` (e.g. `tmpdir()` / `TMPDIR`) cannot pierce `dataDenyDirs`;
 *   only explicit `extraReadDirs` and `explicitWriteDirs` may carve out subpaths inside `dataDenyDirs`.
 */
export function buildBwrapMountSpecs(params: {
  extraReadDirs: readonly string[];
  readOnlyFiles?: readonly string[];
  selectedInputRoot?: string;
  previousInputs?: readonly PreviousInput[];
  baseWriteRoots: readonly string[];
  explicitWriteDirs: readonly string[];
  dataDenyDirs: readonly string[];
  sensitiveDirs: readonly string[];
}): BwrapMountSpec[] {
  const norm = (p: string): string => {
    const trimmed = p.replace(/\/+$/, "");
    return trimmed || "/";
  };
  const sensitive = params.sensitiveDirs.map(norm).filter((p) => p !== "/" && p !== "/tmp");
  const dataDeny = params.dataDenyDirs.map(norm).filter((p) => p !== "/" && p !== "/tmp");
  const insideSensitive = (p: string) => sensitive.some((s) => isContainedOrEqualPosix(s, p));
  const insideDataDeny = (p: string) => dataDeny.some((d) => isContainedOrEqualPosix(d, p));

  const mounts = new Map<string, BwrapMountKind>();
  const rank: Record<BwrapMountKind, number> = { "ro-bind": 1, bind: 2, tmpfs: 3, "mask-file": 4 };
  const put = (rawPath: string, kind: BwrapMountKind) => {
    const p = norm(rawPath);
    if (p === "/" || p === "/tmp") return;
    const prev = mounts.get(p);
    if (!prev || rank[kind] > rank[prev]) {
      mounts.set(p, kind);
    }
  };

  for (const dir of params.extraReadDirs) {
    const p = norm(dir);
    if (insideSensitive(p)) continue;
    put(p, "ro-bind");
  }
  for (const dir of params.baseWriteRoots) {
    const p = norm(dir);
    if (insideSensitive(p) || insideDataDeny(p)) continue;
    put(p, "bind");
  }
  for (const dir of params.explicitWriteDirs) {
    const p = norm(dir);
    if (insideSensitive(p)) continue;
    put(p, "bind");
  }
  for (const previous of params.previousInputs ?? []) {
    put(previous.path, previous.directory ? "tmpfs" : "mask-file");
  }
  // The default / mount is readable. Mask only the external parents that
  // contain selected files and re-expose each approved file individually.
  for (const file of params.readOnlyFiles ?? []) {
    const p = norm(file);
    if (
      insideSensitive(p) ||
      (insideDataDeny(p) &&
        !(params.selectedInputRoot && isContainedOrEqualPosix(params.selectedInputRoot, p)))
    )
      continue;
    const parent = p.slice(0, p.lastIndexOf("/")) || "/";
    if (
      params.selectedInputRoot &&
      !isContainedOrEqualPosix(params.selectedInputRoot, p) &&
      !params.extraReadDirs.some((dir) => isContainedOrEqualPosix(dir, p))
    )
      put(parent, "tmpfs");
    put(p, "ro-bind");
  }
  for (const dir of dataDeny) {
    put(dir, "tmpfs");
  }
  for (const dir of sensitive) {
    put(dir, "tmpfs");
  }

  return Array.from(mounts.entries())
    .map(([path, kind]) => ({ path, kind }))
    .sort(
      (a, b) =>
        posixDepth(a.path) - posixDepth(b.path) ||
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path)
    );
}

export function buildBwrapMountArgs(params: Parameters<typeof buildBwrapMountSpecs>[0]): string[] {
  const args: string[] = [];
  for (const spec of buildBwrapMountSpecs(params)) {
    if (spec.kind === "mask-file") {
      // Hide only the old file, not its entire parent directory.
      args.push("--ro-bind", "/dev/null", spec.path);
    } else if (spec.kind === "ro-bind") {
      args.push("--ro-bind", spec.path, spec.path);
    } else if (spec.kind === "bind") {
      args.push("--bind", spec.path, spec.path);
    } else {
      args.push("--tmpfs", spec.path);
    }
  }
  return args;
}

function buildSeatbeltProfile(params: {
  baseWriteRoots: string[];
  explicitWriteDirs: string[];
  dataDenyDirs: string[];
  sensitiveDirs: string[];
  extraReadDirs: string[];
  readOnlyFiles: string[];
  selectedInputRoot?: string;
  previousInputs: PreviousInput[];
  allowNetwork: boolean;
}): string {
  const insideSensitive = (p: string) => params.sensitiveDirs.some((s) => isContainedOrEqual(s, p));
  const safeExtraReadDirs = params.extraReadDirs.filter((d) => !insideSensitive(d));
  const safeExplicitWriteDirs = params.explicitWriteDirs.filter((d) => !insideSensitive(d));
  const maskedInputs = new Set(params.previousInputs.map((item) => item.path));

  const lines: string[] = ["(version 1)", "(allow default)"];
  // Seatbelt normally allows ambient reads. Selecting a monthly input must not
  // expose sibling reports in the same external folder to the analysis script.
  if (params.selectedInputRoot && (params.readOnlyFiles.length || maskedInputs.size)) {
    for (const parent of new Set(params.readOnlyFiles.map((file) => dirname(file)))) {
      if (parent !== sep && !isContainedOrEqual(params.selectedInputRoot, parent)) {
        maskedInputs.add(parent);
      }
    }
    for (const path of maskedInputs) {
      lines.push(`(deny file-read* (subpath "${escapeSbplString(path)}"))`);
      lines.push(`(allow file-read-metadata (subpath "${escapeSbplString(path)}"))`);
    }
    lines.push(`(allow file-read* (subpath "${escapeSbplString(params.selectedInputRoot)}"))`);
    for (const file of params.readOnlyFiles)
      lines.push(`(allow file-read* (literal "${escapeSbplString(file)}"))`);
  }
  for (const denyDir of params.dataDenyDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  // Allow stat/lstat metadata traversal on intermediate directories between dataDenyDirs and carved-out subpaths.
  const metadataAncestors = new Set<string>();
  for (const carveOut of [...safeExtraReadDirs, ...safeExplicitWriteDirs]) {
    for (const denyDir of params.dataDenyDirs) {
      for (const anc of collectIntermediateAncestors(denyDir, carveOut)) {
        metadataAncestors.add(anc);
      }
    }
  }
  for (const anc of metadataAncestors) {
    lines.push(`(allow file-read-metadata (literal "${escapeSbplString(anc)}"))`);
  }
  for (const readDir of safeExtraReadDirs) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(readDir)}"))`);
  }
  // Sensitive dirs (~/.ssh, ~/.aws, Keychains, etc.) are always denied LAST so broad extraReadDirs cannot pierce them.
  for (const sensitiveDir of params.sensitiveDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(sensitiveDir)}"))`);
  }

  lines.push("(deny file-write*)");
  for (const root of params.baseWriteRoots) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(root)}"))`);
  }
  // An attachment exported to TMPDIR can have writable siblings even if their
  // contents are unreadable. Preserve the workspace if it shares that parent.
  for (const parent of maskedInputs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(parent)}"))`);
  }
  if (maskedInputs.size && params.selectedInputRoot) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(params.selectedInputRoot)}"))`);
  }
  for (const denyDir of params.dataDenyDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  for (const dir of safeExplicitWriteDirs) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
  }
  for (const file of params.readOnlyFiles) {
    lines.push(`(deny file-write* (literal "${escapeSbplString(file)}"))`);
  }
  // Re-deny writes on sensitive dirs LAST so projectRoot === $HOME cannot write ~/.ssh, etc.
  for (const sensitiveDir of params.sensitiveDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(sensitiveDir)}"))`);
  }
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd"))'
  );
  if (!params.allowNetwork) {
    // Block IP network and mDNSResponder DNS socket while preserving local AF_UNIX sockets for Python IPC.
    lines.push("(deny network-outbound (remote ip))");
    lines.push("(deny network-inbound (local ip))");
    lines.push(
      '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'
    );
    lines.push('(deny network-outbound (remote unix-socket (path-literal "/var/run/mDNSResponder")))');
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
  ];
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

export function hasNativeFileSandbox(): boolean {
  if (process.env.VELOOM_DISABLE_OS_SANDBOX === "1") return false;
  if (process.platform === "darwin") return existsSync("/usr/bin/sandbox-exec");
  if (process.platform !== "linux") return false;
  const bwrap = findExecutable("bwrap", ["/usr/bin/bwrap", "/usr/local/bin/bwrap"]);
  return Boolean(bwrap && probeBwrapUsable(bwrap));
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
  readOnlyFiles?: string[];
  isolateSelectedInputs?: boolean;
  sessionAttachmentPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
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
  const sensitiveDirs = canonicalizePaths(sensitiveUserDirs(home));
  const dataDenyRaw: string[] = [];
  let nestedProject = false;
  if (params.dataDir?.trim() && existsSync(params.dataDir)) {
    const dataReal = (() => {
      try {
        return realpathSync(resolve(params.dataDir));
      } catch {
        return resolve(params.dataDir);
      }
    })();
    if (params.isolateSelectedInputs && dataReal !== projectReal) {
      // A managed workspace can be below the app data directory. Keep
      // sibling workspaces and other runs private, then bind only this one.
      nestedProject = isContainedOrEqual(dataReal, projectReal);
      dataDenyRaw.push(params.dataDir);
    } else if (!isContainedOrEqual(projectReal, dataReal) && !isContainedOrEqual(dataReal, projectReal)) {
      dataDenyRaw.push(params.dataDir);
    }
  }
  const dataDenyDirs = canonicalizePaths(dataDenyRaw);
  const extraReadDirs = canonicalizePaths((params.extraReadDirs ?? []).filter((d) => existsSync(d)));
  const readOnlyFiles = canonicalizePaths(params.readOnlyFiles ?? []).filter((file) => {
    try {
      return (
        lstatSync(file).isFile() &&
        !sensitiveDirs.some((d) => isContainedOrEqual(d, file)) &&
        ((nestedProject && isContainedOrEqual(projectReal, file)) ||
          !dataDenyDirs.some((d) => isContainedOrEqual(d, file)))
      );
    } catch {
      return false;
    }
  });
  const previousInputs: PreviousInput[] = [];
  if (params.isolateSelectedInputs && (platform === "darwin" || platform === "linux")) {
    // Keep independent project and mount grants while masking old external attachments.
    const selected = new Set(readOnlyFiles);
    const mounts = realNonSymlinkDirs([...(params.readOnlyMountDirs ?? [])]);
    for (const dir of mounts) {
      // An independent mount cannot carve the application's private tree out of a deny rule.
      if (!dataDenyDirs.some((root) => isContainedOrEqual(root, dir) || isContainedOrEqual(dir, root)))
        extraReadDirs.push(dir);
    }
    const scopedRoots = [projectReal, ...mounts, ...sensitiveDirs, ...dataDenyDirs];
    for (const path of params.sessionAttachmentPaths ?? []) {
      if (
        !isAbsolute(path) ||
        path === sep ||
        selected.has(path) ||
        scopedRoots.some((root) => isContainedOrEqual(root, path))
      )
        continue;
      try {
        const info = lstatSync(path);
        if (info.isFile() || info.isDirectory()) previousInputs.push({ path, directory: info.isDirectory() });
      } catch {
        // An attachment already missing from disk needs no mount.
      }
    }
  }
  const baseWriteRoots = canonicalizePaths([
    params.projectRoot,
    params.cwd,
    tmpdir(),
    ...(platform === "darwin" ? ["/private/tmp"] : []),
    ...(cleanEnv.TMPDIR ? [cleanEnv.TMPDIR] : []),
  ]);
  const explicitWriteDirs = canonicalizePaths((params.extraWriteDirs ?? []).filter((d) => existsSync(d)));
  if (nestedProject) {
    extraReadDirs.push(projectReal);
    explicitWriteDirs.push(projectReal);
  }

  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = buildSeatbeltProfile({
      baseWriteRoots,
      explicitWriteDirs,
      dataDenyDirs,
      sensitiveDirs,
      extraReadDirs,
      readOnlyFiles,
      previousInputs,
      selectedInputRoot: params.isolateSelectedInputs ? projectReal : undefined,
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
      bwrapArgs.push(
        ...buildBwrapMountArgs({
          extraReadDirs: realNonSymlinkDirs(extraReadDirs),
          readOnlyFiles,
          previousInputs,
          selectedInputRoot: params.isolateSelectedInputs ? projectReal : undefined,
          baseWriteRoots: realNonSymlinkDirs(baseWriteRoots),
          explicitWriteDirs: realNonSymlinkDirs(explicitWriteDirs),
          dataDenyDirs: realNonSymlinkDirs(dataDenyDirs),
          sensitiveDirs: realNonSymlinkDirs(sensitiveDirs),
        })
      );
      if (!allowNetwork) {
        bwrapArgs.push("--unshare-net");
      }
      if (params.cwd && existsSync(params.cwd)) {
        let bwrapCwd = resolve(params.cwd);
        try {
          bwrapCwd = realpathSync(bwrapCwd);
        } catch {
          // keep resolved path
        }
        bwrapArgs.push("--chdir", bwrapCwd);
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
