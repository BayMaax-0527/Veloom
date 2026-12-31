import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { stripAnsiAndControls } from "@veloom/shared/OutputWindowing.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type {
  PortableRuntimeProgress,
  PortableRuntimeSource,
  PortableRuntimeStatus,
} from "@veloom/shared/Types.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import type { JobRegistry } from "./JobRegistry.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { prepareSandboxedCommand } from "./OsSandboxRunner.js";
import { syncPortableOfficeKit } from "./PortableOfficeKit.js";
import { PortableRuntimeInstaller } from "./PortableRuntimeInstaller.js";
import {
  buildIsolatedPythonEnv,
  PORTABLE_CORE_PACKAGES,
  PORTABLE_PYTHON_VERSION,
} from "./PortableRuntimeManifest.js";

import { pythonReadOnlyInputs, SessionScratchWorkspace } from "./SessionScratchWorkspace.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const BACKGROUND_HANDOFF_MS = 2_000;
const MAX_OUTPUT_CHARS = 32_000;

export { safeSliceUtf16 };

export interface PortableRuntimeServiceHost {
  dataDir: string;
  fetchImpl: typeof fetch;
  emitInstallProgress: (progress: PortableRuntimeProgress) => void;
  resolveProxyEnv?: (targetUrl: string) => Promise<Record<string, string>>;
  resolvePythonLaunch?: (pythonPath: string, args: string[]) => { command: string; args: string[] };
}

export interface RunPortablePythonInput {
  projectRoot: string;
  code?: string;
  scriptPath?: string;
  args?: string[];
  timeoutMs?: number;
  sessionId?: string;
  runId?: string;
  replication?: boolean;
  requireNetworkIsolation?: boolean;
  rehearsal?: boolean;
  authorizedLocalPaths?: ReadonlySet<string>;
  sessionAttachmentPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  jobRegistry?: JobRegistry;
  signal?: AbortSignal;
  label?: string;
  protectedFilePatterns?: string[];
  onComplete?: (backgrounded?: boolean) => void;
}

export interface RunPortablePythonResult {
  ok: boolean;
  ready: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  backgrounded?: boolean;
  jobId?: string;
  error?: string;
}

export class PortableRuntimeService {
  private readonly host: PortableRuntimeServiceHost;
  readonly scratch: SessionScratchWorkspace;
  readonly installer: PortableRuntimeInstaller;
  private readonly activeRuns = new Map<ChildProcess, () => void>();
  private disposed = false;
  private removing = false;

  constructor(host: PortableRuntimeServiceHost) {
    this.host = host;
    this.scratch = new SessionScratchWorkspace(host.dataDir);
    this.installer = new PortableRuntimeInstaller(host.dataDir, {
      fetchImpl: host.fetchImpl,
      resolveProxyEnv: host.resolveProxyEnv,
    });
  }

  private terminateRuns() {
    return Promise.all(
      [...this.activeRuns].map(
        ([child, stop]) =>
          new Promise<void>((resolve) => {
            child.once("close", () => resolve());
            stop();
          })
      )
    );
  }

  getDataDir(): string {
    return this.host.dataDir;
  }

  async getStatus(): Promise<PortableRuntimeStatus> {
    return this.installer.inspectStatus();
  }

  async isReady(): Promise<boolean> {
    return this.installer.isReady();
  }

  async install(source: PortableRuntimeSource = "auto") {
    const res = await this.installer.install(source, (progress) => {
      this.host.emitInstallProgress(progress);
    });
    const status = await this.getStatus();
    return { ...res, status };
  }

  cancelInstall(): void {
    this.installer.cancel();
  }

  async uninstall() {
    this.removing = true;
    try {
      await this.terminateRuns();
      const res = await this.installer.uninstall();
      const status = await this.getStatus();
      return { ...res, status };
    } finally {
      this.removing = false;
    }
  }

