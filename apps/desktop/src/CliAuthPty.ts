import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { join } from "node:path";
import { stripAnsiAndControls } from "@veloom/acp-gateway";
import { assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { mergeProcessEnv, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { killProcessTree } from "./OfficeProcessRunner.js";
import { findPowerShellExecutable, spawnWindowsConPty } from "./WinConPtyBridge.js";

/**
 * Zero-shell-injection POSIX PTY runner for interactive CLI authentication
 * (e.g. `opencode auth login`, `codex login`). Executes the exact
 * JSON-encoded argv directly via `os.execvp` with full raw-mode keystrokes,
 * window resize (`TIOCSWINSZ`), process-group cleanup, and exit-code propagation.
 */
const PYTHON_AUTH_PTY_BRIDGE = `
import os, sys, pty, select, signal, struct, fcntl, termios, json, time

def _on_term(signum, frame):
    raise SystemExit(143)

signal.signal(signal.SIGTERM, _on_term)

argv = json.loads(sys.argv[1])
if not isinstance(argv, list) or len(argv) == 0 or not all(isinstance(x, str) for x in argv):
    sys.stderr.write("Invalid argv for PTY exec\\n")
    sys.exit(2)

cols = max(20, min(400, int(sys.argv[2]) if len(sys.argv) > 2 else 80))
rows = max(5, min(200, int(sys.argv[3]) if len(sys.argv) > 3 else 20))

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
    try:
        os.execvp(argv[0], argv)
    except Exception as err:
        sys.stderr.write(f"exec failed: {err}\\n")
        os._exit(127)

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
exit_code = 0
waited = False

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.1)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 16384)
            except OSError:
                break
            if not data:
                break
            write_all(stdout_fd, data)
        if stdin_fd in rlist:
            try:
                chunk = os.read(stdin_fd, 16384)
            except OSError:
                break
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
                        set_size(int(msg.get("c", 80)), int(msg.get("r", 20)))
                except Exception:
                    pass
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            waited = True
            # Drain any remaining buffered PTY output before exiting
            while True:
                rdrain, _, _ = select.select([master_fd], [], [], 0.05)
                if master_fd not in rdrain:
                    break
                try:
                    tail = os.read(master_fd, 16384)
                except OSError:
                    break
                if not tail:
                    break
                write_all(stdout_fd, tail)
            if os.WIFEXITED(status):
                exit_code = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                exit_code = 128 + os.WTERMSIG(status)
            break
finally:
    try:
        os.close(master_fd)
    except Exception:
        pass
    if not waited:
        try:
            os.killpg(pid, signal.SIGHUP)
        except Exception:
            pass
        try:
            os.killpg(pid, signal.SIGTERM)
        except Exception:
            pass
        reaped = False
        for _ in range(10):
            try:
                wpid, _ = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    reaped = True
                    break
            except Exception:
                reaped = True
                break
            time.sleep(0.05)
        if not reaped:
            try:
                os.killpg(pid, signal.SIGKILL)
            except Exception:
                pass
            try:
                os.waitpid(pid, 0)
            except Exception:
                pass

sys.exit(exit_code)
`;

function findPython3(): string | null {
  if (platformAdapter.isWindows) return null;
  const known = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"];
  for (const candidate of known) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const full = join(dir, "python3");
    try {
      accessSync(full, fsConstants.X_OK);
      return full;
    } catch {
      // continue
    }
  }
  return null;
}

export interface SpawnedCliAuthHandle {
  child: ChildProcess;
  usePty: boolean;
  writeInput: (data: string, raw: boolean) => boolean;
  resize: (cols: number, rows: number) => boolean;
  kill: () => void;
}

export function resolveCliAuthSpawnSpec(
  cliPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; isWinBatch: boolean } {
  return resolveSafeSpawnCommand(cliPath, args, env, platform);
}

export function spawnCliAuthProcess(params: {
  cliPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  preferPty: boolean;
  cols?: number;
  rows?: number;
}): SpawnedCliAuthHandle {
  const { cliPath, args, env, preferPty, cols = 80, rows = 20 } = params;
  let resolvedCliPath: string | null = null;
  try {
    resolvedCliPath = realpathSync(cliPath);
  } catch {
    resolvedCliPath = null;
  }
  assertAllowedCliProvider({ command: cliPath, args, resolvedPath: resolvedCliPath });
  const normalizedEnv = mergeProcessEnv(env, {});
  const pythonBin = !platformAdapter.isWindows && preferPty ? findPython3() : null;
  const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
  const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));

  const launch = pythonBin ? null : resolveCliAuthSpawnSpec(cliPath, args, normalizedEnv);
  const winConPtyChild =
    platformAdapter.isWindows && preferPty && launch && findPowerShellExecutable(normalizedEnv)
      ? spawnWindowsConPty({
          shell: launch.command,
          args: launch.args,
          cwd: process.cwd(),
          cols: safeCols,
          rows: safeRows,
          env: mergeProcessEnv(normalizedEnv, {
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
          }),
        })
      : null;
  const usePty = Boolean(pythonBin || winConPtyChild);
  const child =
    winConPtyChild ??
    (pythonBin
      ? spawn(
          pythonBin,
          [
            "-u",
            "-c",
            PYTHON_AUTH_PTY_BRIDGE,
            JSON.stringify([cliPath, ...args]),
            String(safeCols),
            String(safeRows),
          ],
          {
            env: {
              ...normalizedEnv,
              TERM: "xterm-256color",
              COLORTERM: "truecolor",
            },
            stdio: ["pipe", "pipe", "pipe"],
          }
        )
      : spawn(launch!.command, launch!.args, {
          env: normalizedEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        }));

  child.stdin?.on("error", () => {});

  return {
    child,
    usePty,
    writeInput(data: string, raw: boolean): boolean {
      if (!child.stdin || child.stdin.destroyed) return false;
      try {
        if (usePty) {
          const payload = raw ? data : `${data}\r`;
          child.stdin.write(`${JSON.stringify({ t: "i", d: payload })}\n`);
        } else {
          child.stdin.write(raw ? data : `${data}\n`);
        }
        return true;
      } catch {
        return false;
      }
    },
    resize(nextCols: number, nextRows: number): boolean {
      if (!usePty || !child.stdin || child.stdin.destroyed) return false;
      const c = Math.max(20, Math.min(400, Math.floor(nextCols)));
      const r = Math.max(5, Math.min(200, Math.floor(nextRows)));
      try {
        child.stdin.write(`${JSON.stringify({ t: "r", c, r })}\n`);
        return true;
      } catch {
        return false;
      }
    },
    kill(): void {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          killProcessTree(child);
          return;
        }
        try {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 600).unref();
        } catch {
          // ignore
        }
      }
    },
  };
}

