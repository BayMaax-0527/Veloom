import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, win32 as win32Path } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type {
  GitDiffResult,
  GitFileChange,
  GitStatusResult,
  ProjectContentSearchFileGroup,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
} from "@veloom/shared/Types.js";
import {
  isContainedPathForPlatform,
  mergeProcessEnv,
  pathsEqual,
  safeRelativeInsideRoot,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import {
  type SearchFile,
  createGlobFilter,
  createSearchPattern,
  listSearchFiles,
  matchExcerpt,
} from "./DocumentSearch.js";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import {
  groupRichHitsForProjectSearch,
  isBinaryOfficeOrRichFile,
  searchWorkspaceRichDocs,
} from "./FullTextIndexer.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import { findExecutable, TerminalSessionManager } from "./ProjectTerminalManager.js";

export { TerminalSessionManager };

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".veloom",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

function normalizeRelPath(root: string, filePath: string): string {
  const rel = safeRelativeInsideRoot(root, filePath) ?? relative(root, filePath);
  return rel.replace(/\\/g, "/");
}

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

// ---------------------------------------------------------------------------
// 1. Cross-File Content Search (ripgrep primary + pure-Node fallback)
// ---------------------------------------------------------------------------

export function resolveRipgrepCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === "win32") {
    const profile = env.USERPROFILE?.trim() || homedir();
    const localAppData =
      env.LOCALAPPDATA?.trim() || (profile ? win32Path.join(profile, "AppData", "Local") : "");
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const choco = env.ChocolateyInstall?.trim() || "C:\\ProgramData\\chocolatey";
    return Array.from(
      new Set(
        [
          profile ? win32Path.join(profile, "scoop", "shims", "rg.exe") : "",
          profile ? win32Path.join(profile, ".cargo", "bin", "rg.exe") : "",
          localAppData ? win32Path.join(localAppData, "Microsoft", "WinGet", "Links", "rg.exe") : "",
          win32Path.join(choco, "bin", "rg.exe"),
          win32Path.join(programFiles, "ripgrep", "rg.exe"),
        ].filter(Boolean)
      )
    );
  }
  return ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg", join(homedir(), ".cargo", "bin", "rg")];
}

interface ProjectScan {
  files: SearchFile[];
  signal: AbortSignal;
}
export async function searchProjectContent(
  safeRoot: string,
  rawQuery: string,
  opts: ProjectContentSearchOptions = {},
  scan?: ProjectScan
): Promise<ProjectContentSearchResult> {
  const query = rawQuery.trim();
  if (!query) {
    return { query: "", files: [], totalMatches: 0, truncated: false, engine: "node" };
  }

  const searchRoot = opts.subdir?.trim() ? resolve(safeRoot, opts.subdir.trim()) : safeRoot;
  const effectiveRoot =
    isInsideResolvedRoot(searchRoot, safeRoot) && existsSync(searchRoot) ? searchRoot : safeRoot;
  const maxMatches = Math.max(1, Math.min(500, Math.floor(opts.maxMatches ?? 250)));
  const rgBin = findExecutable("rg", [
    ...resolveRipgrepCandidates(),
    ...getLoginShellPathDirs().map((d) => join(d, process.platform === "win32" ? "rg.exe" : "rg")),
  ]);
  scan?.signal.throwIfAborted();
  let baseResult: ProjectContentSearchResult;
  if (rgBin) {
    try {
      baseResult = await searchWithRipgrep(
        rgBin,
        safeRoot,
        query,
        opts,
        maxMatches,
        effectiveRoot,
        scan?.signal
      );
    } catch (err) {
      if (scan?.signal.aborted) throw err;
      baseResult = await searchWithNodeFallback(safeRoot, query, opts, maxMatches, effectiveRoot, scan);
    }
  } else {
    baseResult = await searchWithNodeFallback(safeRoot, query, opts, maxMatches, effectiveRoot, scan);
  }
  if (opts.filesOnly) {
    for (const group of baseResult.files) {
      group.matches = group.matches.slice(0, 1);
    }
  }

  if (!baseResult.truncated && !scan?.signal.aborted) {
    const remaining = maxMatches - baseResult.totalMatches;
    try {
      const scopedFiles =
        effectiveRoot !== safeRoot
          ? (scan?.files ?? (await listSearchFiles(safeRoot, { accept: isBinaryOfficeOrRichFile }))).filter(
              (f) => isInsideResolvedRoot(f.path, effectiveRoot)
            )
          : scan?.files;
      const richHits = await searchWorkspaceRichDocs(safeRoot, query, {
        ...opts,
        onlyBinaryOffice: true,
        signal: scan?.signal,
        maxHits: remaining + 1,
        ...(opts.filesOnly ? { maxHitsPerFile: 1 } : {}),
        ...(scopedFiles ? { files: scopedFiles } : {}),
      });
      const visible = richHits.slice(0, remaining);
      baseResult.files.push(...groupRichHitsForProjectSearch(visible));
      baseResult.files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      baseResult.totalMatches += visible.length;
      baseResult.truncated = richHits.length > remaining;
    } catch (err) {
      // Preserve valid ripgrep matches when a Rust-only regex syntax (e.g. inline `(?i)`) is unsupported by JS RegExp.
      if (!(baseResult.engine === "rg" && opts.regex && err instanceof SyntaxError)) throw err;
    }
  }

  return baseResult;
}