  async installPackages(
    packages: readonly string[],
    source: PortableRuntimeSource = "auto",
    signal?: AbortSignal
  ) {
    return this.installer.installExtraPackages(packages, source, signal);
  }

  async buildSystemPromptHint(loomi = false): Promise<string | null> {
    if (!(await this.isReady())) return null;
    const status = await this.getStatus();
    const pkgs = status.installedPackages.length > 0 ? status.installedPackages : [...PORTABLE_CORE_PACKAGES];
    return [
      `本机便携隔离 Python ${PORTABLE_PYTHON_VERSION} 分析运行时已就绪（工具：veloom_run_python，隔离 venv，预装：${pkgs.join("、")}）。`,
      "同一任务的多次调用可通过 os.environ['VELOOM_SCRATCH_DIR'] 读写中间表、DuckDB、普查与差异记录。交付文件写入工作区。后台脚本先用 veloom_job_output 确认完成，再读取产物。",
      `需要大表清洗/多表对账/统计绘图、复杂 PDF 跨页抽表、图片批量脱敏压缩或批量文件整理时，优先调用 veloom_run_python 现场编写一次性脚本执行，${loomi ? "完成后用 veloom_present 交付成果。" : `产物保存到新文件或「${SPACE_INBOX_DIR_NAME}/」后用 veloom_present_files 交付。`}`,
    ].join("\n");
  }

  async runPython(input: RunPortablePythonInput): Promise<RunPortablePythonResult> {
    if (this.disposed || this.removing) {
      return { ok: false, ready: true, error: "Portable runtime service has been disposed." };
    }
    if (input.signal?.aborted) {
      return { ok: false, ready: true, error: "Python execution aborted by user." };
    }
    if (!(await this.isReady())) {
      return {
        ok: false,
        ready: false,
        error:
          "便携数据分析运行时尚未启用。请引导用户前往「设置 → 系统与安全 → 运行环境」点击一键启用便携 Python 运行时。",
      };
    }

    const scratch =
      input.sessionId && input.runId ? await this.scratch.acquire(input.sessionId, input.runId) : null;
    let deferred = false;
    try {
      const result = await this.executeScript(
        {
          ...input,
          onComplete: (background) => {
            if (background) scratch?.release();
            input.onComplete?.(background);
          },
        },
        scratch?.dir
      );
      deferred = Boolean(result.backgrounded);
      return result;
    } finally {
      if (!deferred) scratch?.release();
    }
  }

