import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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

function escapeSbplRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll('"', '\\"');
}

const BRIDGE_SOCKET_DIR_PREFIX_RE = "(vl-cua-|vl-office-|vl-mcp-|vl-loom-acp-)";

function collectBlockedBridgeSocketRegexes(tempRoots: readonly string[]): string[] {
  const patterns = new Set<string>(["^(/private)?/tmp/dsh-cua-"]);
  for (const raw of tempRoots) {
    const trimmed = raw.replace(/\/+$/, "");
    if (!trimmed || trimmed === "/") continue;
    patterns.add(`^${escapeSbplRegexLiteral(trimmed)}/${BRIDGE_SOCKET_DIR_PREFIX_RE}`);
  }
  return Array.from(patterns);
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
  postCarveOutDenyDirs?: readonly string[];
  sensitiveDirs: readonly string[];
  sensitiveFiles?: readonly string[];
}): BwrapMountSpec[] {
  const norm = (p: string): string => {
    const trimmed = p.replace(/\/+$/, "");
    return trimmed || "/";
  };
  const sensitive = params.sensitiveDirs.map(norm).filter((p) => p !== "/" && p !== "/tmp");
  const dataDeny = params.dataDenyDirs.map(norm).filter((p) => p !== "/" && p !== "/tmp");
  const postCarveDeny = (params.postCarveOutDenyDirs ?? [])
    .map(norm)
    .filter((p) => p !== "/" && p !== "/tmp");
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
  for (const dir of postCarveDeny) {
    put(dir, "tmpfs");
  }
  for (const dir of sensitive) {
    put(dir, "tmpfs");
  }
  for (const file of params.sensitiveFiles ?? []) {
    const p = norm(file);
    if (p === "/" || p === "/tmp") continue;
    put(p, "mask-file");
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

export function buildSeatbeltProfile(params: {
  baseWriteRoots: string[];
  explicitWriteDirs: string[];
  dataDenyDirs: string[];
  postCarveOutDenyDirs: string[];
  blockedSocketRegexes: string[];
  sensitiveDirs: string[];
  sensitiveFiles: string[];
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
  // Re-deny sensitive subpaths nested inside carved-out read dirs (e.g. plugin-cli-runtime/dsh-cua).
  for (const denyDir of params.postCarveOutDenyDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  // Sensitive dirs & dotfile credentials (~/.ssh, ~/.aws, ~/.npmrc, Keychains, etc.) are always
  // denied LAST so broad extraReadDirs cannot pierce them.
  for (const sensitiveDir of params.sensitiveDirs) {
    lines.push(`(deny file-read* (subpath "${escapeSbplString(sensitiveDir)}"))`);
  }
  for (const sensitiveFile of params.sensitiveFiles) {
    lines.push(`(deny file-read* (literal "${escapeSbplString(sensitiveFile)}"))`);
  }
  // Block native CUA helper & Veloom local bridge socket dirs unconditionally (even inside /tmp).
  for (const pat of params.blockedSocketRegexes) {
    lines.push(`(deny file-read* (regex #"${pat}"))`);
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
  for (const denyDir of params.postCarveOutDenyDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(denyDir)}"))`);
  }
  for (const file of params.readOnlyFiles) {
    lines.push(`(deny file-write* (literal "${escapeSbplString(file)}"))`);
  }
  // Re-deny writes on sensitive dirs/files and bridge socket dirs LAST so projectRoot === $HOME
  // or ambient /tmp writes cannot mutate ~/.ssh, ~/.npmrc, or local IPC sockets.
  for (const sensitiveDir of params.sensitiveDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(sensitiveDir)}"))`);
  }
  for (const sensitiveFile of params.sensitiveFiles) {
    lines.push(`(deny file-write* (literal "${escapeSbplString(sensitiveFile)}"))`);
  }
  for (const pat of params.blockedSocketRegexes) {
    lines.push(`(deny file-write* (regex #"${pat}"))`);
  }
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd"))'
  );
  // Always deny AF_UNIX outbound connects to the native CUA helper & Veloom bridge sockets,
  // even when allowNetwork is true.
  for (const pat of params.blockedSocketRegexes) {
    lines.push(`(deny network-outbound (remote unix-socket (path-regex #"${pat}")))`);
  }
  if (!params.allowNetwork) {
    // Block IP network and mDNSResponder DNS socket while preserving benign local AF_UNIX sockets.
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
  const fullCmdLine = `${quoteWinArg(command)}${argString ? ` ${argString}` : ""}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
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
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct STARTUPINFO {",
    "    public uint cb;",
    "    public string lpReserved, lpDesktop, lpTitle;",
    "    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;",
    "    public ushort wShowWindow, cbReserved2;",
    "    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct PROCESS_INFORMATION {",
    "    public IntPtr hProcess, hThread;",
    "    public uint dwProcessId, dwThreadId;",
    "  }",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    "  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpInfo, uint cbLength);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    "  public static extern bool CreateProcessW(string lpApp, StringBuilder lpCmd, IntPtr lpProcAttr, IntPtr lpThreadAttr, bool bInherit, uint dwFlags, IntPtr lpEnv, string lpCwd, ref STARTUPINFO lpSi, out PROCESS_INFORMATION lpPi);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern uint ResumeThread(IntPtr hThread);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMs);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);",
    '  [DllImport("kernel32.dll")]',
    "  public static extern bool CloseHandle(IntPtr hObject);",
    "  public static int RunInJob(string cmdLine) {",
    "    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);",
    "    if (hJob == IntPtr.Zero) return 125;",
    "    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    // JOB_OBJECT_LIMIT_ACTIVE_PROCESS (0x8) | JOB_OBJECT_LIMIT_JOB_MEMORY (0x200) | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)
    "    info.BasicLimitInformation.LimitFlags = 0x2208;",
    "    info.BasicLimitInformation.ActiveProcessLimit = 64;",
    "    info.JobMemoryLimit = IntPtr.Size == 8 ? new UIntPtr(2UL * 1024 * 1024 * 1024) : new UIntPtr(1536UL * 1024 * 1024);",
    "    if (!SetInformationJobObject(hJob, 9, ref info, (uint)Marshal.SizeOf(info))) { CloseHandle(hJob); return 125; }",
    "    var si = new STARTUPINFO();",
    "    si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));",
    "    PROCESS_INFORMATION pi;",
    // CREATE_SUSPENDED (0x4): assign to Job Object before the child executes any instruction.
    "    if (!CreateProcessW(null, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, true, 0x00000004, IntPtr.Zero, null, ref si, out pi)) { CloseHandle(hJob); return 127; }",
    "    if (!AssignProcessToJobObject(hJob, pi.hProcess)) {",
    "      TerminateProcess(pi.hProcess, 125); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(hJob); return 125;",
    "    }",
    "    if (ResumeThread(pi.hThread) == uint.MaxValue) {",
    "      TerminateProcess(pi.hProcess, 125); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(hJob); return 125;",
    "    }",
    "    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);",
    "    uint exitCode = 1;",
    "    GetExitCodeProcess(pi.hProcess, out exitCode);",
    "    CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(hJob);",
    "    return (int)exitCode;",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $src -Language CSharp | Out-Null",
    `$exitCode = [VeloomJob]::RunInJob('${escapePowerShellSingleQuoted(fullCmdLine)}')`,
    "exit $exitCode",
  ].join("\n");
}

const BRIDGE_SOCKET_ENTRY_RE = /^(?:vl-(?:cua|office|mcp|loom-acp)-|dsh-cua-)/;

function collectExistingBridgeSocketDirs(tempRoots: readonly string[]): string[] {
  const found: string[] = [];
  for (const root of tempRoots) {
    const trimmed = root.replace(/\/+$/, "");
    if (!trimmed || trimmed === "/" || trimmed === "/tmp") continue;
    try {
      for (const entry of readdirSync(trimmed)) {
        if (BRIDGE_SOCKET_ENTRY_RE.test(entry)) {
          found.push(join(trimmed, entry));
        }
      }
    } catch {
      // ignore missing/unreadable temp roots
    }
  }
  return found;
}

function sensitiveUserDirs(home: string): string[] {
  return [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".docker"),
    join(home, ".config", "gh"),
    join(home, ".local", "share", "keyrings"),
    join(home, ".local", "share", "kwalletd"),
    join(home, ".password-store"),
    join(home, "Library", "Keychains"),
  ];
}

function sensitiveUserFiles(home: string): string[] {
  return [
    join(home, ".npmrc"),
    join(home, ".netrc"),
    join(home, ".pypirc"),
    join(home, ".pgpass"),
    join(home, ".git-credentials"),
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
    const probeArgs = [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--proc",
      "/proc",
      ...(existsSync("/dev/shm") ? ["--tmpfs", "/dev/shm"] : []),
      "--",
      "/bin/true",
    ];
    const res = spawnSync(bwrapBin, probeArgs, {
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

  // Union real OS homedir() with cleanEnv.HOME so a spoofed HOME can never unmask credential stores.
  const homes = Array.from(
    new Set([homedir(), cleanEnv.HOME?.trim()].filter((h): h is string => Boolean(h)))
  );
  const projectReal = (() => {
    try {
      return realpathSync(resolve(params.projectRoot));
    } catch {
      return resolve(params.projectRoot);
    }
  })();
  const sensitiveDirs = canonicalizePaths(homes.flatMap((h) => sensitiveUserDirs(h)));
  const sensitiveFiles = canonicalizePaths(homes.flatMap((h) => sensitiveUserFiles(h)));
  const dataDenyRaw: string[] = [];
  const postCarveOutDenyRaw: string[] = [];
  let nestedProject = false;
  const extraReadDirs = canonicalizePaths((params.extraReadDirs ?? []).filter((d) => existsSync(d)));
  if (params.dataDir?.trim() && existsSync(params.dataDir)) {
    const dataReal = (() => {
      try {
        return realpathSync(resolve(params.dataDir));
      } catch {
        return resolve(params.dataDir);
      }
    })();
    if (dataReal !== projectReal) {
      // Always deny dataDir even when projectRoot is inside dataDir (e.g. Loomi managed workspace
      // `<dataDir>/loomi-products/<uuid>`) or an ancestor (`$HOME`); carve out only `projectReal`
      // when nested inside `dataDir`, plus read-only `<dataDir>/plugin-cli-runtime` for managed CLIs
      // (while keeping `plugin-cli-runtime/dsh-cua` policy/config denied).
      nestedProject = isContainedOrEqual(dataReal, projectReal);
      dataDenyRaw.push(params.dataDir);
      const cliRuntimeDir = join(dataReal, "plugin-cli-runtime");
      if (existsSync(cliRuntimeDir)) {
        extraReadDirs.push(...canonicalizePaths([cliRuntimeDir]));
      }
      const dshCuaDir = join(cliRuntimeDir, "dsh-cua");
      postCarveOutDenyRaw.push(dshCuaDir);
      if (existsSync(dshCuaDir)) {
        dataDenyRaw.push(dshCuaDir);
      }
    }
  }
  const dataDenyDirs = canonicalizePaths(dataDenyRaw);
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
  const tempRoots = canonicalizePaths([
    tmpdir(),
    "/tmp",
    ...(platform === "darwin" ? ["/private/tmp"] : []),
    ...(cleanEnv.TMPDIR ? [cleanEnv.TMPDIR] : []),
  ]);
  const postCarveOutDenyDirs = canonicalizePaths([
    ...postCarveOutDenyRaw,
    ...collectExistingBridgeSocketDirs(tempRoots),
  ]);
  const baseWriteRoots = canonicalizePaths([params.projectRoot, params.cwd, ...tempRoots]);
  const blockedSocketRegexes = collectBlockedBridgeSocketRegexes(tempRoots);
  const explicitWriteDirs = canonicalizePaths((params.extraWriteDirs ?? []).filter((d) => existsSync(d)));
  if (nestedProject) {
    extraReadDirs.push(projectReal);
    explicitWriteDirs.push(projectReal);
  }
  let isolatedTmpDir: string | null = null;
  if (
    params.isolateSelectedInputs &&
    (platform === "darwin" || platform === "linux") &&
    (readOnlyFiles.length > 0 || previousInputs.length > 0)
  ) {
    try {
      isolatedTmpDir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-sbx-tmp-")));
      cleanEnv.TMPDIR = isolatedTmpDir;
      cleanEnv.TMP = isolatedTmpDir;
      cleanEnv.TEMP = isolatedTmpDir;
      extraReadDirs.push(isolatedTmpDir);
      explicitWriteDirs.push(isolatedTmpDir);
    } catch {
      isolatedTmpDir = null;
    }
  }
  const cleanupIsolatedTmp = isolatedTmpDir
    ? () => {
        if (isolatedTmpDir) {
          const dir = isolatedTmpDir;
          isolatedTmpDir = null;
          void moveToSystemTrash(dir).catch(() => {});
        }
      }
    : undefined;

  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = buildSeatbeltProfile({
      baseWriteRoots,
      explicitWriteDirs,
      dataDenyDirs,
      postCarveOutDenyDirs,
      blockedSocketRegexes,
      sensitiveDirs,
      sensitiveFiles,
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
      ...(cleanupIsolatedTmp ? { cleanup: cleanupIsolatedTmp } : {}),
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
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--new-session",
        "--die-with-parent",
      ];
      if (existsSync("/dev/shm")) {
        bwrapArgs.push("--tmpfs", "/dev/shm");
      }
      const existingSensitiveFiles = sensitiveFiles.filter((file) => {
        try {
          return lstatSync(file).isFile();
        } catch {
          return false;
        }
      });
      bwrapArgs.push(
        ...buildBwrapMountArgs({
          extraReadDirs: realNonSymlinkDirs(extraReadDirs),
          readOnlyFiles,
          previousInputs,
          selectedInputRoot: params.isolateSelectedInputs ? projectReal : undefined,
          baseWriteRoots: realNonSymlinkDirs(baseWriteRoots),
          explicitWriteDirs: realNonSymlinkDirs(explicitWriteDirs),
          dataDenyDirs: realNonSymlinkDirs(dataDenyDirs),
          postCarveOutDenyDirs: realNonSymlinkDirs(postCarveOutDenyDirs),
          sensitiveDirs: realNonSymlinkDirs(sensitiveDirs),
          sensitiveFiles: existingSensitiveFiles,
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
        ...(cleanupIsolatedTmp ? { cleanup: cleanupIsolatedTmp } : {}),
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
    ...(cleanupIsolatedTmp ? { cleanup: cleanupIsolatedTmp } : {}),
  };
}
