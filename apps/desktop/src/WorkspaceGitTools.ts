import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import { getGitDiff, getGitStatus } from "./ProjectDevtools.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";

const execFileAsync = promisify(execFile);

export const VELOOM_GIT_INSPECT_TOOL: ApiToolDefinition = {
  name: "veloom_git_inspect",
  kind: "read",
  concurrencySafe: true,
  description:
    "Read-only Git inspection tool (status, diff, log). Works safely even when shell command execution is disabled.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "diff", "log"],
        description: "Inspection action: status, diff, or log",
      },
      path: {
        type: "string",
        description: "Optional relative file path for action='diff'",
      },
      staged: {
        type: "boolean",
        description: "Inspect staged diff when action='diff' (default false)",
      },
      maxEntries: {
        type: "number",
        description: "Maximum commits to show for action='log' (default 15, max 50)",
      },
    },
    required: ["action"],
  },
};

export async function executeGitInspectTool(
  projectRoot: string,
  args: Record<string, unknown>,
  options?: { protectedFilePatterns?: string[]; signal?: AbortSignal }
): Promise<ApiToolExecResult> {
  const action = String(args.action ?? "").trim();
  try {
    if (action === "status") {
      const status = await getGitStatus(projectRoot);
      const safeFiles = status.files.filter(
        (f) => !isProtectedSensitiveFile(f.path, options?.protectedFilePatterns).protected
      );
      return {
        outputText: JSON.stringify({ ...status, files: safeFiles }, null, 2),
      };
    }

    if (action === "diff") {
      const relPath = typeof args.path === "string" ? args.path.trim() : "";
      const staged = Boolean(args.staged);
      if (!relPath) {
        const diffArgs = staged ? ["diff", "--cached", "--no-color"] : ["diff", "--no-color"];
        const { stdout } = await execFileAsync("git", diffArgs, {
          cwd: projectRoot,
          timeout: 8_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          signal: options?.signal,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        });
        // Omit diff sections belonging to protected sensitive files.
        const filtered = stdout
          .split(/(?=^diff --git )/m)
          .filter((section) => {
            const header = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(section);
            if (!header) return true;
            return (
              !isProtectedSensitiveFile(header[1]!, options?.protectedFilePatterns).protected &&
              !isProtectedSensitiveFile(header[2]!, options?.protectedFilePatterns).protected
            );
          })
          .join("");
        const windowed = windowCommandOutput(filtered.trim() || "(no diff)", { maxChars: 24_000 });
        return { outputText: windowed.text };
      }
      const prot = isProtectedSensitiveFile(relPath, options?.protectedFilePatterns);
      if (prot.protected) {
        return { isError: true, outputText: `Protected sensitive file blocked (${prot.matchedRule}).` };
      }
      options?.signal?.throwIfAborted();
      const diff = await getGitDiff(projectRoot, relPath, staged);
      if (diff.isBinary) {
        return { outputText: `Binary file: ${relPath} (diff omitted)` };
      }
      const windowed = windowCommandOutput(diff.patch || "(no diff)", { maxChars: 24_000 });
      return { outputText: windowed.text };
    }

    if (action === "log") {
      const maxEntries = Math.max(1, Math.min(50, Math.floor(Number(args.maxEntries) || 15)));
      const { stdout } = await execFileAsync(
        "git",
        ["log", "--oneline", "--decorate=short", "-n", String(maxEntries)],
        {
          cwd: projectRoot,
          timeout: 8_000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          signal: options?.signal,
        }
      );
      const windowed = windowCommandOutput(stdout.trim() || "(no commits)", { maxChars: 16_000 });
      return { outputText: windowed.text };
    }

    return { isError: true, outputText: `Unknown git inspect action "${action}". Use status, diff, or log.` };
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    return {
      isError: true,
      outputText: `Git inspect failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
