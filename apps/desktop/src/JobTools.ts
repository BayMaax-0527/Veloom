import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { stripAnsiAndControls, windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import type { JobRegistry } from "./JobRegistry.js";

export const JOB_LIST_TOOL_NAME = "veloom_job_list";
export const JOB_OUTPUT_TOOL_NAME = "veloom_job_output";
export const JOB_KILL_TOOL_NAME = "veloom_job_kill";

export const JOB_TOOL_NAMES = new Set([JOB_LIST_TOOL_NAME, JOB_OUTPUT_TOOL_NAME, JOB_KILL_TOOL_NAME]);

export const JOB_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: JOB_LIST_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    description:
      "List background jobs belonging to the current session, including status, duration, and output byte counts.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: JOB_OUTPUT_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 0,
    description:
      "Read output from a background job in the current session. Tracks a consuming byte cursor by default, or pass an explicit byte `offset`. Set `wait: true` to wait briefly (timeoutSec 1..60, default 15) for new output or completion; automatically releases early if the user steers or cancels.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "Background job ID returned by veloom_run_command or veloom_job_list",
        },
        offset: {
          type: "number",
          description: "Optional 0-based byte offset; omit to continue from the previous read cursor",
        },
        maxBytes: {
          type: "number",
          description: "Optional maximum UTF-8 bytes to return (default 32768)",
        },
        wait: {
          type: "boolean",
          description:
            "Wait for new output or completion if no new bytes are currently ready (default false)",
        },
        timeoutSec: {
          type: "number",
          description: "Wait timeout in seconds when wait=true (clamped 1..60, default 15)",
        },
      },
      required: ["jobId"],
    },
  },
  {
    name: JOB_KILL_TOOL_NAME,
    kind: "execute",
    concurrencySafe: false,
    description: "Terminate a running background job (and its full process group) in the current session.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "Background job ID to terminate",
        },
      },
      required: ["jobId"],
    },
  },
];

export function isJobTool(name: string): boolean {
  return JOB_TOOL_NAMES.has(name);
}

export function buildBackgroundJobsPrompt(): string {
  return [
    "For long-running shell commands (dev servers, test suites, builds), you can pass `background: true` to `veloom_run_command` (or allow foreground commands to auto-detach on timeout).",
    `Inspect and control session background jobs using \`${JOB_LIST_TOOL_NAME}\`, \`${JOB_OUTPUT_TOOL_NAME}\`, and \`${JOB_KILL_TOOL_NAME}\`.`,
  ].join(" ");
}

export interface WorkspaceJobBinding {
  sessionId: string;
  registry: JobRegistry;
}

export async function executeJobTool(
  name: string,
  args: Record<string, unknown>,
  binding: WorkspaceJobBinding,
  signal?: AbortSignal
): Promise<ApiToolExecResult> {
  const { sessionId, registry } = binding;

  if (name === JOB_LIST_TOOL_NAME) {
    const jobs = registry.listJobs(sessionId);
    return {
      outputText: JSON.stringify({ ok: true, count: jobs.length, jobs }, null, 2),
    };
  }

  if (name === JOB_OUTPUT_TOOL_NAME) {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) {
      return { isError: true, outputText: "veloom_job_output requires a non-empty `jobId`." };
    }
    const offset =
      typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 0
        ? args.offset
        : undefined;
    const maxBytes =
      typeof args.maxBytes === "number" && Number.isFinite(args.maxBytes) && args.maxBytes > 0
        ? args.maxBytes
        : undefined;
    const wait = Boolean(args.wait);
    const timeoutSec =
      typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec) ? args.timeoutSec : undefined;

    const result = await registry.readOutput(jobId, {
      sessionId,
      offset,
      maxBytes,
      wait,
      timeoutSec,
      consumeCursor: offset === undefined,
      signal,
    });
    if (!result) {
      return {
        isError: true,
        outputText: `Background job "${jobId}" not found in this session.`,
      };
    }
    const windowed = windowCommandOutput(result.text, {
      maxChars: 24_000,
      headRatio: 0.2,
      spillPath: result.spillPath,
    });
    const cleanResult = {
      ...result,
      text: windowed.text,
      chunks: result.chunks.map((c) => ({ ...c, text: stripAnsiAndControls(c.text) })),
      ...(windowed.truncated ? { outputWindowTruncated: true } : {}),
    };
    return {
      outputText: JSON.stringify(cleanResult, null, 2),
    };
  }

  if (name === JOB_KILL_TOOL_NAME) {
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
    if (!jobId) {
      return { isError: true, outputText: "veloom_job_kill requires a non-empty `jobId`." };
    }
    const res = registry.killJob(jobId, sessionId);
    if (!res.ok) {
      return { isError: true, outputText: res.error ?? `Failed to kill job "${jobId}".` };
    }
    return {
      outputText: JSON.stringify({ ok: true, job: res.job }, null, 2),
    };
  }

  return { isError: true, outputText: `Unknown job tool: ${name}` };
}
