import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import type { JobRegistry } from "./JobRegistry.js";
import { isSafePythonPackageSpec } from "./PortableRuntimeManifest.js";
import type { PortableRuntimeService } from "./PortableRuntimeService.js";

export const PORTABLE_PYTHON_TOOL_NAME = "veloom_run_python";

export const PORTABLE_PYTHON_TOOL_DEFINITION: ApiToolDefinition = {
  name: PORTABLE_PYTHON_TOOL_NAME,
  kind: "execute",
  concurrencySafe: false,
  timeoutMs: 300_000,
  description:
    "Run a Python script inside Veloom's isolated portable uv/Python 3.12 environment (cwd locked to projectRoot, preinstalled with duckdb, pandas, openpyxl, xlrd, numpy, scipy, pdfplumber, pypdf, python-docx, python-pptx, pillow, matplotlib), or install extra PyPI packages into that isolated venv (requires approval). Long scripts (>2s) automatically hand off to the background job queue.",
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
  projectRoot: string;
  sessionId?: string;
  jobRegistry?: JobRegistry;
  runtimeService?: PortableRuntimeService;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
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

  if (!(await svc.isReady())) {
    return {
      outputText: JSON.stringify(
        {
          ready: false,
          actionRequired: "enable_portable_runtime",
          settingsPath: "设置 → 数据与环境 → 网络与环境 → 便携数据分析运行时",
          message:
            "本机便携数据分析与脚本运行时尚未启用。你可以提示用户前往「设置 → 数据与环境 → 网络与环境」一键启用便携 Python 运行时（约 165 MB，独立隔离不污染系统），完成后即可执行脚本分析。",
        },
        null,
        2
      ),
    };
  }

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
    const approved = await ctx.permit({
      title: `在隔离 Python 环境中安装扩展包：${rawPkgs.join(", ")}`,
      kind: "execute",
      summary: `uv pip install ${rawPkgs.join(" ")}（仅安装在 Veloom 独立 venv 内，不触碰系统 Python）`,
      permKey: `portable-py:pip:${rawPkgs.join(",")}`,
      onceOnly: true,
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

  const preview = scriptPath
    ? `python ${scriptPath}`
    : code!.split(/\r?\n/).slice(0, 6).join("\n").slice(0, 320);

  const approved = await ctx.permit({
    title: scriptPath ? `运行便携 Python 脚本：${scriptPath}` : "运行便携 Python 分析脚本",
    kind: "execute",
    summary: `工作目录：${ctx.projectRoot}\n${preview}`,
    permKey: `portable-py:run:${ctx.projectRoot}:${scriptPath || "inline"}`,
  });
  if (!approved) return ctx.denied();

  const res = await svc.runPython({
    projectRoot: ctx.projectRoot,
    code,
    scriptPath,
    args: Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === "string") : undefined,
    timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
    sessionId: ctx.sessionId,
    jobRegistry: ctx.jobRegistry,
    signal: ctx.signal,
    label: typeof args.label === "string" ? args.label.trim().slice(0, 80) : undefined,
  });

  if (res.backgrounded && res.jobId) {
    return {
      outputText: JSON.stringify(
        {
          ok: true,
          backgrounded: true,
          jobId: res.jobId,
          message:
            "脚本执行超过 2 秒，已自动转入后台任务队列。可用 veloom_job_output 读取实时输出或等待完成。",
          initialStdout: res.stdout || "",
          initialStderr: res.stderr || "",
        },
        null,
        2
      ),
    };
  }

  return {
    isError: !res.ok,
    outputText: JSON.stringify(
      {
        ok: res.ok,
        exitCode: res.exitCode ?? null,
        stdout: res.stdout || "",
        stderr: res.stderr || "",
        ...(res.error ? { error: res.error } : {}),
      },
      null,
      2
    ),
  };
}
