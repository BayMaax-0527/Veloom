import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { JobRegistry } from "./JobRegistry.js";
import { hasNativeFileSandbox } from "./OsSandboxRunner.js";
import { isSafePythonPackageSpec } from "./PortableRuntimeManifest.js";
import { type PortableRuntimeService, safeSliceUtf16 } from "./PortableRuntimeService.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

export const PORTABLE_PYTHON_TOOL_NAME = "veloom_run_python";
const MAX_APPROVAL_INLINE_CODE_CHARS = 4_000;
const MAX_SCRIPT_SCAN_BYTES = 256 * 1024;

async function readBoundedScriptForScan(
  resolvedScript: string,
  cuaKillSwitchTripped: boolean
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const fh = await open(resolvedScript, "r");
  try {
    const info = await fh.stat();
    const readLen = Math.min(info.size, MAX_SCRIPT_SCAN_BYTES + 1);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const oversized = info.size > MAX_SCRIPT_SCAN_BYTES || bytesRead > MAX_SCRIPT_SCAN_BYTES;
    const isBinary = slice.includes(0);
    if (cuaKillSwitchTripped && (oversized || isBinary)) {
      return {
        ok: false,
        error: "安全红线拦截：当前会话已触发桌面急停（Kill Switch），拒绝执行二进制或超限大小的脚本文件。",
      };
    }
    return { ok: true, text: isBinary ? "" : slice.subarray(0, MAX_SCRIPT_SCAN_BYTES).toString("utf8") };
  } finally {
    await fh.close().catch(() => {});
  }
}

const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "release"]);

async function snapshotProjectFiles(rootDir: string, maxFiles = 2000): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const walk = async (dir: string, depth: number) => {
    if (depth > 4 || out.size >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (out.size >= maxFiles) break;
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info) out.set(full, info.mtimeMs);
      }
    }
  };
  await walk(rootDir, 0);
  return out;
}

export const PORTABLE_PYTHON_TOOL_DEFINITION: ApiToolDefinition = {
  name: PORTABLE_PYTHON_TOOL_NAME,
  kind: "execute",
  concurrencySafe: false,
  timeoutMs: 300_000,
  description:
    "Run a Python script inside Veloom's isolated portable uv/Python 3.12 environment (cwd is the task scratch directory during /replicate, otherwise projectRoot, preinstalled with duckdb, pandas, openpyxl, xlrd, numpy, scipy, pdfplumber, pypdf, python-docx, python-pptx, pillow, matplotlib), or install extra PyPI packages into that isolated venv (requires approval). Use os.environ['VELOOM_SCRATCH_DIR'] for intermediate files across calls in the same task. Save rehearsal files only in scratch. During /replay save final deliverables in the workspace. Long scripts can return a jobId; retrieve the result with veloom_job_output.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["run", "install_packages"],
        description:
          "Action to perform: 'run' (default) executes Python; 'install_packages' installs extra PyPI packages into the isolated venv",
      },
      code: {
        type: "string",
        description: "Inline Python 3 source code to run (mutually exclusive with scriptPath)",
      },
      scriptPath: {
        type: "string",
        description: "Relative path to an existing .py file inside the workspace",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description: "Optional command-line arguments passed to the Python script",
      },
      packages: {
        type: "array",
        items: { type: "string" },
        description: "PyPI package names to install when action='install_packages'",
      },
      label: {
        type: "string",
        description: "Short human-readable label for background job tracking",
      },
      timeoutMs: {
        type: "number",
        description: "Execution timeout in milliseconds (default 60000, max 300000)",
      },
    },
  },
};

export interface PortablePythonToolContext {
  localOnly?: boolean;
  /** A clean rehearsal executes in its own directory under the initiating session's approval. */
  approvalScope?: { sessionId: string; projectRoot: string };
  projectRoot: string;
  dataDir?: string | null;
  sessionId?: string;
  runId?: string;
  isCuaKillSwitchTripped?: () => boolean;
  authorizedLocalPaths?: ReadonlySet<string>;
  sessionAttachmentPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  replication?: boolean;
  rehearsal?: boolean;
  jobRegistry?: JobRegistry;
  runtimeService?: PortableRuntimeService;
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite?: (absPath: string) => void;
}