function searchWithRipgrep(
  rgBin: string,
  safeRoot: string,
  query: string,
  opts: ProjectContentSearchOptions,
  maxMatches: number,
  searchTarget = safeRoot,
  signal?: AbortSignal
): Promise<ProjectContentSearchResult> {
  return new Promise((resolveResult, rejectResult) => {
    const args: string[] = [
      "--json",
      "--line-number",
      "--column",
      "--max-filesize",
      "2M",
      "--glob",
      "!.git",
      "--glob",
      "!node_modules",
      "--glob",
      "!dist",
    ];
    if (!opts.caseSensitive) args.push("--ignore-case");
    if (!opts.regex) args.push("--fixed-strings");
    const ctxLines =
      typeof opts.contextLines === "number" && Number.isFinite(opts.contextLines)
        ? Math.max(0, Math.min(5, Math.floor(opts.contextLines)))
        : 0;
    if (opts.filesOnly) args.push("-m", "1");
    if (ctxLines > 0 && !opts.filesOnly) args.push("-C", String(ctxLines));
    if (opts.glob?.trim()) {
      for (const part of opts.glob
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        args.push("--glob", part);
      }
    }
    args.push("--", query, searchTarget);

    const child = spawn(rgBin, args, {
      cwd: safeRoot,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const byFile = new Map<string, ProjectContentSearchFileGroup>();
    let totalMatches = 0;
    let truncated = false;
    let buffer = "";
    let stderr = "";
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (err) {
        rejectResult(err);
        return;
      }
      const files = Array.from(byFile.values()).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      resolveResult({ query, files, totalMatches, truncated, engine: "rg" });
    };

    const terminateChild = () => {
      killProcessTree(child, 500);
    };

    const timer = setTimeout(() => {
      truncated = true;
      terminateChild();
      finish();
    }, 8000);

    const abort = () => {
      terminateChild();
      finish(signal?.reason instanceof Error ? signal.reason : new Error("搜索已取消"));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    const processLine = (line: string) => {
      if (settled) return;
      if (!line.trim()) return;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (parsed.type !== "match" && !(ctxLines > 0 && !opts.filesOnly && parsed.type === "context")) return;
      const data = parsed.data;
      const filePath: string | undefined = data?.path?.text;
      const lineNum: number | undefined = data?.line_number;
      const lineTextRaw: string = data?.lines?.text ?? "";
      if (!filePath || !lineNum) return;

      const lineText = lineTextRaw.replace(/\r?\n$/, "");
      if (truncated || isBinaryOfficeOrRichFile(basename(filePath), extname(filePath))) return;
      if (parsed.type === "context") {
        let group = byFile.get(filePath);
        if (!group) {
          group = { filePath, relativePath: normalizeRelPath(safeRoot, filePath), matches: [] };
          byFile.set(filePath, group);
        }
        group.matches.push({
          line: lineNum,
          column: 1,
          text: lineText.slice(0, 240),
          matchStart: 0,
          matchEnd: 0,
          isContext: true,
          location: { kind: "line", line: lineNum, column: 1, length: 0 },
        });
        return;
      }
      const bytes = Buffer.from(lineText);
      let previousByte = 0;
      let previousIndex = 0;
      for (const match of data.submatches ?? []) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          terminateChild();
          return;
        }
        const start = previousIndex + bytes.toString("utf8", previousByte, match.start).length;
        const end = start + bytes.toString("utf8", match.start, match.end).length;
        previousByte = match.end;
        previousIndex = end;
        let group = byFile.get(filePath);
        if (!group) {
          group = { filePath, relativePath: normalizeRelPath(safeRoot, filePath), matches: [] };
          byFile.set(filePath, group);
        }
        group.matches.push({
          line: lineNum,
          column: start + 1,
          ...matchExcerpt(lineText, start, end),
          location: { kind: "line", line: lineNum, column: start + 1, length: end - start },
        });
        totalMatches++;
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (truncated) return;
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1 && !truncated) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (buffer.trim()) processLine(buffer);
      // rg exit code 0 = matches found, 1 = no matches, 2 = error (e.g., invalid regex)
      if (code === 2 && !truncated && totalMatches === 0) {
        finish(new Error(stderr.trim() || "搜索表达式无效"));
      } else {
        finish();
      }
    });
  });
}

