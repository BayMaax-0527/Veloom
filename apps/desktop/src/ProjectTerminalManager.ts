import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { isContainedPath } from "@veloom/shared/SecurityRules.js";
import type { TerminalEvent } from "@veloom/shared/Types.js";
import { findPowerShellExecutable, spawnWindowsConPty } from "./WinConPtyBridge.js";

export function findExecutable(name: string, candidates: string[]): string | null {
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

// ---------------------------------------------------------------------------
// Interactive POSIX PTY Terminal Session Manager (zero native C++ addons)
// ---------------------------------------------------------------------------

const PYTHON_PTY_BRIDGE = `
import os, sys, pty, select, signal, struct, fcntl, termios, json, time, subprocess

def _on_term(signum, frame):
    raise SystemExit(0)

def _collect_subtree(root_pid, fd):
    own_pgid = os.getpgrp()
    own_pid = os.getpid()
    pids = {root_pid}
    pgids = set()
    if root_pid > 1 and root_pid != own_pgid:
        pgids.add(root_pid)
    try:
        fg = os.tcgetpgrp(fd)
        if fg > 1 and fg != own_pgid:
            pgids.add(fg)
    except Exception:
        pass
    try:
        out = subprocess.check_output(
            ["ps", "-axo", "pid=,ppid=,pgid="],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=0.5,
        )
        children = {}
        pgid_map = {}
        for line in out.splitlines():
            parts = line.split()
            if len(parts) != 3:
                continue
            p, pp, pg = int(parts[0]), int(parts[1]), int(parts[2])
            children.setdefault(pp, []).append(p)
            pgid_map[p] = pg
        queue = [root_pid]
        while queue:
            cur = queue.pop()
            pg = pgid_map.get(cur)
            if pg and pg > 1 and pg != own_pgid:
                pgids.add(pg)
            for ch in children.get(cur, ()):
                if ch != own_pid and ch not in pids:
                    pids.add(ch)
                    queue.append(ch)
    except Exception:
        pass
    return pids, pgids

signal.signal(signal.SIGTERM, _on_term)

shell = sys.argv[1] if len(sys.argv) > 1 else "/bin/zsh"
cols = max(20, min(400, int(sys.argv[2]) if len(sys.argv) > 2 else 80))
rows = max(5, min(200, int(sys.argv[3]) if len(sys.argv) > 3 else 24))

pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    if sys.platform == "darwin":
        os.environ["LANG"] = os.environ.get("LANG") or "en_US.UTF-8"
        os.environ["LC_CTYPE"] = "UTF-8"
    else:
        os.environ["LANG"] = os.environ.get("LANG") or "C.UTF-8"
        if not os.environ.get("LC_CTYPE") or os.environ.get("LC_CTYPE") == "UTF-8":
            os.environ["LC_CTYPE"] = os.environ["LANG"]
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
    for ign_sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        try:
            signal.signal(ign_sig, signal.SIG_IGN)
        except Exception:
            pass
    target_pids, target_pgids = _collect_subtree(pid, master_fd)
    try:
        os.close(master_fd)
    except Exception:
        pass
    for sig in (signal.SIGHUP, signal.SIGTERM):
        for pg in target_pgids:
            try:
                os.killpg(pg, sig)
            except Exception:
                pass
        for p in target_pids:
            try:
                os.kill(p, sig)
            except Exception:
                pass
    deadline = time.monotonic() + 0.35
    while time.monotonic() < deadline:
        try:
            os.waitpid(pid, os.WNOHANG)
        except Exception:
            pass
        still_alive = False
        for p in list(target_pids):
            try:
                os.kill(p, 0)
                still_alive = True
            except ProcessLookupError:
                target_pids.discard(p)
            except Exception:
                target_pids.discard(p)
        if not still_alive:
            break
        time.sleep(0.025)
    else:
        for pg in target_pgids:
            try:
                os.killpg(pg, signal.SIGKILL)
            except Exception:
                pass
        for p in target_pids:
            try:
                os.kill(p, signal.SIGKILL)
            except Exception:
                pass
        try:
            os.waitpid(pid, os.WNOHANG)
        except Exception:
            pass
`;

export const DEFAULT_TERMINAL_OWNER_WINDOW_ID = "main";
export const TERMINAL_OUTPUT_BUFFER_MAX_BYTES = 128 * 1024;

export interface TerminalCreateOptions {
  ownerWindowId?: string;
}

export interface TerminalAttachResult {
  ok: boolean;
  id: string;
  bufferedOutput: string;
  alive: boolean;
  cwd?: string;
  shell?: string;
  exitCode?: number;
  error?: string;
}

function sliceUtf8From(buf: Buffer, startOffset: number): Buffer {
  let start = Math.max(0, startOffset);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  if (start >= buf.length) return Buffer.alloc(0);
  return Buffer.from(buf.subarray(start));
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  return sliceUtf8From(buf, buf.length - maxBytes);
}

/**
 * Byte-bounded UTF-8 ring buffer that trims oldest output on UTF-8 codepoint
 * boundaries so multi-byte characters are never split mid-codepoint.
 */
export class Utf8RingBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(maxBytes: number = TERMINAL_OUTPUT_BUFFER_MAX_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  append(text: string): void {
    if (!text || this.maxBytes <= 0) return;
    const chunk = Buffer.from(text, "utf8");
    if (chunk.length === 0) return;

    if (chunk.length >= this.maxBytes) {
      const trimmed = sliceUtf8Tail(chunk, this.maxBytes);
      this.chunks = trimmed.length > 0 ? [trimmed] : [];
      this.totalBytes = trimmed.length;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        const trimmedHead = sliceUtf8From(head, overflow);
        this.totalBytes -= head.length - trimmedHead.length;
        if (trimmedHead.length === 0) {
          this.chunks.shift();
        } else {
          this.chunks[0] = trimmedHead;
        }
        break;
      }
    }

    if (this.chunks.length > 512) {
      this.chunks = [Buffer.concat(this.chunks, this.totalBytes)];
    }
  }

  readAll(): string {
    if (this.chunks.length === 0) return "";
    if (this.chunks.length === 1) return this.chunks[0]!.toString("utf8");
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }

  byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }
}