export function formatPythonApprovalSummary(params: {
  projectRoot: string;
  scriptPath?: string;
  code?: string;
  args: readonly string[];
}): string {
  const lines: string[] = [`工作目录：${params.projectRoot}`];
  if (params.scriptPath) {
    lines.push(`脚本路径：python ${params.scriptPath}`);
    if (params.args.length > 0) {
      lines.push(`脚本参数：${JSON.stringify(params.args)}`);
    }
    return lines.join("\n");
  }
  const source = params.code ?? "";
  const totalLines = source.length === 0 ? 0 : source.split(/\r?\n/).length;
  const totalBytes = Buffer.byteLength(source, "utf8");
  lines.push(`内联 Python 载荷（共 ${totalLines} 行，${totalBytes} 字节）`);
  if (params.args.length > 0) {
    lines.push(`脚本参数：${JSON.stringify(params.args)}`);
  }
  if (source.length <= MAX_APPROVAL_INLINE_CODE_CHARS) {
    lines.push(source);
  } else {
    const visible = safeSliceUtf16(source, 0, MAX_APPROVAL_INLINE_CODE_CHARS);
    const omittedText = source.slice(visible.length);
    const omittedLines = omittedText.split(/\r?\n/).length;
    const omittedBytes = Buffer.byteLength(omittedText, "utf8");
    lines.push(visible);
    lines.push(
      `... [已截断：省略剩余约 ${omittedLines} 行 / ${omittedBytes} 字节，请完整确认脚本意图后再决定是否允许]`
    );
  }
  return lines.join("\n");
}

