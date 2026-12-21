import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type {
  GitDiffResult,
  GitFileChange,
  GitStatusResult,
  ProjectContentSearchFileGroup,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
  TerminalEvent,
} from "@veloom/shared/Types.js";
import { createGlobFilter, createSearchPattern, listSearchFiles, matchExcerpt } from "./DocumentSearch.js";
import {
  groupRichHitsForProjectSearch,
  isBinaryOfficeOrRichFile,
  searchWorkspaceRichDocs,
} from "./FullTextIndexer.js";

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

function findExecutable(name: string, candidates: string[]): string | null {
  const isWin = process.platform === "win32";
  const accessMode = isWin ? fsConstants.F_OK : fsConstants.X_OK;
  for (const candidate of candidates) {
    try {
      accessSync(candidate, accessMode);
      return candidate;
    } catch {
      // try next
    }
  }
  const pathDirs = (process.env.PATH ?? process.env.Path ?? "").split(isWin ? ";" : ":");
  const names = isWin && !/\.(?:exe|cmd|bat)$/i.test(name) ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const candidateName of names) {
      const full = join(dir, candidateName);
      try {
        accessSync(full, accessMode);
        return full;
      } catch {
        // try next
      }
    }
  }
  return null;
}

function normalizeRelPath(root: string, filePath: string): string {
  const rel = relative(root, filePath);
  return sep === "\\" ? rel.replace(/\\/g, "/") : rel;
}

const MAX_GIT_DIFF_FILE_BYTES = 2 * 1024 * 1024;

function isInsideResolvedRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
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
  if (!isInsideResolvedRoot(absPath, realRoot) || absPath === realRoot) {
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

export async function searchProjectContent(
  safeRoot: string,
  rawQuery: string,
  opts: ProjectContentSearchOptions = {}
): Promise<ProjectContentSearchResult> {
  const query = rawQuery.trim();
  if (!query) {
    return { query: "", files: [], totalMatches: 0, truncated: false, engine: "node" };
  }

  const maxMatches = Math.max(1, Math.min(500, Math.floor(opts.maxMatches ?? 250)));
  const rgBin = findExecutable("rg", ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"]);
  let baseResult: ProjectContentSearchResult;
  if (rgBin) {
    try {
      baseResult = await searchWithRipgrep(rgBin, safeRoot, query, opts, maxMatches);
    } catch {
      baseResult = await searchWithNodeFallback(safeRoot, query, opts, maxMatches);
    }
  } else {
    baseResult = await searchWithNodeFallback(safeRoot, query, opts, maxMatches);
  }

  if (!baseResult.truncated) {
    const remaining = maxMatches - baseResult.totalMatches;
    try {
      const richHits = await searchWorkspaceRichDocs(safeRoot, query, {
        ...opts,
        onlyBinaryOffice: true,
        maxHits: remaining + 1,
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
  maxMatches: number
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
    if (opts.glob?.trim()) {
      for (const part of opts.glob
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        args.push("--glob", part);
      }
    }
    args.push("--", query, safeRoot);

    const child = spawn(rgBin, args, { cwd: safeRoot, stdio: ["ignore", "pipe", "pipe"] });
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
      if (err) {
        rejectResult(err);
        return;
      }
      const files = Array.from(byFile.values()).sort((a, b) => a.relativePath.localeCompare(b.relativePath));
      resolveResult({ query, files, totalMatches, truncated, engine: "rg" });
    };

    const terminateChild = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 500).unref();
        }
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      truncated = true;
      terminateChild();
      finish();
    }, 8000);

    const processLine = (line: string) => {
      if (!line.trim()) return;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (parsed.type !== "match") return;
      const data = parsed.data;
      const filePath: string | undefined = data?.path?.text;
      const lineNum: number | undefined = data?.line_number;
      const lineTextRaw: string = data?.lines?.text ?? "";
      if (!filePath || !lineNum) return;

      const lineText = lineTextRaw.replace(/\r?\n$/, "");
      if (truncated || isBinaryOfficeOrRichFile(basename(filePath), extname(filePath))) return;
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
  maxMatches: number
): Promise<ProjectContentSearchResult> {
  const files: ProjectContentSearchFileGroup[] = [];
  let totalMatches = 0;
  let truncated = false;
  const matcher = createSearchPattern(query, opts);
  const include = createGlobFilter(opts.glob);
  for (const file of await listSearchFiles(safeRoot)) {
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
    const bytes = await readFile(file.path).catch(() => null);
    if (!bytes || bytes.includes(0)) continue;
    const lines = bytes.toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const matches: ProjectContentSearchFileGroup["matches"] = [];
    for (let i = 0; i < lines.length && !truncated; i++) {
      for (const match of lines[i].matchAll(matcher)) {
        if (totalMatches >= maxMatches) {
          truncated = true;
          break;
        }
        matches.push({
          line: i + 1,
          column: match.index + 1,
          ...matchExcerpt(lines[i], match.index, match.index + match[0].length),
          location: { kind: "line", line: i + 1, column: match.index + 1, length: match[0].length },
        });
        totalMatches++;
      }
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

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" },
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

// ---------------------------------------------------------------------------
// 3. Interactive POSIX PTY Terminal Session Manager (zero native C++ addons)
// ---------------------------------------------------------------------------

const PYTHON_PTY_BRIDGE = `
import os, sys, pty, select, signal, struct, fcntl, termios, json

def _on_term(signum, frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, _on_term)

shell = sys.argv[1] if len(sys.argv) > 1 else "/bin/zsh"
cols = max(20, min(400, int(sys.argv[2]) if len(sys.argv) > 2 else 80))
rows = max(5, min(200, int(sys.argv[3]) if len(sys.argv) > 3 else 24))

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.environ["LANG"] = os.environ.get("LANG", "en_US.UTF-8")
    os.environ["LC_CTYPE"] = "UTF-8"
    os.execv(shell, [shell, "-l"])

def write_all(fd, data):
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        n = os.write(fd, view[written:])
        if n <= 0:
            break
        written += n

def set_size(c, r):
    c = max(20, min(400, int(c)))
    r = max(5, min(200, int(r)))
    try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        os.killpg(pid, signal.SIGWINCH)
    except Exception:
        pass

set_size(cols, rows)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
in_buf = b""

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.25)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 16384)
            except OSError:
                break
            if not data:
                break
            write_all(stdout_fd, data)
        if stdin_fd in rlist:
            chunk = os.read(stdin_fd, 16384)
            if not chunk:
                break
            in_buf += chunk
            while b"\\n" in in_buf:
                line, in_buf = in_buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    t = msg.get("t")
                    if t == "i":
                        write_all(master_fd, msg.get("d", "").encode("utf-8"))
                    elif t == "r":
                        set_size(int(msg.get("c", 80)), int(msg.get("r", 24)))
                except Exception:
                    pass
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass
    try:
        os.killpg(pid, signal.SIGHUP)
    except Exception:
        pass
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        pass
`;

interface LiveTerminal {
  id: string;
  cwd: string;
  shell: string;
  usePtyBridge: boolean;
  child: ChildProcess;
  decoder: StringDecoder;
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, LiveTerminal>();
  private readonly emit: (event: TerminalEvent) => void;

  constructor(emit: (event: TerminalEvent) => void) {
    this.emit = emit;
  }

  private static readonly MAX_TERMINAL_SESSIONS = 16;

  create(safeRoot: string, cols = 80, rows = 24): { id: string; shell: string; cwd: string } {
    if (this.sessions.size >= TerminalSessionManager.MAX_TERMINAL_SESSIONS) {
      throw new Error(
        `最多同时开启 ${TerminalSessionManager.MAX_TERMINAL_SESSIONS} 个终端会话，请先关闭旧终端`
      );
    }
    const id = `term-${randomUUID().slice(0, 10)}`;
    const shell = platformAdapter.defaultShell();
    const pythonBin = !platformAdapter.isWindows
      ? findExecutable("python3", ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"])
      : null;

    const usePtyBridge = Boolean(pythonBin);
    const cleanEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(?:VELOOM|ELECTRON)_/i.test(k)) cleanEnv[k] = v;
    }
    cleanEnv.TERM = "xterm-256color";
    cleanEnv.COLORTERM = "truecolor";
    cleanEnv.LANG = process.env.LANG || "en_US.UTF-8";

    const safeCols = Math.max(20, Math.min(400, Math.floor(cols || 80)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows || 24)));
    const child = usePtyBridge
      ? spawn(pythonBin!, ["-u", "-c", PYTHON_PTY_BRIDGE, shell, String(safeCols), String(safeRows)], {
          cwd: safeRoot,
          env: cleanEnv,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(shell, platformAdapter.isWindows ? [] : ["-i"], {
          cwd: safeRoot,
          env: cleanEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
    child.stdin?.on("error", () => {});

    const decoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const session: LiveTerminal = { id, cwd: safeRoot, shell, usePtyBridge, child, decoder };
    this.sessions.set(id, session);
    if (!usePtyBridge) {
      const hint = platformAdapter.isWindows
        ? "[提示] 当前处于基础管道终端模式，部分全屏交互式 CLI 可能受限。\r\n"
        : "[提示] 未检测到 python3，当前以基础管道模式运行终端（无 PTY 窗口缩放与交互控制）。安装 Python 3 后重开终端即可启用完整 PTY。\r\n";
      this.emit({ type: "data", id, data: hint });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (text) this.emit({ type: "data", id, data: text });
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) this.emit({ type: "data", id, data: text });
    });

    child.on("close", (code) => {
      const tail = decoder.end() + stderrDecoder.end();
      if (tail) this.emit({ type: "data", id, data: tail });
      this.sessions.delete(id);
      this.emit({ type: "exit", id, exitCode: code ?? 0 });
    });

    child.on("error", (err) => {
      this.emit({ type: "data", id, data: `\r\n[终端启动失败: ${err.message}]\r\n` });
    });

    return { id, shell: basename(shell) || shell, cwd: safeRoot };
  }

  write(id: string, data: string): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.child.stdin || s.child.stdin.destroyed) return false;
    try {
      if (s.usePtyBridge) {
        s.child.stdin.write(JSON.stringify({ t: "i", d: data }) + "\n");
      } else {
        s.child.stdin.write(data);
      }
      return true;
    } catch {
      return false;
    }
  }

  resize(id: string, cols: number, rows: number): boolean {
    const s = this.sessions.get(id);
    if (!s || !s.usePtyBridge || !s.child.stdin || s.child.stdin.destroyed) return false;
    const c = Math.max(20, Math.min(400, Math.floor(cols)));
    const r = Math.max(5, Math.min(200, Math.floor(rows)));
    try {
      s.child.stdin.write(JSON.stringify({ t: "r", c, r }) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  kill(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    try {
      s.child.stdin?.end();
    } catch {
      // ignore stdin errors so SIGTERM still executes
    }
    try {
      if (s.child.exitCode === null && s.child.signalCode === null) {
        s.child.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (s.child.exitCode === null && s.child.signalCode === null) {
              s.child.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
        }, 600).unref();
      }
    } catch {
      // ignore
    }
    return true;
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }
}