export function cliOutputAnnouncedBrowser(cleaned: string): boolean {
  if (/\b(?:opening|opened|launching|launched)\b[^\r\n]{0,48}\bbrowser\b/i.test(cleaned)) {
    return true;
  }
  return (
    cleaned.includes("正在打开浏览器") ||
    cleaned.includes("已打开浏览器") ||
    cleaned.includes("已在浏览器中打开")
  );
}

/**
 * Produces an actionable, accurate Chinese diagnostic when a CLI auth process exits
 * with a non-zero status, avoiding bogus "browser auth" hints when no browser was opened.
 */
export function diagnoseCliAuthExit(params: {
  code: number | null;
  signal: NodeJS.Signals | null;
  tailOutput: string;
  openedBrowser: boolean;
}): string {
  const { code, signal, tailOutput, openedBrowser } = params;
  const cleaned = stripAnsiAndControls(tailOutput);

  if (/database is not empty and has no session table/i.test(cleaned)) {
    return "检测到本地数据库版本冲突（旧版 v1 CLI 无法读取新版桌面端 v2 数据库），请在设置中切换或升级至 v2 CLI 路径后重试。";
  }

  if (/raw mode is not supported|not a tty|inappropriate ioctl/i.test(cleaned)) {
    return "该 CLI 登录向导需要交互式终端（PTY）支持，当前运行环境缺少 PTY 能力。";
  }

  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("at ") && !/^[-─━═]+$/.test(line));
  const detail = lines.at(-1)?.slice(0, 180) ?? "";
  const statusTag = String(signal ?? code ?? "未知");

  if (openedBrowser) {
    return `登录进程已退出（${statusTag}），如已在浏览器完成授权请点击“检测登录状态”`;
  }
  if (detail) {
    return `登录进程异常退出（${statusTag}）：${detail}`;
  }
  return `登录进程异常退出（${statusTag}），请展开下方输出日志查看详情`;
}