export async function executePortablePythonTool(
  args: Record<string, unknown>,
  ctx: PortablePythonToolContext
): Promise<ApiToolExecResult> {
  const svc = ctx.runtimeService;
  if (!svc) {
    return {
      isError: true,
      outputText: "Portable Python runtime service is unavailable in this execution context.",
    };
  }

  const ready = await svc.isReady();
  if (ctx.localOnly && (!ready || args.action === "install_packages")) {
    return { isError: true, outputText: "本轮只可使用已安装的 Python 环境，不允许下载安装或装包。" };
  }
  if (!ready && !ctx.replication) {
    return {
      outputText: JSON.stringify(
        {
          ready: false,
          actionRequired: "enable_portable_runtime",
          settingsPath: "设置 → 系统与安全 → 运行环境 → 便携数据分析运行时",
          message:
            "本机便携数据分析与脚本运行时尚未启用。你可以提示用户前往「设置 → 系统与安全 → 运行环境」一键启用便携 Python 运行时（约 165 MB，独立隔离不污染系统），完成后即可执行脚本分析。",
        },
        null,
        2
      ),
    };
  }

  const enableRuntime = async () => {
    if (ready) return;
    ctx.signal?.throwIfAborted();
    const enable = await ctx.permit({
      title: "启用便携 Python 并继续本次复刻",
      kind: "execute",
      summary:
        "下载并安装独立的 Python 环境和办公分析库（约 165 MB）。本次材料和进度会保留，脚本按原权限运行。",
      permKey: "portable-py:enable",
      onceOnly: true,
      requireLiveConfirm: true,
    });
    if (!enable) return ctx.denied();
    ctx.signal?.throwIfAborted();
    const result = await svc.install("auto");
    if (!result.ok)
      return { isError: true, outputText: result.error ?? "便携运行时未启用，本次进度已保留。" };
    ctx.signal?.throwIfAborted();
  };

  const action = args.action === "install_packages" ? "install_packages" : "run";

  if (action === "install_packages") {
    const rawPkgs = Array.isArray(args.packages)
      ? args.packages.filter((p): p is string => typeof p === "string").map((p) => p.trim())
      : [];
    if (rawPkgs.length === 0) {
      return { isError: true, outputText: "install_packages requires a non-empty 'packages' array." };
    }
    for (const pkg of rawPkgs) {
      if (!isSafePythonPackageSpec(pkg)) {
        return { isError: true, outputText: `Rejected unsafe Python package specifier: "${pkg}".` };
      }
    }
    const failure = await enableRuntime();
    if (failure) return failure;
    const approved = await ctx.permit({
      title: `在隔离 Python 环境中安装扩展包：${rawPkgs.join(", ")}`,
      kind: "execute",
      summary: `uv pip install ${rawPkgs.join(" ")}（仅安装在 Veloom 独立 venv 内，不触碰系统 Python）`,
      permKey: `portable-py:pip:${rawPkgs.join(",")}`,
      onceOnly: true,
      requireLiveConfirm: true,
    });
    if (!approved) return ctx.denied();
    const res = await svc.installPackages(rawPkgs, "auto", ctx.signal);
    if (!res.ok) {
      return { isError: true, outputText: res.error || "Failed to install packages into portable venv." };
    }
    return {
      outputText: JSON.stringify({ ok: true, installed: res.installed }, null, 2),
    };
  }

  const code = typeof args.code === "string" ? args.code : undefined;
  const scriptPath = typeof args.scriptPath === "string" ? args.scriptPath.trim() : undefined;
  if (!code?.trim() && !scriptPath) {
    return { isError: true, outputText: "veloom_run_python requires 'code' or 'scriptPath'." };
  }

  // Validate scriptPath containment & sensitive file protection BEFORE prompting user approval.
  const effectiveDataDir = ctx.dataDir ?? svc.getDataDir?.();
  const cuaKillSwitchTripped = Boolean(ctx.isCuaKillSwitchTripped?.());
  const allowedDataSubdirs =
    effectiveDataDir && normalizePathForCompare(ctx.projectRoot) !== normalizePathForCompare(effectiveDataDir)
      ? [ctx.projectRoot]
      : undefined;
  let scannedScriptText = "";
  if (scriptPath) {
    try {
      const resolvedScript = await resolveProjectPath(ctx.projectRoot, scriptPath, false);
      const info = await stat(resolvedScript);
      if (!info.isFile()) {
        return { isError: true, outputText: `Script path is not a regular file: ${scriptPath}` };
      }
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: resolvedScript,
        dataDir: effectiveDataDir,
        allowedDataSubdirs,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      });
      if (blocked.blocked) {
        return { isError: true, outputText: `Access blocked for protected file (${blocked.reason}).` };
      }
      const scan = await readBoundedScriptForScan(resolvedScript, cuaKillSwitchTripped);
      if (!scan.ok) {
        return { isError: true, outputText: scan.error };
      }
      scannedScriptText = scan.text;
    } catch (err) {
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    }
  }

  const failure = await enableRuntime();
  if (failure) return failure;
  const cleanArgs = Array.isArray(args.args)
    ? args.args.filter((a): a is string => typeof a === "string")
    : [];
  // Enforce Veloom Redlines 2 & 3 on inline Python code, script contents, and script paths before approval/execution.
  const hardDeny = evaluateVeloomHardDeny({
    kind: "execute",
    changedPaths: scriptPath ? [scriptPath] : undefined,
    commandText: [code ?? "", scriptPath ?? "", scannedScriptText, ...cleanArgs].filter(Boolean).join("\n"),
    projectRoot: ctx.projectRoot,
    dataDir: effectiveDataDir,
    allowedDataSubdirs,
    protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    cuaKillSwitchTripped,
  });
  if (hardDeny.deny) {
    return { isError: true, outputText: hardDeny.reason };
  }
  const invocationDigest = createHash("sha256")
    .update(JSON.stringify([scriptPath ?? "", code ?? "", cleanArgs]))
    .digest("hex")
    .slice(0, 16);

  const summary = formatPythonApprovalSummary({
    projectRoot: ctx.rehearsal ? "当前复刻任务的临时目录" : ctx.projectRoot,
    scriptPath,
    code,
    args: cleanArgs,
  });

  const scope = ctx.approvalScope ?? ctx;
  const remember = Boolean(
    ctx.replication &&
      scope.sessionId &&
      scope.projectRoot &&
      ctx.permissionPolicy?.rememberSessionApprovals !== false
  );
  const approved = await ctx.permit({
    title: scriptPath ? `运行便携 Python 脚本：${scriptPath}` : "运行便携 Python 分析脚本",
    kind: "execute",
    summary: [
      remember ? "选择本会话允许后，当前工作区的后续便携 Python 分析脚本可继续运行，不含联网安装。" : "",
      ctx.replication && !hasNativeFileSandbox()
        ? "当前系统未提供脚本的文件访问与联网隔离，分析使用本次材料的独立副本。"
        : "",
      summary,
    ]
      .filter(Boolean)
      .join("\n"),
    permKey: remember
      ? `portable-py:session-run:${JSON.stringify([scope.sessionId, normalizePathForCompare(scope.projectRoot)])}`
      : `portable-py:run:${scope.projectRoot}:${invocationDigest}`,
    onceOnly: !remember,
    allowSessionRemember: remember,
  });
  if (!approved || ctx.signal?.aborted) return ctx.denied();

  const beforeFiles = ctx.onWrite ? await snapshotProjectFiles(ctx.projectRoot) : null;
  let notified = false;
  const notifyWrittenFiles = async (): Promise<void> => {
    if (notified || !ctx.onWrite || !beforeFiles) return;
    notified = true;
    const afterFiles = await snapshotProjectFiles(ctx.projectRoot);
    for (const [absPath, mtime] of afterFiles.entries()) {
      const prevMtime = beforeFiles.get(absPath);
      if (prevMtime === undefined || mtime > prevMtime) {
        ctx.onWrite?.(absPath);
      }
    }
  };

  const res = await svc.runPython({
    projectRoot: ctx.projectRoot,
    code,
    scriptPath,
    args: cleanArgs.length > 0 ? cleanArgs : undefined,
    timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
    sessionId: ctx.sessionId,
    runId: ctx.runId,
    replication: ctx.replication,
    requireNetworkIsolation: ctx.localOnly,
    rehearsal: ctx.rehearsal,
    authorizedLocalPaths: ctx.authorizedLocalPaths,
    sessionAttachmentPaths: ctx.sessionAttachmentPaths,
    readOnlyMountDirs: [
      ...(ctx.readOnlyMountDirs ?? []),
      ...(ctx.permissionPolicy?.trustedExternalReadDirs ?? []),
    ],
    jobRegistry: ctx.jobRegistry,
    signal: ctx.signal,
    label: typeof args.label === "string" ? args.label.trim().slice(0, 80) : undefined,
    protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
    onComplete: (backgrounded) => {
      if (backgrounded) void notifyWrittenFiles();
    },
  });

  if (res.backgrounded && res.jobId) {
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          backgrounded: true,
          jobId: res.jobId,
          message: "脚本已转入后台任务队列。可用 veloom_job_output 读取实时输出或等待完成。",
          stdoutTruncated: res.stdoutTruncated,
          stderrTruncated: res.stderrTruncated,
          initialStdout: res.stdout || "",
          initialStderr: res.stderr || "",
        },
        null,
        2
      ),
    };
  }

  await notifyWrittenFiles();

  return {
    isError: !res.ok,
    outputText: JSON.stringify(
      {
        ok: res.ok,
        exitCode: res.exitCode ?? null,
        stdoutTruncated: res.stdoutTruncated,
        stderrTruncated: res.stderrTruncated,
        stdout: res.stdout || "",
        stderr: res.stderr || "",
        ...(res.error ? { error: res.error } : {}),
      },
      null,
      2
    ),
  };
}
