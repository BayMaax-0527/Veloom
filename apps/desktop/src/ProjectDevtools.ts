import { execFile, spawn } from "node:child_process";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { GitDiffResult, GitFileChange, GitStatusResult } from "@veloom/shared/Types.js";
import {
  isContainedPathForPlatform,
  mergeProcessEnv,
  pathsEqual,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { findExecutable, TerminalSessionManager } from "./ProjectTerminalManager.js";

export { resolveRipgrepCandidates, searchProjectContent } from "./ProjectContentSearch.js";
export { TerminalSessionManager };

const execFileAsync = promisify(execFile);
const MAX_GIT_DIFF_FILE_BYTES = 2 * 1024 * 1024;

export function isInsideResolvedRoot(
  target: string,
  root: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return isContainedPathForPlatform(target, root, platform);
}

async function assertSafeRelativePath(
  projectRoot: string,
  relPath: string
): Promise<{ safeRel: string; absPath: string }> {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = clean.split("/");
  if (
    !clean ||
    clean === "." ||
    clean.includes("\0") ||
    clean.startsWith("-") ||
    clean.startsWith(":(") ||
    segments.includes("..") ||
    segments.includes(".") ||
    segments.includes(".git")
  ) {
    throw new Error("非法相对路径");
  }
  const realRoot = await realpath(resolve(projectRoot)).catch(() => resolve(projectRoot));
  const absPath = resolve(realRoot, clean);
  if (!isInsideResolvedRoot(absPath, realRoot) || pathsEqual(absPath, realRoot)) {
    throw new Error("路径超出当前项目目录范围");
  }
  // Verify symlink containment on target (if present) or its nearest existing ancestor (for deleted worktree files)
  let probe = absPath;
  while (true) {
    try {
      const realProbe = await realpath(probe);
      if (!isInsideResolvedRoot(realProbe, realRoot)) {
        throw new Error("符号链接指向当前项目目录范围之外");
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { safeRel: clean, absPath };
}

function buildGitEnv(): NodeJS.ProcessEnv {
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

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
    env: buildGitEnv(),
  });
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const match = /^([0-9]+|-)\t([0-9]+|-)\t([\s\S]*)$/.exec(records[i]);
    if (!match) continue;
    const additions = Number(match[1]) || 0;
    const deletions = Number(match[2]) || 0;
    // A rename or copy has an empty path followed by separate old and new paths.
    let path = match[3];
    if (!path) {
      i += 2;
      path = records[i];
    }
    if (!path) continue;
    const prev = map.get(path);
    map.set(path, {
      additions: (prev?.additions ?? 0) + additions,
      deletions: (prev?.deletions ?? 0) + deletions,
    });
  }
  return map;
}

export async function getGitStatus(safeRoot: string): Promise<GitStatusResult> {
  try {
    const inside = await runGit(safeRoot, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.stdout.trim() !== "true") {
      return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
    }
  } catch {
    return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
  }

  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  try {
    const [br, scope] = await Promise.all([
      runGit(safeRoot, ["status", "--porcelain=v1", "-b", "-uall", "-z", "--", "."]),
      runGit(safeRoot, ["rev-parse", "--show-prefix"]),
    ]);
    const prefix = scope.stdout.replace(/\n$/, "");
    const raw = br.stdout;
    const tokens = raw.split("\0");
    const branchLine = tokens[0] ?? "";
    if (branchLine.startsWith("## ")) {
      const rest = branchLine.slice(3);
      const branchPart = rest.split("...")[0].replace(/^No commits yet on /, "");
      branch = branchPart || null;
      const aheadMatch = rest.match(/ahead (\d+)/);
      const behindMatch = rest.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10) || 0;
      if (behindMatch) behind = Number.parseInt(behindMatch[1], 10) || 0;
    }

    const [unstagedStatRes, stagedStatRes] = await Promise.all([
      runGit(safeRoot, ["diff", "--relative", "--numstat", "-z", "--", "."]).catch(() => ({ stdout: "" })),
      runGit(safeRoot, ["diff", "--cached", "--relative", "--numstat", "-z", "--", "."]).catch(() => ({
        stdout: "",
      })),
    ]);
    const unstagedStats = parseNumstat(unstagedStatRes.stdout);
    const stagedStats = parseNumstat(stagedStatRes.stdout);

    const files: GitFileChange[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const repoPath = entry.slice(3);
      let oldPath: string | undefined;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        const oldRepoPath = tokens[i + 1];
        oldPath = oldRepoPath?.startsWith(prefix) ? oldRepoPath.slice(prefix.length) : undefined;
        i += 1;
      }

      if (!repoPath.startsWith(prefix)) continue;
      const rel = repoPath.slice(prefix.length);
      const untracked = x === "?" && y === "?";
      const staged = !untracked && x !== " ";
      const unstaged = untracked || y !== " ";

      let status: GitFileChange["status"] = "modified";
      if (untracked) status = "untracked";
      else if (x === "A" || y === "A") status = "added";
      else if (x === "D" || y === "D") status = "deleted";
      else if (x === "R" || y === "R") status = "renamed";

      const stA = stagedStats.get(rel);
      const stB = unstagedStats.get(rel);
      files.push({
        path: join(safeRoot, rel),
        relativePath: rel,
        status,
        staged,
        unstaged,
        additions: (stA?.additions ?? 0) + (stB?.additions ?? 0),
        deletions: (stA?.deletions ?? 0) + (stB?.deletions ?? 0),
        oldPath,
      });
    }

    files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return { isRepo: true, branch, ahead, behind, files };
  } catch (err) {
    return {
      isRepo: false,
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getGitDiff(
  safeRoot: string,
  relativePath: string,
  staged = false
): Promise<GitDiffResult> {
  const { safeRel, absPath } = await assertSafeRelativePath(safeRoot, relativePath);

  // Check if file is untracked
  const statusRes = await runGit(safeRoot, ["status", "--porcelain=v1", "-z", "-uall", "--", safeRel]).catch(
    () => ({ stdout: "" })
  );
  const isUntracked = statusRes.stdout.startsWith("?? ");

  if (isUntracked && !staged) {
    try {
      const info = await stat(absPath);
      if (info.size > MAX_GIT_DIFF_FILE_BYTES) {
        return {
          relativePath: safeRel,
          staged: false,
          isBinary: true,
          isUntracked: true,
          oldContent: "",
          newContent: "",
          patch: "",
        };
      }
      const buf = await readFile(absPath);
      if (buf.subarray(0, 4096).includes(0)) {
        return {
          relativePath: safeRel,
          staged: false,
          isBinary: true,
          isUntracked: true,
          oldContent: "",
          newContent: "",
          patch: "",
        };
      }
      const newContent = buf.toString("utf8");
      const lines = newContent.split(/\r?\n/);
      const patch = [
        `--- /dev/null`,
        `+++ b/${safeRel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`),
      ].join("\n");
      return {
        relativePath: safeRel,
        staged: false,
        isBinary: false,
        isUntracked: true,
        oldContent: "",
        newContent,
        patch,
      };
    } catch {
      return {
        relativePath: safeRel,
        staged: false,
        isBinary: false,
        isUntracked: true,
        oldContent: "",
        newContent: "",
        patch: "",
      };
    }
  }

  const diffArgs = staged
    ? ["diff", "--cached", "-U3", "--no-color", "--", safeRel]
    : ["diff", "-U3", "--no-color", "--", safeRel];
  const diffOut = await runGit(safeRoot, diffArgs).catch(() => ({ stdout: "" }));
  const patch = diffOut.stdout;
  const isBinary = /^Binary files .* differ$/m.test(patch);
  if (isBinary) {
    return {
      relativePath: safeRel,
      staged,
      isBinary: true,
      isUntracked: false,
      oldContent: "",
      newContent: "",
      patch,
    };
  }

  let oldContent = "";
  let newContent = "";
  try {
    const oldRef = staged ? `HEAD:./${safeRel}` : `:0:./${safeRel}`;
    const res = await runGit(safeRoot, ["show", oldRef]);
    oldContent = res.stdout;
  } catch {
    try {
      const res = await runGit(safeRoot, ["show", `HEAD:./${safeRel}`]);
      oldContent = res.stdout;
    } catch {
      oldContent = "";
    }
  }

  if (staged) {
    try {
      const res = await runGit(safeRoot, ["show", `:0:./${safeRel}`]);
      newContent = res.stdout;
    } catch {
      newContent = "";
    }
  } else {
    try {
      const info = await stat(absPath);
      if (info.size > MAX_GIT_DIFF_FILE_BYTES) {
        return {
          relativePath: safeRel,
          staged,
          isBinary: true,
          isUntracked: false,
          oldContent: "",
          newContent: "",
          patch: "",
        };
      }
      const buf = await readFile(absPath);
      newContent = buf.subarray(0, 4096).includes(0) ? "" : buf.toString("utf8");
    } catch {
      newContent = "";
    }
  }

  return {
    relativePath: safeRel,
    staged,
    isBinary: false,
    isUntracked: false,
    oldContent,
    newContent,
    patch,
  };
}

export async function stageGitFile(safeRoot: string, relativePath: string): Promise<{ ok: boolean }> {
  const { safeRel } = await assertSafeRelativePath(safeRoot, relativePath);
  await runGit(safeRoot, ["add", "--", safeRel]);
  return { ok: true };
}

export async function unstageGitFile(safeRoot: string, relativePath: string): Promise<{ ok: boolean }> {
  const { safeRel } = await assertSafeRelativePath(safeRoot, relativePath);
  try {
    await runGit(safeRoot, ["reset", "HEAD", "--", safeRel]);
  } catch {
    // Initial commit repo with no HEAD
    await runGit(safeRoot, ["rm", "--cached", "--", safeRel]);
  }
  return { ok: true };
}

export async function discardGitFile(
  safeRoot: string,
  relativePath: string,
  _callerIsUntracked: boolean,
  trashItem?: (absPath: string) => Promise<void>
): Promise<{ ok: boolean }> {
  const { safeRel, absPath } = await assertSafeRelativePath(safeRoot, relativePath);
  // Authoritatively verify untracked status from Git instead of trusting caller boolean
  const statusRes = await runGit(safeRoot, ["status", "--porcelain=v1", "-z", "-uall", "--", safeRel]);
  const tokens = statusRes.stdout.split("\0").filter(Boolean);
  const actuallyUntracked = tokens.length > 0 && tokens.every((entry) => entry.startsWith("?? "));
  if (actuallyUntracked) {
    const info = await lstat(absPath);
    if (info.isDirectory()) {
      throw new Error("不支持直接删除目录，请在文件树中手动操作");
    }
    await moveToSystemTrash(absPath, trashItem);
    return { ok: true };
  }
  await runGit(safeRoot, ["checkout", "--", safeRel]);
  return { ok: true };
}

export async function commitGitChanges(
  safeRoot: string,
  message: string,
  stageAll = false
): Promise<{ ok: boolean; commitHash?: string; summary?: string; error?: string }> {
  const trimmed = message.trim();
  if (!trimmed) return { ok: false, error: "提交信息不能为空" };
  if (trimmed.length > 2000) return { ok: false, error: "提交信息过长（上限 2000 字符）" };
  try {
    if (stageAll) {
      await runGit(safeRoot, ["add", "-A"]);
    }
    const stagedCheck = await runGit(safeRoot, ["diff", "--cached", "--name-only"]);
    if (!stagedCheck.stdout.trim()) {
      return { ok: false, error: "暂无已暂存的改动可提交" };
    }
    await runGit(safeRoot, ["commit", "-m", trimmed]);
    const head = await runGit(safeRoot, ["rev-parse", "--short", "HEAD"]);
    return {
      ok: true,
      commitHash: head.stdout.trim() || undefined,
      summary: trimmed.split(/\r?\n/)[0] ?? trimmed,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function applyGitHunk(
  safeRoot: string,
  hunkPatch: string,
  mode: "stage" | "unstage" | "discard"
): Promise<{ ok: boolean; error?: string }> {
  if (!hunkPatch.trim() || !hunkPatch.includes("@@ ")) {
    return { ok: false, error: "无效的 Diff Hunk 补丁" };
  }
  // Validate every target path in patch headers before invoking git apply.
  // Also track expected hunk line counts so plain unified diffs (`--- a/other` / `+++ b/other`
  // appended after the first hunk without `diff --git `) cannot smuggle a second file.
  const rawLines = hunkPatch.split("\n");
  const filteredLines: string[] = [];
  let sawTargetPath = false;
  let sawDiffHeader = false;
  let sawHunk = false;
  let inHeader = true;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const line of rawLines) {
    const cleanLine = line.replace(/\r$/, "");
    if (cleanLine.startsWith("diff --git ")) {
      if (sawDiffHeader || sawTargetPath || sawHunk) {
        return { ok: false, error: "不支持在单个 Hunk 补丁中修改多个文件" };
      }
      sawDiffHeader = true;
      inHeader = true;
    } else if (cleanLine.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(cleanLine);
      if (!m) {
        return { ok: false, error: "无效的 Diff Hunk 头格式" };
      }
      oldRemaining = m[2] === undefined ? 1 : Number(m[2]);
      newRemaining = m[4] === undefined ? 1 : Number(m[4]);
      inHeader = false;
      sawHunk = true;
    } else if (!inHeader) {
      if (oldRemaining <= 0 && newRemaining <= 0) {
        if (cleanLine === "" || cleanLine.startsWith("\\ No newline")) {
          // trailing newline or no-newline marker
        } else {
          return { ok: false, error: "不支持在单个 Hunk 补丁中修改多个文件" };
        }
      } else if (cleanLine.startsWith(" ")) {
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (cleanLine.startsWith("-")) {
        oldRemaining -= 1;
      } else if (cleanLine.startsWith("+")) {
        newRemaining -= 1;
      } else if (!cleanLine.startsWith("\\ No newline")) {
        return { ok: false, error: "补丁包含意外的非 Hunk 正文行" };
      }
    }
    if (inHeader) {
      if (/^(?:(?:old|new|new file|deleted file)\s+mode)\s+120\d{3}\b/.test(cleanLine)) {
        return { ok: false, error: "禁止通过补丁修改符号链接模式" };
      }
      if (/^(?:rename from|rename to|copy from|copy to)\s+/.test(cleanLine)) {
        return { ok: false, error: "不支持在 Hunk 补丁中重命名或复制文件" };
      }
      if (mode === "discard" && (/^old mode /.test(cleanLine) || /^new mode /.test(cleanLine))) {
        continue;
      }
      if (cleanLine.startsWith("--- ") || cleanLine.startsWith("+++ ")) {
        const rawPath = cleanLine
          .slice(4)
          .split("\t")[0]!
          .trim()
          .replace(/^"(.*)"$/, "$1");
        if (rawPath !== "/dev/null") {
          const stripped = rawPath.replace(/^[ab]\//, "");
          try {
            await assertSafeRelativePath(safeRoot, stripped);
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : "补丁包含非法路径" };
          }
          sawTargetPath = true;
        }
      }
    }
    filteredLines.push(line);
  }
  if (!sawTargetPath) {
    return { ok: false, error: "补丁缺少有效目标文件路径" };
  }
  const reconstructed = filteredLines.join("\n");
  const patchText = reconstructed.endsWith("\n") ? reconstructed : `${reconstructed}\n`;
  const args =
    mode === "stage"
      ? ["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "-"]
      : mode === "unstage"
        ? ["apply", "--cached", "--reverse", "--unidiff-zero", "--whitespace=nowarn", "-"]
        : ["apply", "--reverse", "--unidiff-zero", "--whitespace=nowarn", "-"];
  const gitBin = findExecutable("git", [
    "/usr/bin/git",
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
    ...getLoginShellPathDirs().map((d) => join(d, process.platform === "win32" ? "git.exe" : "git")),
  ]);
  if (!gitBin) return { ok: false, error: "未找到 git 命令" };
  return new Promise((resolveRes) => {
    const child = spawn(gitBin, args, {
      cwd: safeRoot,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: buildGitEnv(),
    });
    let stderr = "";
    const timer = setTimeout(() => {
      killProcessTree(child, 500);
      resolveRes({ ok: false, error: "应用 Hunk 超时" });
    }, 8000);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveRes({ ok: false, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRes({ ok: true });
      else resolveRes({ ok: false, error: stderr.trim() || `git apply exited with code ${code}` });
    });
    child.stdin?.end(patchText, "utf8");
  });
}
