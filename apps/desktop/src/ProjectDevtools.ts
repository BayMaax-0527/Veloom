import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type {
  GitDiffResult,
  GitFileChange,
  GitStatusResult,
  ProjectContentSearchFileGroup,
  ProjectContentSearchOptions,
  ProjectContentSearchResult,
  TerminalEvent,
} from "../../../packages/shared/src/Types.js";
import { groupRichHitsForProjectSearch, searchWorkspaceRichDocs } from "./FullTextIndexer.js";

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
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  const pathDirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  for (const dir of pathDirs) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      // try next
    }
  }
  return null;
}

function normalizeRelPath(root: string, filePath: string): string {
  const rel = relative(root, filePath);
  return sep === "\\" ? rel.replace(/\\/g, "/") : rel;
}

function assertSafeRelativePath(projectRoot: string, relPath: string): { safeRel: string; absPath: string } {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.startsWith("-") || clean.split("/").includes("..")) {
    throw new Error("非法相对路径");
  }
  const resolvedRoot = resolve(projectRoot);
  const absPath = resolve(resolvedRoot, clean);
  if (absPath !== resolvedRoot && !absPath.startsWith(resolvedRoot + sep)) {
    throw new Error("路径超出当前项目目录范围");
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

  const maxMatches = Math.max(10, Math.min(500, opts.maxMatches ?? 250));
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

  // Also search binary Office documents (PDF / Word / Excel / PPT / MindMap) when no regex/code-only filter excludes them
  if (!opts.regex && !opts.glob?.trim() && baseResult.totalMatches < maxMatches) {
    try {
      const richHits = await searchWorkspaceRichDocs(safeRoot, query, {
        onlyBinaryOffice: true,
        caseSensitive: Boolean(opts.caseSensitive),
        maxHits: Math.min(40, maxMatches - baseResult.totalMatches),
        maxHitsPerFile: 5,
      });
      if (richHits.length > 0) {
        const existingPaths = new Set(baseResult.files.map((f) => f.filePath));
        const extraGroups = groupRichHitsForProjectSearch(richHits).filter((g) => !existingPaths.has(g.filePath));
        if (extraGroups.length > 0) {
          const addedMatches = extraGroups.reduce((acc, g) => acc + g.matches.length, 0);
          baseResult = {
            ...baseResult,
            files: [...baseResult.files, ...extraGroups].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
            totalMatches: baseResult.totalMatches + addedMatches,
          };
        }
      }
    } catch {
      // ignore rich-doc search errors so plain text results always return cleanly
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
      "--max-count",
      "40",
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
      for (const part of opts.glob.split(",").map((s) => s.trim()).filter(Boolean)) {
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

    const timer = setTimeout(() => {
      truncated = true;
      child.kill("SIGTERM");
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
      const submatch = Array.isArray(data.submatches) ? data.submatches[0] : null;
      const byteStart = typeof submatch?.start === "number" ? submatch.start : 0;
      const byteEnd = typeof submatch?.end === "number" ? submatch.end : byteStart;
      // Convert UTF-8 byte offsets from ripgrep to JS UTF-16 code unit indices
      const buf = Buffer.from(lineText, "utf8");
      const matchStart = buf.subarray(0, byteStart).toString("utf8").length;
      const matchEnd = buf.subarray(0, byteEnd).toString("utf8").length;

      const relPath = normalizeRelPath(safeRoot, filePath);
      let group = byFile.get(filePath);
      if (!group) {
        group = { filePath, relativePath: relPath, matches: [] };
        byFile.set(filePath, group);
      }
      group.matches.push({
        line: lineNum,
        column: matchStart + 1,
        text: lineText.slice(0, 320),
        matchStart: Math.min(matchStart, 320),
        matchEnd: Math.min(matchEnd, 320),
      });
      totalMatches += 1;
      if (totalMatches >= maxMatches) {
        truncated = true;
        child.kill("SIGTERM");
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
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
  let matcher: RegExp;

  if (opts.regex) {
    matcher = new RegExp(query, opts.caseSensitive ? "g" : "gi");
  } else {
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(escaped, opts.caseSensitive ? "g" : "gi");
  }

  async function walk(dir: string) {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(full);
        continue;
      }
      try {
        const st = await stat(full);
        if (st.size > 1_000_000) continue;
        const buf = await readFile(full);
        if (buf.subarray(0, 4096).includes(0)) continue; // binary
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        const groupMatches: ProjectContentSearchFileGroup["matches"] = [];
        for (let i = 0; i < lines.length; i += 1) {
          matcher.lastIndex = 0;
          const hit = matcher.exec(lines[i]);
          if (!hit) continue;
          groupMatches.push({
            line: i + 1,
            column: hit.index + 1,
            text: lines[i].slice(0, 320),
            matchStart: Math.min(hit.index, 320),
            matchEnd: Math.min(hit.index + hit[0].length, 320),
          });
          totalMatches += 1;
          if (groupMatches.length >= 40) break;
          if (totalMatches >= maxMatches) {
            truncated = true;
            break;
          }
        }
        if (groupMatches.length > 0) {
          files.push({
            filePath: full,
            relativePath: normalizeRelPath(safeRoot, full),
            matches: groupMatches,
          });
        }
      } catch {
        // ignore unreadable file
      }
    }
  }

  await walk(safeRoot);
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
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of output.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const path = parts.slice(2).join("\t");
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
    const br = await runGit(safeRoot, ["status", "--porcelain=v1", "-b", "-uall", "-z"]);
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
      runGit(safeRoot, ["diff", "--numstat"]).catch(() => ({ stdout: "" })),
      runGit(safeRoot, ["diff", "--cached", "--numstat"]).catch(() => ({ stdout: "" })),
    ]);
    const unstagedStats = parseNumstat(unstagedStatRes.stdout);
    const stagedStats = parseNumstat(stagedStatRes.stdout);

    const files: GitFileChange[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0];
      const y = entry[1];
      const rel = entry.slice(3);
      let oldPath: string | undefined;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        oldPath = tokens[i + 1] || undefined;
        i += 1;
      }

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
  const { safeRel, absPath } = assertSafeRelativePath(safeRoot, relativePath);

  // Check if file is untracked
  const statusRes = await runGit(safeRoot, ["status", "--porcelain=v1", "--", safeRel]).catch(() => ({ stdout: "" }));
  const isUntracked = statusRes.stdout.startsWith("?? ");

  if (isUntracked && !staged) {
    try {
      const buf = await readFile(absPath);
      if (buf.subarray(0, 4096).includes(0)) {
        return { relativePath: safeRel, staged: false, isBinary: true, isUntracked: true, oldContent: "", newContent: "", patch: "" };
      }
      const newContent = buf.toString("utf8");
      const lines = newContent.split(/\r?\n/);
      const patch = [
        `--- /dev/null`,
        `+++ b/${safeRel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`),
      ].join("\n");
      return { relativePath: safeRel, staged: false, isBinary: false, isUntracked: true, oldContent: "", newContent, patch };
    } catch {
      return { relativePath: safeRel, staged: false, isBinary: false, isUntracked: true, oldContent: "", newContent: "", patch: "" };
    }
  }

  const diffArgs = staged
    ? ["diff", "--cached", "-U3", "--no-color", "--", safeRel]
    : ["diff", "-U3", "--no-color", "--", safeRel];
  const diffOut = await runGit(safeRoot, diffArgs).catch(() => ({ stdout: "" }));
  const patch = diffOut.stdout;
  const isBinary = /^Binary files .* differ$/m.test(patch);
  if (isBinary) {
    return { relativePath: safeRel, staged, isBinary: true, isUntracked: false, oldContent: "", newContent: "", patch };
  }

  let oldContent = "";
  let newContent = "";
  try {
    const oldRef = staged ? `HEAD:${safeRel}` : `:0:${safeRel}`;
    const res = await runGit(safeRoot, ["show", oldRef]);
    oldContent = res.stdout;
  } catch {
    try {
      const res = await runGit(safeRoot, ["show", `HEAD:${safeRel}`]);
      oldContent = res.stdout;
    } catch {
      oldContent = "";
    }
  }

  if (staged) {
    try {
      const res = await runGit(safeRoot, ["show", `:0:${safeRel}`]);
      newContent = res.stdout;
    } catch {
      newContent = "";
    }
  } else {
    try {
      const buf = await readFile(absPath);
      newContent = buf.subarray(0, 4096).includes(0) ? "" : buf.toString("utf8");
    } catch {
      newContent = "";
    }
  }

  return { relativePath: safeRel, staged, isBinary: false, isUntracked: false, oldContent, newContent, patch };
}

