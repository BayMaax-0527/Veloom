import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, realpath, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { sofficeSemaphore } from "./LocalMediaLimiter.js";
import { officeFontEnvironment } from "./OfficePreview.js";

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const PROCESS_KILL_GRACE_MS = 1500;

export interface IsolatedProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface RunProcessIsolatedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
}

// bwrap --new-session creates a second process group. Signalling the monitor
// can strand the script or interrupt its cleanup. Only the monitor writes fd 3,
// which it closes before the sandboxed command executes.
const sandboxGroups = new WeakMap<ChildProcess, number>();

export function spawnWorkspaceProcess(
  launch: {
    command: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    mode?: import("./OsSandboxRunner.js").OsSandboxMode;
  },
  cwd: string
) {
  const bubblewrap = launch.mode === "bwrap";
  const child = spawn(launch.command, bubblewrap ? ["--info-fd", "3", ...launch.args] : launch.args, {
    cwd,
    env: launch.env,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: bubblewrap ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
  });
  const info = child.stdio[3];
  if (bubblewrap && info && "readable" in info) {
    void json(info).then(
      (data) => {
        const group = (data as { "child-pid"?: number } | null)?.["child-pid"];
        if (group && Number.isSafeInteger(group) && group > 1) sandboxGroups.set(child, group);
      },
      () => {
        /* Launch interrupted before the monitor finished its report. */
      }
    );
  }
  return child;
}

/**
 * Cross-platform process-tree termination:
 * - Unix: signals the detached process group (`-pid`) with SIGTERM, escalating to SIGKILL after grace period.
 * - Windows: invokes `taskkill /pid <pid> /t /f` to terminate the full process tree.
 */
export function killProcessTree(child: ChildProcess, graceMs = PROCESS_KILL_GRACE_MS): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
    return;
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    const group = sandboxGroups.get(child);
    if (group) {
      try {
        process.kill(-group, signal);
        return;
      } catch {
        // The monitor can report a PID before the child has called setsid().
      }
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* already exited */
      }
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) signalGroup("SIGKILL");
  }, graceMs);
  timer.unref?.();
}

export async function runProcessIsolated(
  command: string,
  args: readonly string[],
  options: RunProcessIsolatedOptions = {}
): Promise<IsolatedProcessResult> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  options.signal?.throwIfAborted();

  const env = options.env ?? process.env;
  const launch = resolveSafeSpawnCommand(command, args, env);
  return await new Promise<IsolatedProcessResult>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const appendBounded = (chunks: Buffer[], current: number, data: Buffer): number => {
      if (current >= maxOutputBytes) return current;
      const slice =
        current + data.length > maxOutputBytes ? data.subarray(0, maxOutputBytes - current) : data;
      chunks.push(slice);
      return current + slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            timedOut = true;
            killProcessTree(child);
          }, timeoutMs)
        : null;
    timer?.unref?.();

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killProcessTree(child);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    });
  });
}

export interface ConvertIsolatedParams {
  sofficePath: string;
  inputPath: string;
  convertTo: string;
  outDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ConvertIsolatedResult {
  outputPath: string;
  stdout: string;
  stderr: string;
}

/**
 * Runs headless LibreOffice with an isolated per-invocation profile directory,
 * macOS CJK fontconfig environment (`officeFontEnvironment`), and cross-platform
 * process-group timeout/abort kill protection.
 */
export async function convertIsolated(params: ConvertIsolatedParams): Promise<ConvertIsolatedResult> {
  const { sofficePath, inputPath, convertTo, outDir, timeoutMs = 45_000, signal } = params;
  return await sofficeSemaphore.run(async () => {
    const profileParent = join(outDir, `.lo-profile-${randomUUID().slice(0, 8)}`);
    const profileDir = join(profileParent, "user");
    await mkdir(profileDir, { recursive: true });

    const canonicalProfileDir = await realpath(profileDir).catch(() => profileDir);

    try {
      const fontEnv = await officeFontEnvironment(profileParent);
      const res = await runProcessIsolated(
        sofficePath,
        [
          "--headless",
          "--nologo",
          "--nodefault",
          "--nolockcheck",
          "--norestore",
          `-env:UserInstallation=${pathToFileURL(canonicalProfileDir).href}`,
          "--convert-to",
          convertTo,
          "--outdir",
          outDir,
          inputPath,
        ],
        {
          env: fontEnv ?? process.env,
          timeoutMs,
          signal,
        }
      );

      if (res.aborted) {
        throw signal?.reason instanceof Error ? signal.reason : new Error("LibreOffice conversion cancelled");
      }
      if (res.timedOut) {
        throw new Error(`LibreOffice conversion timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout).trim().slice(0, 400);
        throw new Error(`LibreOffice exited with code ${res.exitCode}${detail ? `: ${detail}` : ""}`);
      }

      const baseFormat = convertTo.split(":")[0]!.toLowerCase();
      const stem = basename(inputPath, extname(inputPath));
      const expectedPath = join(outDir, `${stem}.${baseFormat}`);
      await access(expectedPath);
      return {
        outputPath: expectedPath,
        stdout: res.stdout,
        stderr: res.stderr,
      };
    } finally {
      await rm(profileParent, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  }, signal);
}

let cachedPdftoppmPath: string | null | undefined;

export function resetPdftoppmBinaryCache(): void {
  cachedPdftoppmPath = undefined;
}

export async function findPdftoppmBinary(forceRefresh = false): Promise<string | null> {
  if (forceRefresh) cachedPdftoppmPath = undefined;
  if (cachedPdftoppmPath !== undefined) return cachedPdftoppmPath;

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\poppler\\Library\\bin\\pdftoppm.exe",
          "C:\\Program Files\\poppler\\bin\\pdftoppm.exe",
        ]
      : ["/opt/homebrew/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/usr/bin/pdftoppm"];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      cachedPdftoppmPath = candidate;
      return candidate;
    } catch {
      // continue
    }
  }

  try {
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, ["pdftoppm"], {
      timeout: 2500,
      windowsHide: true,
    });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    cachedPdftoppmPath = found;
    return found;
  } catch {
    cachedPdftoppmPath = null;
    return null;
  }
}

export async function findMacRasterizerBinary(): Promise<{ kind: "sips" | "qlmanage"; path: string } | null> {
  if (process.platform !== "darwin") return null;
  for (const candidate of [
    { kind: "sips" as const, path: "/usr/bin/sips" },
    { kind: "qlmanage" as const, path: "/usr/bin/qlmanage" },
  ]) {
    try {
      await access(candidate.path);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}