async function searchWithNodeFallback(
  safeRoot: string,
  query: string,
  opts: ProjectContentSearchOptions,
  maxMatches: number,
  effectiveRoot = safeRoot,
  scan?: ProjectScan
): Promise<ProjectContentSearchResult> {
  const files: ProjectContentSearchFileGroup[] = [];
  let totalMatches = 0;
  let truncated = false;
  const matcher = createSearchPattern(query, opts);
  const include = createGlobFilter(opts.glob);
  const ctxLines =
    typeof opts.contextLines === "number" && Number.isFinite(opts.contextLines)
      ? Math.max(0, Math.min(5, Math.floor(opts.contextLines)))
      : 0;
  scan?.signal.throwIfAborted();
  for (const file of scan?.files ?? (await listSearchFiles(safeRoot))) {
    scan?.signal.throwIfAborted();
    if (effectiveRoot !== safeRoot && !isInsideResolvedRoot(file.path, effectiveRoot)) continue;
    if (!include(file) || isBinaryOfficeOrRichFile(file.name, file.ext)) continue;
    if (
      file.relativePath
        .split("/")
        .slice(0, -1)
        .some((part) => SKIP_DIRS.has(part))
    )
      continue;
    const info = await stat(file.path).catch(() => null);
    if (!info || info.size > 2 * 1024 * 1024) continue;
    const placeholder = await detectCloudPlaceholder(file.path, file.name).catch(() => ({
      isPlaceholder: false,
    }));
    if (placeholder.isPlaceholder) continue;
    scan?.signal.throwIfAborted();
    const bytes = await readFile(file.path, { signal: scan?.signal }).catch(() => null);
    if (!bytes || bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const matches: ProjectContentSearchFileGroup["matches"] = [];
    const emittedContextLines = new Set<number>();
    let matchedFile = false;
    for (let i = 0; i < lines.length && !truncated; i++) {
      for (const match of lines[i].matchAll(matcher)) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          break;
        }
        if (ctxLines > 0 && !opts.filesOnly) {
          for (let c = Math.max(0, i - ctxLines); c < i; c += 1) {
            if (!emittedContextLines.has(c)) {
              emittedContextLines.add(c);
              matches.push({
                line: c + 1,
                column: 1,
                text: lines[c]!.slice(0, 240),
                matchStart: 0,
                matchEnd: 0,
                isContext: true,
                location: { kind: "line", line: c + 1, column: 1, length: 0 },
              });
            }
          }
        }
        emittedContextLines.add(i);
        matches.push({
          line: i + 1,
          column: match.index + 1,
          ...matchExcerpt(lines[i], match.index, match.index + match[0].length),
          location: { kind: "line", line: i + 1, column: match.index + 1, length: match[0].length },
        });
        totalMatches++;
        matchedFile = true;
        if (opts.filesOnly) break;
      }
      if (matchedFile && opts.filesOnly) break;
    }
    if (matches.length) files.push({ filePath: file.path, relativePath: file.relativePath, matches });
    if (truncated) break;
  }
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { query, files, totalMatches, truncated, engine: "node" };
}

// ---------------------------------------------------------------------------
// 2. Git Workspace Status, Diff & File Actions
// ---------------------------------------------------------------------------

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
  const rawLines = hunkPatch.split("\n");
  const filteredLines: string[] = [];
  let sawTargetPath = false;
  let sawDiffHeader = false;
  let inHeader = true;
  for (const line of rawLines) {
    const cleanLine = line.replace(/\r$/, "");
    if (cleanLine.startsWith("diff --git ")) {
      if (sawDiffHeader || sawTargetPath) {
        return { ok: false, error: "不支持在单个 Hunk 补丁中修改多个文件" };
      }
      sawDiffHeader = true;
      inHeader = true;
    } else if (cleanLine.startsWith("@@ ")) {
      inHeader = false;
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
