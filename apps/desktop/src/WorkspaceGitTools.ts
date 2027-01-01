import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import { windowCommandOutput } from "@veloom/shared/OutputWindowing.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import { mergeProcessEnv, setSingleEnvPath } from "@veloom/shared/WinFsHelpers.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { getGitDiff, getGitStatus } from "./ProjectDevtools.js";

const execFileAsync = promisify(execFile);

function buildGitInspectEnv(): NodeJS.ProcessEnv {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const pathDirs = [
    ...(process.env.PATH ?? process.env.Path ?? "").split(pathSep).filter(Boolean),
    ...getLoginShellPathDirs(),
  ];
  const env = mergeProcessEnv(process.env, {
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "1",
    LC_ALL: "C",
  });
  setSingleEnvPath(env, Array.from(new Set(pathDirs)).join(pathSep));
  return env;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[i + 1]!;
    if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      default:
        bytes.push(...Buffer.from(next, "utf8"));
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseDiffGitHeaderPaths(section: string): [string, string] | null {
  const firstLineEnd = section.search(/\r?\n/);
  const firstLine = firstLineEnd >= 0 ? section.slice(0, firstLineEnd) : section;
  const quoted = /^diff --git "a\/((?:\\.|[^"\\])+)" "b\/((?:\\.|[^"\\])+)"$/.exec(firstLine);
  if (quoted) {
    return [unquoteGitPath(`"${quoted[1]!}"`), unquoteGitPath(`"${quoted[2]!}"`)];
  }
  const mixedQuotedA = /^diff --git "a\/((?:\\.|[^"\\])+)" b\/(.+)$/.exec(firstLine);
  if (mixedQuotedA) {
    return [unquoteGitPath(`"${mixedQuotedA[1]!}"`), mixedQuotedA[2]!];
  }
  const mixedQuotedB = /^diff --git a\/(.+?) "b\/((?:\\.|[^"\\])+)"$/.exec(firstLine);
  if (mixedQuotedB) {
    return [mixedQuotedB[1]!, unquoteGitPath(`"${mixedQuotedB[2]!}"`)];
  }
  const unquoted = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
  if (unquoted) {
    return [unquoted[1]!, unquoted[2]!];
  }
  return null;
}

function isSensitiveGitPath(
  projectRoot: string,
  relPath: string,
  options?: { protectedFilePatterns?: string[]; dataDir?: string | null }
): { blocked: boolean; reason?: string } {
  const fullPath = resolve(projectRoot, relPath);
  const byFull = isBlockedSensitiveHostPath({
    realTargetPath: fullPath,
    dataDir: options?.dataDir ?? undefined,
    allowedDataSubdirs: [projectRoot],
    protectedFilePatterns: options?.protectedFilePatterns,
  });
  if (byFull.blocked) return byFull;
  return isBlockedSensitiveHostPath({
    realTargetPath: relPath,
    protectedFilePatterns: options?.protectedFilePatterns,
  });
}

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
  options?: { protectedFilePatterns?: string[]; dataDir?: string | null; signal?: AbortSignal }
): Promise<ApiToolExecResult> {
  const action = String(args.action ?? "").trim();
  const gitEnv = buildGitInspectEnv();
  try {
    if (action === "status") {
      const status = await getGitStatus(projectRoot);
      const safeFiles = status.files.filter((f) => !isSensitiveGitPath(projectRoot, f.path, options).blocked);
      return {
        outputText: JSON.stringify({ ...status, files: safeFiles }, null, 2),
      };
    }

    if (action === "diff") {
      const relPath = typeof args.path === "string" ? args.path.trim() : "";
      const staged = Boolean(args.staged);
      if (!relPath) {
        const diffArgs = staged
          ? ["-c", "core.quotePath=false", "diff", "--cached", "--no-color"]
          : ["-c", "core.quotePath=false", "diff", "--no-color"];
        const { stdout } = await execFileAsync("git", diffArgs, {
          cwd: projectRoot,
          timeout: 8_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          signal: options?.signal,
          env: gitEnv,
        });
        // Omit diff sections belonging to protected sensitive files, failing closed on unparseable headers.
        const filtered = stdout
          .split(/(?=^diff --git )/m)
          .filter((section) => {
            if (!section.trim()) return false;
            const parsed = parseDiffGitHeaderPaths(section);
            if (!parsed) return false;
            return (
              !isSensitiveGitPath(projectRoot, parsed[0], options).blocked &&
              !isSensitiveGitPath(projectRoot, parsed[1], options).blocked
            );
          })
          .join("");
        const windowed = windowCommandOutput(filtered.trim() || "(no diff)", { maxChars: 24_000 });
        return { outputText: windowed.text };
      }
      const sensitive = isSensitiveGitPath(projectRoot, relPath, options);
      if (sensitive.blocked) {
        return { isError: true, outputText: `Protected sensitive file blocked (${sensitive.reason}).` };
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
          env: gitEnv,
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
