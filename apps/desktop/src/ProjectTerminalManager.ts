import { spawn, type ChildProcess } from "node:child_process";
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
import os, sys, pty, select, signal, struct, fcntl, termios, json, time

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
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sig)
        except Exception:
            pass
    deadline = time.monotonic() + 0.35
    while time.monotonic() < deadline:
        try:
            os.waitpid(pid, os.WNOHANG)
        except Exception:
            pass
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            break
        except Exception:
            break
        time.sleep(0.025)
    else:
        try:
            os.killpg(pid, signal.SIGKILL)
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

    const cleanEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(?:VELOOM|ELECTRON)_/i.test(k)) cleanEnv[k] = v;
    }
    cleanEnv.TERM = "xterm-256color";
    cleanEnv.COLORTERM = "truecolor";
    cleanEnv.LANG = process.env.LANG || "en_US.UTF-8";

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

  disposeProject(projectRoot: string): number {
    const rootCandidates = [resolve(projectRoot)];
    try {
      const real = realpathSync(projectRoot);
      if (!rootCandidates.includes(real)) rootCandidates.push(real);
    } catch {
      // directory may no longer exist
    }
    let disposed = 0;
    for (const [id, session] of Array.from(this.sessions.entries())) {
      const cwdCandidates = [resolve(session.cwd)];
      try {
        const realCwd = realpathSync(session.cwd);
        if (!cwdCandidates.includes(realCwd)) cwdCandidates.push(realCwd);
      } catch {
        // ignore
      }
      if (cwdCandidates.some((cwd) => rootCandidates.some((root) => isContainedPath(cwd, root)))) {
        if (this.kill(id)) disposed += 1;
      }
    }
    return disposed;
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }
}