interface LiveTerminal {
  id: string;
  cwd: string;
  shell: string;
  ownerWindowId: string;
  usePtyBridge: boolean;
  child: ChildProcess;
  decoder: StringDecoder;
  outputBuffer: Utf8RingBuffer;
  disposed: boolean;
}

interface ExitedTerminalSnapshot {
  id: string;
  cwd: string;
  shell: string;
  ownerWindowId: string;
  exitCode: number;
  bufferedOutput: string;
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, LiveTerminal>();
  private readonly exitedSessions = new Map<string, ExitedTerminalSnapshot>();
  private readonly emit: (event: TerminalEvent, ownerWindowId?: string) => void;

  constructor(emit: (event: TerminalEvent, ownerWindowId?: string) => void) {
    this.emit = emit;
  }

  private static readonly MAX_TERMINAL_SESSIONS = 16;
  private static readonly MAX_EXITED_SNAPSHOTS = 32;

  private recordAndEmitData(session: LiveTerminal, data: string): void {
    if (!data) return;
    session.outputBuffer.append(data);
    this.emit({ type: "data", id: session.id, data }, session.ownerWindowId);
  }

  private storeExitedSnapshot(session: LiveTerminal, exitCode: number): void {
    this.exitedSessions.delete(session.id);
    this.exitedSessions.set(session.id, {
      id: session.id,
      cwd: session.cwd,
      shell: basename(session.shell) || session.shell,
      ownerWindowId: session.ownerWindowId,
      exitCode,
      bufferedOutput: session.outputBuffer.readAll(),
    });
    while (this.exitedSessions.size > TerminalSessionManager.MAX_EXITED_SNAPSHOTS) {
      const oldestKey = this.exitedSessions.keys().next().value;
      if (!oldestKey) break;
      this.exitedSessions.delete(oldestKey);
    }
  }