export async function stageGitFile(safeRoot: string, relativePath: string): Promise<{ ok: boolean }> {
  const { safeRel } = assertSafeRelativePath(safeRoot, relativePath);
  await runGit(safeRoot, ["add", "--", safeRel]);
  return { ok: true };
}

export async function unstageGitFile(safeRoot: string, relativePath: string): Promise<{ ok: boolean }> {
  const { safeRel } = assertSafeRelativePath(safeRoot, relativePath);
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
  isUntracked: boolean
): Promise<{ ok: boolean }> {
  const { safeRel, absPath } = assertSafeRelativePath(safeRoot, relativePath);
  if (isUntracked) {
    await unlink(absPath);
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

shell = sys.argv[1] if len(sys.argv) > 1 else "/bin/zsh"
cols = int(sys.argv[2]) if len(sys.argv) > 2 else 80
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 24

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.environ["LANG"] = os.environ.get("LANG", "en_US.UTF-8")
    os.environ["LC_CTYPE"] = "UTF-8"
    os.execv(shell, [shell, "-l"])

def set_size(c, r):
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
            os.write(stdout_fd, data)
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
                        os.write(master_fd, msg.get("d", "").encode("utf-8"))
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

  create(safeRoot: string, cols = 80, rows = 24): { id: string; shell: string; cwd: string } {
    const id = `term-${randomUUID().slice(0, 10)}`;
    const shell = process.env.SHELL || (process.platform === "win32" ? "powershell.exe" : "/bin/zsh");
    const pythonBin =
      process.platform !== "win32"
        ? findExecutable("python3", ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"])
        : null;

    const usePtyBridge = Boolean(pythonBin);
    const cleanEnv = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: process.env.LANG || "en_US.UTF-8",
    };

    const child = usePtyBridge
      ? spawn(pythonBin!, ["-u", "-c", PYTHON_PTY_BRIDGE, shell, String(cols), String(rows)], {
          cwd: safeRoot,
          env: cleanEnv,
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(shell, process.platform === "win32" ? [] : ["-i"], {
          cwd: safeRoot,
          env: cleanEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });

    const decoder = new StringDecoder("utf8");
    const session: LiveTerminal = { id, cwd: safeRoot, shell, usePtyBridge, child, decoder };
    this.sessions.set(id, session);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (text) this.emit({ type: "data", id, data: text });
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text) this.emit({ type: "data", id, data: text });
    });

    child.on("close", (code) => {
      const tail = decoder.end();
      if (tail) this.emit({ type: "data", id, data: tail });
      this.sessions.delete(id);
      this.emit({ type: "exit", id, exitCode: code ?? 0 });
    });

    child.on("error", (err) => {
      this.emit({ type: "data", id, data: `\r\n[终端启动失败: ${err.message}]\r\n` });
    });

    return { id, shell: shell.split("/").pop() || shell, cwd: safeRoot };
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
      s.child.kill("SIGTERM");
      setTimeout(() => {
        if (!s.child.killed) s.child.kill("SIGKILL");
      }, 600).unref();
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
