import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripAnsiAndControls } from "@veloom/shared/OutputWindowing.js";
import { safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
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
import { PortableRuntimeInstaller } from "./PortableRuntimeInstaller.js";
import {
  buildIsolatedPythonEnv,
  PORTABLE_CORE_PACKAGES,
  PORTABLE_PYTHON_VERSION,
} from "./PortableRuntimeManifest.js";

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
  backgrounded?: boolean;
  jobId?: string;
  error?: string;
}

export class PortableRuntimeService {
  private readonly host: PortableRuntimeServiceHost;
  readonly installer: PortableRuntimeInstaller;
  private readonly activeForegroundRuns = new Set<{ abort: () => void }>();
  private disposed = false;

  constructor(host: PortableRuntimeServiceHost) {
    this.host = host;
    this.installer = new PortableRuntimeInstaller(host.dataDir, {
      fetchImpl: host.fetchImpl,
      resolveProxyEnv: host.resolveProxyEnv,
    });
  }

  private terminateForegroundRuns(): void {
    for (const run of Array.from(this.activeForegroundRuns)) {
      this.activeForegroundRuns.delete(run);
      run.abort();
    }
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
    this.terminateForegroundRuns();
    const res = await this.installer.uninstall();
    const status = await this.getStatus();
    return { ...res, status };
  }

  async installPackages(
    packages: readonly string[],
    source: PortableRuntimeSource = "auto",
    signal?: AbortSignal
  ) {
    return this.installer.installExtraPackages(packages, source, signal);
  }

  async buildSystemPromptHint(): Promise<string | null> {
    if (!(await this.isReady())) return null;
    const status = await this.getStatus();
    const pkgs = status.installedPackages.length > 0 ? status.installedPackages : [...PORTABLE_CORE_PACKAGES];
    return [
      `本机便携隔离 Python ${PORTABLE_PYTHON_VERSION} 分析运行时已就绪（工具：veloom_run_python，隔离 venv，预装：${pkgs.join("、")}）。`,
      `需要大表清洗/多表对账/统计绘图、复杂 PDF 跨页抽表、图片批量脱敏压缩或批量文件整理时，优先调用 veloom_run_python 现场编写一次性脚本执行，产物保存到新文件或「${SPACE_INBOX_DIR_NAME}/」后用 veloom_present_files 交付。`,
    ].join("\n");
  }