  create(
    safeRoot: string,
    cols = 80,
    rows = 24,
    options?: TerminalCreateOptions
  ): { id: string; shell: string; cwd: string } {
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

    const cleanEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(?:VELOOM|ELECTRON)_/i.test(k)) cleanEnv[k] = v;
    }
    cleanEnv.TERM = "xterm-256color";
    cleanEnv.COLORTERM = "truecolor";
    cleanEnv.LANG = process.env.LANG || (platformAdapter.isMac ? "en_US.UTF-8" : "C.UTF-8");
    if (platformAdapter.isWindows) {
      cleanEnv.PYTHONUTF8 = cleanEnv.PYTHONUTF8 || "1";
    }

    const safeCols = Math.max(20, Math.min(400, Math.floor(cols || 80)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows || 24)));
    const spawnOpts = {
      cwd: safeRoot,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
      detached: !platformAdapter.isWindows,
      windowsHide: true,
    };
    const winConPtyChild =
      platformAdapter.isWindows && findPowerShellExecutable(cleanEnv)
        ? spawnWindowsConPty({ shell, cwd: safeRoot, cols: safeCols, rows: safeRows, env: cleanEnv })
        : null;
    const usePtyBridge = Boolean(pythonBin || winConPtyChild);
    const child =
      winConPtyChild ??
      (pythonBin
        ? spawn(
            pythonBin,
            ["-u", "-c", PYTHON_PTY_BRIDGE, shell, String(safeCols), String(safeRows)],
            spawnOpts
          )
        : spawn(shell, platformAdapter.isWindows ? [] : ["-i"], spawnOpts));
    child.stdin?.on("error", () => {});

    const decoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const ownerWindowId = options?.ownerWindowId?.trim() || DEFAULT_TERMINAL_OWNER_WINDOW_ID;
    const session: LiveTerminal = {
      id,
      cwd: safeRoot,
      shell,
      ownerWindowId,
      usePtyBridge,
      child,
      decoder,
      outputBuffer: new Utf8RingBuffer(TERMINAL_OUTPUT_BUFFER_MAX_BYTES),
      disposed: false,
    };
    this.sessions.set(id, session);
    if (!usePtyBridge) {
      const hint = platformAdapter.isWindows
        ? "[提示] 当前处于基础管道终端模式，部分全屏交互式 CLI 可能受限。\r\n"
        : "[提示] 未检测到 python3，当前以基础管道模式运行终端（无 PTY 窗口缩放与交互控制）。安装 Python 3 后重开终端即可启用完整 PTY。\r\n";
      this.recordAndEmitData(session, hint);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (text) this.recordAndEmitData(session, text);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      if (text) this.recordAndEmitData(session, text);
    });

    child.on("close", (code) => {
      const tail = decoder.end() + stderrDecoder.end();
      if (tail) this.recordAndEmitData(session, tail);
      this.sessions.delete(id);
      if (!session.disposed) {
        this.storeExitedSnapshot(session, code ?? 0);
      }
      this.emit({ type: "exit", id, exitCode: code ?? 0 }, session.ownerWindowId);
    });

    child.on("error", (err) => {
      this.recordAndEmitData(session, `\r\n[终端启动失败: ${err.message}]\r\n`);
    });

    return { id, shell: basename(shell) || shell, cwd: safeRoot };
  }

  attach(id: string, newOwnerWindowId?: string): TerminalAttachResult {
    const nextOwner = newOwnerWindowId?.trim();
    const live = this.sessions.get(id);
    if (live) {
      if (nextOwner) {
        live.ownerWindowId = nextOwner;
      }
      return {
        ok: true,
        id: live.id,
        bufferedOutput: live.outputBuffer.readAll(),
        alive: true,
        cwd: live.cwd,
        shell: basename(live.shell) || live.shell,
      };
    }
    const exited = this.exitedSessions.get(id);
    if (exited) {
      if (nextOwner) {
        exited.ownerWindowId = nextOwner;
      }
      return {
        ok: true,
        id: exited.id,
        bufferedOutput: exited.bufferedOutput,
        alive: false,
        cwd: exited.cwd,
        shell: exited.shell,
        exitCode: exited.exitCode,
      };
    }
    return {
      ok: false,
      id,
      bufferedOutput: "",
      alive: false,
      error: "Terminal session not found",
    };
  }

  setOwner(id: string, ownerWindowId: string): boolean {
    const cleanOwner = ownerWindowId.trim();
    if (!cleanOwner) return false;
    const live = this.sessions.get(id);
    if (live) {
      live.ownerWindowId = cleanOwner;
      return true;
    }
    const exited = this.exitedSessions.get(id);
    if (exited) {
      exited.ownerWindowId = cleanOwner;
      return true;
    }
    return false;
  }

  getOwner(id: string): string | null {
    return this.sessions.get(id)?.ownerWindowId ?? this.exitedSessions.get(id)?.ownerWindowId ?? null;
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
    this.exitedSessions.delete(id);
    const s = this.sessions.get(id);
    if (!s) return false;
    s.disposed = true;
    this.sessions.delete(id);
    try {
      s.child.stdin?.end();
    } catch {
      // ignore stdin errors so process-group termination still executes
    }
    this.terminateChildTree(s.child);
    return true;
  }

  private terminateChildTree(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    if (platformAdapter.isWindows) {
      if (pid && pid > 0) {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.unref();
          return;
        } catch {
          // fallback to direct kill
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      return;
    }

    const signalGroup = (sig: "SIGTERM" | "SIGKILL"): void => {
      if (pid && pid > 0) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // Process group may already have exited or not be leader; fallback to direct signal
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };

    signalGroup("SIGTERM");
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        signalGroup("SIGKILL");
      }
    }, 800);
    timer.unref();
    child.once("exit", () => clearTimeout(timer));
  }

  activeCount(): number {
    return this.sessions.size;
  }

  disposeByOwner(ownerWindowId: string): number {
    const cleanOwner = ownerWindowId.trim();
    if (!cleanOwner) return 0;
    let disposed = 0;
    for (const [id, session] of Array.from(this.sessions.entries())) {
      if (session.ownerWindowId === cleanOwner) {
        if (this.kill(id)) disposed += 1;
      }
    }
    for (const [id, exited] of Array.from(this.exitedSessions.entries())) {
      if (exited.ownerWindowId === cleanOwner) {
        this.exitedSessions.delete(id);
      }
    }
    return disposed;
  }

  disposeProject(projectRoot: string): number {
    const rootCandidates = [resolve(projectRoot)];
    try {
      const real = realpathSync(projectRoot);
      if (!rootCandidates.includes(real)) rootCandidates.push(real);
    } catch {
      // directory may no longer exist
    }
    const matchesProject = (cwd: string): boolean => {
      const cwdCandidates = [resolve(cwd)];
      try {
        const realCwd = realpathSync(cwd);
        if (!cwdCandidates.includes(realCwd)) cwdCandidates.push(realCwd);
      } catch {
        // ignore
      }
      return cwdCandidates.some((candidate) =>
        rootCandidates.some((root) => isContainedPath(candidate, root))
      );
    };
    let disposed = 0;
    for (const [id, session] of Array.from(this.sessions.entries())) {
      if (matchesProject(session.cwd)) {
        if (this.kill(id)) disposed += 1;
      }
    }
    for (const [id, exited] of Array.from(this.exitedSessions.entries())) {
      if (matchesProject(exited.cwd)) {
        this.exitedSessions.delete(id);
      }
    }
    return disposed;
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
    this.exitedSessions.clear();
  }
}
