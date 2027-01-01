import { type ChildProcess, spawn } from "node:child_process";
import { stripAnsiAndControls } from "@veloom/acp-gateway";
import { assertAllowedCliProvider } from "@veloom/shared/BlockedProviders.js";
import type { CliInstallEvent } from "@veloom/shared/Types.js";
import { mergeProcessEnv } from "@veloom/shared/WinFsHelpers.js";
import { killProcessTree } from "./OfficeProcessRunner.js";

export interface RunningCliInstallProcess {
  child?: ChildProcess;
  abortController: AbortController;
  canceled: boolean;
}

export function terminateInstallerChildTree(child: ChildProcess | undefined, graceMs = 600): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  killProcessTree(child, graceMs);
}

export function runInstallerSubprocess(params: {
  providerId: string;
  entry: RunningCliInstallProcess;
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdinText?: string;
  onEvent: (event: CliInstallEvent) => void;
}): Promise<void> {
  const { providerId, entry, command, args, env, stdinText, onEvent } = params;
  return new Promise((resolvePromise, rejectPromise) => {
    try {
      assertAllowedCliProvider({ providerId, command, args });
    } catch (err) {
      rejectPromise(err);
      return;
    }
    const childEnv = mergeProcessEnv(process.env, env);
    const winCmdBatch =
      process.platform === "win32" &&
      (/\.(?:cmd|bat)$/i.test(command) || /^(?:npm|npx|pnpm|yarn)$/i.test(command));
    const winMetaRe = /[\r\n\0&|<>^%!"]/;
    if (winCmdBatch && (winMetaRe.test(command) || args.some((arg) => winMetaRe.test(arg)))) {
      rejectPromise(new Error(`不安全的 Windows 批处理参数，已拒绝启动 ${command}`));
      return;
    }
    const spawnCmd = winCmdBatch
      ? childEnv.ComSpec || childEnv.COMSPEC || process.env.ComSpec || "cmd.exe"
      : command;
    const spawnArgs = winCmdBatch ? ["/d", "/c", command, ...args] : args;
    const child = spawn(spawnCmd, spawnArgs, {
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    entry.child = child;
    let tailLog = "";

    const emitChunk = (buf: Buffer | string) => {
      const text = stripAnsiAndControls(String(buf));
      if (!text) return;
      tailLog = (tailLog + text).slice(-2400);
      onEvent({ providerId, phase: "installing", logChunk: text });
    };

    child.stdout?.on("data", emitChunk);
    child.stderr?.on("data", emitChunk);
    child.stdin?.on("error", () => {});

    if (stdinText !== undefined) {
      child.stdin?.write(stdinText);
    }
    child.stdin?.end();

    child.on("error", (err) => {
      rejectPromise(new Error(`无法启动 ${command}：${err.message}`));
    });
    child.once("close", (code, signal) => {
      if (entry.canceled) {
        rejectPromise(new Error("已取消安装"));
        return;
      }
      if (code === 0) {
        resolvePromise();
      } else {
        const reason = tailLog.trim().split(/\r?\n/).slice(-3).join(" | ");
        rejectPromise(new Error(reason || `${command} 退出异常 (${signal ?? code})`));
      }
    });
  });
}