  async runPython(input: RunPortablePythonInput): Promise<RunPortablePythonResult> {
    if (this.disposed) {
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

    const paths = this.installer.getPaths();
    const proxyEnv = this.host.resolveProxyEnv
      ? await this.host.resolveProxyEnv("https://pypi.org/simple").catch(() => ({}))
      : {};
    const env = buildIsolatedPythonEnv(paths, process.env, proxyEnv);
    const timeoutMs = Math.max(
      2_000,
      Math.min(MAX_TIMEOUT_MS, Math.floor(Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS))
    );
    const extraArgs = Array.isArray(input.args)
      ? input.args.filter((a): a is string => typeof a === "string").slice(0, 64)
      : [];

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

    if (this.disposed || input.signal?.aborted) {
      cleanupTemp();
      return {
        ok: false,
        ready: true,
        error: this.disposed
          ? "Portable runtime service has been disposed."
          : "Python execution aborted by user.",
      };
    }

    const pythonLaunch = this.host.resolvePythonLaunch
      ? this.host.resolvePythonLaunch(paths.venvPythonPath, ["-Pu", scriptFile, ...extraArgs])
      : { command: paths.venvPythonPath, args: ["-Pu", scriptFile, ...extraArgs] };
    const sandboxed = prepareSandboxedCommand({
      command: pythonLaunch.command,
      args: pythonLaunch.args,
      cwd: input.projectRoot,
      projectRoot: input.projectRoot,
      dataDir: this.host.dataDir,
      env,
      allowNetwork: false,
      extraReadDirs: [paths.rootDir],
    });
    const cleanupAll = () => {
      cleanupTemp();
      sandboxed.cleanup?.();
    };

    return await new Promise<RunPortablePythonResult>((resolvePromise) => {
      // `-Pu` enables BOTH `-P` (safe sys.path, prevents workspace `.py` modules from shadowing stdlib/venv)
      // and `-u` (unbuffered stdio) as a single flag token.
      const child = spawn(sandboxed.command, sandboxed.args, {
        cwd: input.projectRoot,
        env: sandboxed.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdout = "";
      let stderr = "";
      let settled = false;
      let handedToJob = false;
      let attachedJobId: string | null = null;

      const trimAppend = (cur: string, chunk: string): string => {
        const next = cur + chunk;
        return next.length > MAX_OUTPUT_CHARS ? safeSliceUtf16(next, next.length - MAX_OUTPUT_CHARS) : next;
      };

      const onStdout = (chunk: Buffer) => {
        if (handedToJob) return;
        stdout = trimAppend(stdout, stdoutDecoder.write(chunk));
      };
      const onStderr = (chunk: Buffer) => {
        if (handedToJob) return;
        stderr = trimAppend(stderr, stderrDecoder.write(chunk));
      };
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);

      // Keep hard execution timeout alive even after background JobRegistry handoff
      const hardTimeoutTimer = setTimeout(() => {
        if (handedToJob && attachedJobId && input.jobRegistry) {
          input.jobRegistry.killJob(attachedJobId);
          return;
        }
        if (settled) return;
        killProcessTree(child);
        cleanupAll();
        finish({
          ok: false,
          ready: true,
          stdout: trimAppend(stdout, stdoutDecoder.end()),
          stderr: trimAppend(stderr, stderrDecoder.end()),
          error: `Python execution timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      }, timeoutMs);
      hardTimeoutTimer.unref();

      const foregroundHandle = {
        abort: () => {
          killProcessTree(child);
          cleanupAll();
          finish({ ok: false, ready: true, error: "Portable runtime service disposed." });
        },
      };
      this.activeForegroundRuns.add(foregroundHandle);

      const finish = (result: RunPortablePythonResult) => {
        if (settled) return;
        settled = true;
        this.activeForegroundRuns.delete(foregroundHandle);
        if (!handedToJob) clearTimeout(hardTimeoutTimer);
        if (handoffTimer) clearTimeout(handoffTimer);
        input.signal?.removeEventListener("abort", onAbort);
        resolvePromise(result);
      };

      const onAbort = () => {
        killProcessTree(child);
        cleanupAll();
        finish({ ok: false, ready: true, error: "Python execution aborted by user." });
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const handoffTimer =
        input.jobRegistry && input.sessionId && timeoutMs > BACKGROUND_HANDOFF_MS
          ? setTimeout(() => {
              if (settled || child.exitCode !== null || child.killed) return;
              handedToJob = true;
              this.activeForegroundRuns.delete(foregroundHandle);
              child.stdout?.off("data", onStdout);
              child.stderr?.off("data", onStderr);
              const initOut = trimAppend(stdout, stdoutDecoder.end());
              const initErr = trimAppend(stderr, stderrDecoder.end());
              const job = input.jobRegistry!.attachProcessJob({
                sessionId: input.sessionId!,
                label: input.label || "Python 数据分析脚本",
                command: `python ${input.scriptPath?.trim() || "<inline-script>"}`,
                cwd: input.projectRoot,
                child,
                initialStdout: initOut,
                initialStderr: initErr,
              });
              attachedJobId = job.id;
              finish({
                ok: true,
                ready: true,
                backgrounded: true,
                jobId: job.id,
                stdout: initOut,
                stderr: initErr,
              });
            }, BACKGROUND_HANDOFF_MS)
          : null;

      child.once("error", (err) => {
        clearTimeout(hardTimeoutTimer);
        cleanupAll();
        finish({ ok: false, ready: true, stdout, stderr, error: err.message });
      });

      child.once("close", (code) => {
        clearTimeout(hardTimeoutTimer);
        cleanupAll();
        input.onComplete?.(handedToJob);
        if (handedToJob) return;
        const finalOut = stripAnsiAndControls(trimAppend(stdout, stdoutDecoder.end()));
        const finalErr = stripAnsiAndControls(trimAppend(stderr, stderrDecoder.end()));
        finish({
          ok: code === 0,
          ready: true,
          exitCode: code,
          stdout: finalOut,
          stderr: finalErr,
          ...(code !== 0 ? { error: finalErr.trim() || `Python exited with code ${code ?? "unknown"}` } : {}),
        });
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.installer.cancel();
    this.terminateForegroundRuns();
  }
}
