import { execFile } from "node:child_process";

export interface TerminateAcpChildOptions {
  platform?: NodeJS.Platform;
  graceMs?: number;
  timeoutMs?: number;
  taskkillImpl?: (pid: number, onDone: (err: Error | null) => void) => void;
}

export interface AcpTerminableChild {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once: (event: "exit", listener: () => void) => unknown;
  stdin?: { end: () => unknown };
}

export async function terminateAcpChildProcess(
  child: AcpTerminableChild,
  options?: TerminateAcpChildOptions
): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  const platform = options?.platform ?? process.platform;
  const timeoutMs = Math.max(50, options?.timeoutMs ?? 3000);
  const winGraceMs = Math.max(0, Math.min(timeoutMs, options?.graceMs ?? 150));

  if (platform === "win32") {
    // On Windows, npm ACP CLIs run under `cmd.exe /d /c <cli>.cmd`.
    // Never send `child.kill("SIGTERM")` before `taskkill /T /F`, because libuv kills `cmd.exe`
    // immediately via TerminateProcess and orphans the entire descendant process tree.
    const runTaskkill =
      options?.taskkillImpl ??
      ((targetPid: number, onDone: (err: Error | null) => void) => {
        execFile("taskkill", ["/PID", String(targetPid), "/T", "/F"], { windowsHide: true }, (err) => {
          onDone(err);
        });
      });
    await new Promise<void>((resolveClose) => {
      let settled = false;
      let killDispatched = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        resolveClose();
      };
      const dispatchTreeKill = () => {
        if (settled || killDispatched || child.exitCode !== null || child.signalCode !== null) return;
        killDispatched = true;
        runTaskkill(pid, (err) => {
          if (err && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        });
      };
      const hardTimer = setTimeout(() => {
        dispatchTreeKill();
        finish();
      }, timeoutMs);
      hardTimer.unref?.();
      const graceTimer = setTimeout(() => {
        dispatchTreeKill();
      }, winGraceMs);
      graceTimer.unref?.();
      child.once("exit", finish);
      try {
        child.stdin?.end();
      } catch {
        // ignore destroyed/locked stdin; still proceed to terminate process tree
      }
      if (winGraceMs === 0) {
        clearTimeout(graceTimer);
        dispatchTreeKill();
      }
    });
    return;
  }

  const signalTree = (sig: "SIGTERM" | "SIGKILL"): boolean => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      try {
        return child.kill(sig);
      } catch {
        return false;
      }
    }
  };
  await new Promise<void>((resolveClose) => {
    const timer = setTimeout(() => {
      signalTree("SIGKILL");
      resolveClose();
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* group already empty */
      }
      resolveClose();
    });
    try {
      child.stdin?.end();
    } catch {
      // ignore destroyed/locked stdin; still proceed to terminate child process
    }
    if (!signalTree("SIGTERM")) {
      clearTimeout(timer);
      resolveClose();
    }
  });
}