  private async executeScript(
    input: RunPortablePythonInput,
    scratchDir?: string
  ): Promise<RunPortablePythonResult> {
    const readOnlyFiles = await pythonReadOnlyInputs(
      input.authorizedLocalPaths,
      input.projectRoot,
      this.host.dataDir,
      input.protectedFilePatterns,
      input.replication
    );
    const paths = this.installer.getPaths();
    await syncPortableOfficeKit(paths);
    const env = buildIsolatedPythonEnv(paths);
    if (scratchDir) {
      env.VELOOM_SCRATCH_DIR = scratchDir;
      if (input.replication) env.TMPDIR = env.TMP = env.TEMP = scratchDir;
    }
    const handoffMs = input.replication ? 20_000 : BACKGROUND_HANDOFF_MS;
    const timeoutMs = Math.max(
      2_000,
      Math.min(MAX_TIMEOUT_MS, Math.floor(Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS))
    );
    const args = Array.isArray(input.args)
      ? input.args.filter((a): a is string => typeof a === "string")
      : [];
    const extraArgs =
      input.replication && input.sessionId && input.runId
        ? this.scratch.inputArguments(input.sessionId, input.runId, args)
        : args;

    let scriptFile: string;
    let tempScriptPath: string | null = null;
    if (input.scriptPath?.trim()) {
      scriptFile = await resolveProjectPath(input.projectRoot, input.scriptPath.trim(), false);
      const info = await stat(scriptFile);
      if (!info.isFile()) {
        return { ok: false, ready: true, error: `Script path is not a regular file: ${input.scriptPath}` };
      }
      const allowedDataSubdirs =
        normalizePathForCompare(input.projectRoot) !== normalizePathForCompare(this.host.dataDir)
          ? [input.projectRoot]
          : undefined;
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: scriptFile,
        dataDir: this.host.dataDir,
        allowedDataSubdirs,
        protectedFilePatterns: input.protectedFilePatterns,
      });
      if (blocked.blocked) {
        return { ok: false, ready: true, error: `Access blocked for protected file (${blocked.reason}).` };
      }
    } else if (input.code?.trim()) {
      // Isolate inline script files from installer's `.tmp` directory so concurrent install/cancel cleanup never races.
      const scriptsTmpDir = join(paths.rootDir, "scripts-tmp");
      await mkdir(scriptsTmpDir, { recursive: true });
      tempScriptPath = join(scriptsTmpDir, `run-${randomUUID()}.py`);
      await writeFile(tempScriptPath, input.code, "utf8");
      scriptFile = tempScriptPath;
    } else {
      return { ok: false, ready: true, error: "Either 'code' or 'scriptPath' is required." };
    }

    const cleanupTemp = () => {
      if (tempScriptPath) {
        const p = tempScriptPath;
        tempScriptPath = null;
        void rm(p, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
      }
    };

    if (this.disposed || this.removing || input.signal?.aborted) {
      cleanupTemp();
      return {
        ok: false,
        ready: true,
        error:
          this.disposed || this.removing
            ? "Portable runtime service has been disposed."
            : "Python execution aborted by user.",
      };
    }

    const pythonLaunch = this.host.resolvePythonLaunch
      ? this.host.resolvePythonLaunch(paths.venvPythonPath, ["-Pu", scriptFile, ...extraArgs])
      : { command: paths.venvPythonPath, args: ["-Pu", scriptFile, ...extraArgs] };
    const cwd = input.rehearsal && scratchDir ? scratchDir : input.projectRoot;
    const sandboxed = prepareSandboxedCommand({
      command: pythonLaunch.command,
      args: pythonLaunch.args,
      cwd,
      projectRoot: input.projectRoot,
      dataDir: this.host.dataDir,
      env,
      allowNetwork: false,
      readOnlyFiles,
      isolateSelectedInputs: input.replication,
      sessionAttachmentPaths: input.sessionAttachmentPaths,
      readOnlyMountDirs: input.readOnlyMountDirs,
      extraReadDirs: scratchDir ? [paths.rootDir, scratchDir] : [paths.rootDir],
      extraWriteDirs: scratchDir ? [scratchDir] : [],
      extraAllowedEnvKeys: scratchDir ? new Set(["VELOOM_SCRATCH_DIR"]) : undefined,
    });
    const cleanupAll = () => {
      cleanupTemp();
      sandboxed.cleanup?.();
    };
    if (input.requireNetworkIsolation && sandboxed.mode !== "seatbelt" && sandboxed.mode !== "bwrap") {
      cleanupAll();
      return { ok: false, ready: true, error: "本机无法提供本轮所需的网络隔离。" };
    }

    return await new Promise<RunPortablePythonResult>((resolvePromise) => {
      // `-Pu` enables BOTH `-P` (safe sys.path, prevents workspace `.py` modules from shadowing stdlib/venv)
      // and `-u` (unbuffered stdio) as a single flag token.
      let child: ChildProcess;
      try {
        child = spawn(sandboxed.command, sandboxed.args, {
          cwd,
          env: sandboxed.env,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        cleanupAll();
        throw err;
      }

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdout = "";
      let stderr = "";
      let settled = false;
      let handedToJob = false;
      let attachedJobId: string | null = null;

      const clipped: Pick<RunPortablePythonResult, "stdoutTruncated" | "stderrTruncated"> = {};
      const trimAppend = (cur: string, chunk: string, channel: keyof typeof clipped): string => {
        const next = cur + chunk;
        if (next.length <= MAX_OUTPUT_CHARS) return next;
        clipped[channel] = true;
        return safeSliceUtf16(next, next.length - MAX_OUTPUT_CHARS);
      };

      const onStdout = (chunk: Buffer) => {
        if (handedToJob) return;
        stdout = trimAppend(stdout, stdoutDecoder.write(chunk), "stdoutTruncated");
      };
      const onStderr = (chunk: Buffer) => {
        if (handedToJob) return;
        stderr = trimAppend(stderr, stderrDecoder.write(chunk), "stderrTruncated");
      };
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);

      // A handoff settles the tool call, not the process. Hold the run and
      // scratch until close, including the SIGTERM grace period.
      let stopReason: string | undefined;
      const stop = (reason: string) => {
        if (stopReason) return;
        stopReason = reason;
        killProcessTree(child);
      };
      const hardTimeoutTimer = setTimeout(
        () => stop(`Python execution timed out after ${Math.round(timeoutMs / 1000)}s.`),
        timeoutMs
      );
      hardTimeoutTimer.unref();
      this.activeRuns.set(child, () => {
        if (stopReason) return;
        if (attachedJobId && input.jobRegistry) input.jobRegistry.killJob(attachedJobId);
        else stop("Portable runtime service disposed.");
      });

      const finish = (result: RunPortablePythonResult) => {
        if (settled) return;
        settled = true;
        if (!handedToJob) clearTimeout(hardTimeoutTimer);
        if (handoffTimer) clearTimeout(handoffTimer);
        input.signal?.removeEventListener("abort", onAbort);
        resolvePromise(result);
      };

      const onAbort = () => stop("Python execution aborted by user.");
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const handoffTimer =
        input.jobRegistry && input.sessionId && timeoutMs > handoffMs
          ? setTimeout(() => {
              if (settled || stopReason || child.exitCode !== null || child.killed) return;
              handedToJob = true;
              child.stdout?.off("data", onStdout);
              child.stderr?.off("data", onStderr);
              const initOut = trimAppend(stdout, stdoutDecoder.end(), "stdoutTruncated");
              const initErr = trimAppend(stderr, stderrDecoder.end(), "stderrTruncated");
              const job = input.jobRegistry!.attachProcessJob({
                sessionId: input.sessionId!,
                runId: input.runId,
                replication: input.replication,
                label: input.label || "Python 数据分析脚本",
                command: `python ${input.scriptPath?.trim() || "<inline-script>"}`,
                cwd,
                child,
                initialStdout: initOut,
                initialStderr: initErr,
                getFailureReason: () => stopReason,
              });
              attachedJobId = job.id;
              finish({
                ok: true,
                ready: true,
                backgrounded: true,
                ...clipped,
                jobId: job.id,
                stdout: initOut,
                stderr: initErr,
              });
            }, handoffMs)
          : null;

      child.once("error", (err) => {
        stopReason ??= err.message;
      });

      child.once("close", (code) => {
        this.activeRuns.delete(child);
        clearTimeout(hardTimeoutTimer);
        cleanupAll();
        input.onComplete?.(handedToJob);
        if (handedToJob) return;
        const finalOut = stripAnsiAndControls(trimAppend(stdout, stdoutDecoder.end(), "stdoutTruncated"));
        const finalErr = stripAnsiAndControls(trimAppend(stderr, stderrDecoder.end(), "stderrTruncated"));
        finish({
          ok: !stopReason && code === 0,
          ready: true,
          exitCode: code,
          ...clipped,
          stdout: finalOut,
          stderr: finalErr,
          ...(stopReason || code !== 0
            ? { error: stopReason || finalErr.trim() || `Python exited with code ${code ?? "unknown"}` }
            : {}),
        });
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.installer.cancel();
    void this.terminateRuns();
  }
}
