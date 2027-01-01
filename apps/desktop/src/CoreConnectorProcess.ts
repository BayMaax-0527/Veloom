import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import {
  isWindowsBatchFile,
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  resolveWindowsShebangCommand,
  setSingleEnvPath,
  WIN_CMD_META_RE,
} from "@veloom/shared/WinFsHelpers.js";
import { hash } from "@veloom/context-loom/core/Contracts.js";
import { expandSearchBinDirs, resolveExecutable } from "@veloom/acp-gateway/Registry.js";
import { ConnectorIssue, ensure, type Session } from "./CoreConnectorSession.js";
import { killProcessTree } from "./OfficeProcessRunner.js";

const limit = 2 * 1024 * 1024;
const blockedShell =
  /^(?:bash|sh|zsh|fish|dash|cmd|powershell|pwsh|env|sudo|osascript|xargs|open|curl|wget|ssh|rundll32|wscript|cscript|mshta)(?:\.(?:exe|cmd|bat))?$/i;
const packageRunner = /^(?:npx|npm|bunx|uv|uvx|pipx|yarn|pnpm)(?:\.(?:exe|cmd|bat))?$/i;
const interpreter = /^(?:node(?:js)?|python(?:\d(?:\.\d+)?)?|ruby|perl|bun|deno)(?:\.exe)?$/i;
const unsafeEnv =
  /^(?:__proto__|prototype|constructor|PATH|PATHEXT|HOME|USERPROFILE|SHELL|COMSPEC|BASH_ENV|ENV|NODE_.*|LD_.*|DYLD_.*|ELECTRON_.*|PYTHON.*|RUBY.*|PERL.*|NPM_.*|GIT_.*)$/i;
const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
] as const;
const SAFE_INHERITED_ENV_KEYS = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;
const STANDARD_SAFE_ENV_KEYS = new Set<string>(SAFE_INHERITED_ENV_KEYS);
const SECRET_ENV_KEY_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|BEARER)(?:$|_)/i;
const shellValue = /[\0\r\n]|\$\{|\{\{|^enc:v1:|^•+$|^\(\)/;
const SAFE_MODULE_NAME = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,120}$/;

export interface ProgramOptions {
  allowPackageRunners?: boolean;
  /** Declarative safe env overrides applied if a CLI fails due to unavailable OS keychain/keyring. */
  keychainFallbackEnv?: Record<string, string>;
}

export function configuredValue(value: unknown) {
  return typeof value === "string" && !!value.trim() && !shellValue.test(value);
}

function deriveCommandEnvPrefixes(command?: string, allowedEnvPrefixes?: readonly string[]): string[] {
  const out = new Set<string>();
  if (command?.trim()) {
    const base = basename(command.trim())
      .replace(/\.(?:exe|cmd|bat)$/i, "")
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (base.length >= 2) {
      out.add(`${base}_`);
      const stem = base.replace(/_CLI$/, "");
      if (stem.length >= 2 && stem !== base) out.add(`${stem}_`);
    }
  }
  for (const raw of allowedEnvPrefixes ?? []) {
    const clean = raw
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, "");
    if (clean.length >= 2) out.add(clean.endsWith("_") ? clean : `${clean}_`);
  }
  return [...out];
}

export function safeConnectorCustomEnv(
  customVars?: Record<string, string> | null,
  command?: string,
  allowedEnvPrefixes?: readonly string[]
): Record<string, string> {
  if (!customVars || typeof customVars !== "object") return {};
  const prefixes = deriveCommandEnvPrefixes(command, allowedEnvPrefixes);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(customVars)) {
    if (!configuredValue(v)) continue;
    if (STANDARD_SAFE_ENV_KEYS.has(k)) {
      out[k] = v.trim();
      continue;
    }
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(k) || unsafeEnv.test(k) || SECRET_ENV_KEY_RE.test(k)) {
      continue;
    }
    if (prefixes.length === 0 || prefixes.some((prefix) => k.startsWith(prefix))) {
      out[k] = v.trim();
    }
  }
  return out;
}
export function checkedEnv(env: Record<string, string> = {}) {
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    ensure(
      /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && !unsafeEnv.test(key) && !seen.has(key.toLowerCase()),
      "插件启动环境不符合只读要求"
    );
    ensure(configuredValue(value), "插件启动环境未配置完整，请在插件设置中补齐");
    seen.add(key.toLowerCase());
  }
}
async function identity(file: string) {
  const path = await realpath(file);
  const info = await stat(path);
  ensure(info.isFile(), "插件程序不可用");
  return { path, stamp: hash(path, info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs) };
}

function extraUnixBinDirs(): string[] {
  if (process.platform === "win32") return [];
  const home = homedir();
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".fnm", "current", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".cargo", "bin"),
  ];
  if (process.env.NVM_BIN) {
    dirs.unshift(process.env.NVM_BIN);
  } else {
    try {
      const nvmDir = join(home, ".nvm", "versions", "node");
      const versions = readdirSync(nvmDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions[0]) dirs.push(join(nvmDir, versions[0], "bin"));
    } catch {
      // nvm not installed
    }
  }
  return dirs;
}

export async function program(
  command: string,
  args: string[] = [],
  env: Record<string, string> = {},
  search: string[] = [],
  options: ProgramOptions = {}
) {
  checkedEnv(env);
  let keychainFallbackEnv: Record<string, string> | undefined;
  if (options.keychainFallbackEnv && Object.keys(options.keychainFallbackEnv).length > 0) {
    checkedEnv(options.keychainFallbackEnv);
    keychainFallbackEnv = { ...options.keychainFallbackEnv };
  }
  ensure(
    configuredValue(command) && (isAbsolute(command) || !/[\\/]/.test(command)),
    "请配置可用的本地插件程序"
  );
  ensure(
    args.length <= 64 && args.every((arg) => configuredValue(arg) && arg.length <= 4096),
    "插件启动参数无效"
  );
  const dirs = [
    ...expandSearchBinDirs(search),
    ...extraUnixBinDirs(),
    ...platformAdapter.extraSystemBinDirs(),
    ...readEnvPath(process.env).split(delimiter),
    ...(process.platform !== "win32" ? ["/usr/bin", "/bin"] : []),
  ].filter((dir) => isAbsolute(dir) && !shellValue.test(dir));
  const path = joinUniquePathDirs(dirs);
  const probeEnv: NodeJS.ProcessEnv = {};
  setSingleEnvPath(probeEnv, path);
  const binary = await resolveExecutable(command, probeEnv);
  ensure(binary && isAbsolute(binary), "找不到已安装的插件程序");
  const resolved = await identity(binary);
  const names = [basename(binary), basename(resolved.path)];
  const isRunner = names.some((n) => packageRunner.test(n));
  ensure(
    !names.some((n) => blockedShell.test(n) || (process.platform !== "win32" && /\.(?:cmd|bat)$/i.test(n))),
    "脉络不运行命令解释器或系统脚本，请配置具体的本地服务程序"
  );
  if (isRunner) {
    ensure(options.allowPackageRunners === true, "脉络不运行安装器和命令解释器，请先安装并配置本地服务程序");
    // Block arbitrary shell subcommands via npx -c / --call / npm run-script
    ensure(
      !args.some((a) => /^(?:-c|--call|exec|eval)$/i.test(a.trim())),
      "不允许通过包运行器执行任意 Shell 表达式"
    );
  }
  let script: Awaited<ReturnType<typeof identity>> | undefined;
  if (names.some((n) => interpreter.test(n))) {
    if (args[0] === "-m" && args[1] && SAFE_MODULE_NAME.test(args[1])) {
      // Allow safe Python/runtime module launch (e.g. `python3 -m mcp_server_foo`) without inline code eval
      ensure(!args.some((a) => /^(?:-c|-e|--eval)$/i.test(a)), "不允许执行内联解释器代码");
    } else {
      ensure(args[0] && isAbsolute(args[0]), "本地插件需要指定固定的脚本文件或模块名");
      script = await identity(args[0]);
      args = [script.path, ...args.slice(1)];
    }
  } else if (!isRunner) {
    const physical = resolved.path.replaceAll("\\", "/");
    ensure(
      !/^(?:\/(?:usr\/)?s?bin|\/System|[A-Z]:\/Windows\/(?:System32|SysWOW64))\//i.test(physical),
      "系统工具不可作为本地插件服务启动"
    );
  }
  const base: NodeJS.ProcessEnv = { HOME: homedir(), LANG: "en_US.UTF-8" };
  setSingleEnvPath(base, path);
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) base[key] = process.env[key];
  }
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    if (configuredValue(process.env[key])) base[key] = process.env[key]!.trim();
  }
  if (keychainFallbackEnv) {
    for (const key of Object.keys(keychainFallbackEnv)) {
      if (configuredValue(process.env[key])) base[key] = process.env[key]!.trim();
    }
  }
  if (process.platform === "win32") {
    const winRequired = new Set([
      "userprofile",
      "appdata",
      "localappdata",
      "systemroot",
      "systemdrive",
      "temp",
      "tmp",
      "comspec",
      "pathext",
    ]);
    for (const [envKey, envVal] of Object.entries(process.env)) {
      if (envVal && winRequired.has(envKey.toLowerCase())) {
        base[envKey] = envVal;
      }
    }
  }
  // No inherited API keys, injected runtime arguments, workspace cwd or proxy credentials.
  const cwd = dirname(script?.path ?? resolved.path);
  return {
    executable: resolved.path,
    args,
    cwd,
    env: mergeProcessEnv(base, env),
    ...(keychainFallbackEnv ? { keychainFallbackEnv } : {}),
    stamp: hash(resolved.stamp, script?.stamp, args, env, keychainFallbackEnv ?? null, path),
  };
}
export type Program = Awaited<ReturnType<typeof program>>;

/** Guard against CVE-2024-27980 style cmd.exe injection when launching .cmd/.bat shims on Windows. */
export function assertSafeWinBatchArgs(args: readonly string[], executable?: string): void {
  if (executable !== undefined && WIN_CMD_META_RE.test(executable)) {
    throw new ConnectorIssue("Windows 批处理插件路径包含不安全的命令元字符，已拒绝启动");
  }
  for (const arg of args) {
    if (WIN_CMD_META_RE.test(arg)) {
      throw new ConnectorIssue("Windows 批处理插件参数包含不安全的命令元字符，已拒绝启动");
    }
  }
}

export function resolveConnectorSpawnSpec(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; shell: false } {
  const shebang = resolveWindowsShebangCommand(executable, args, env, platform);
  if (shebang) {
    return { command: shebang.command, args: shebang.args, shell: false };
  }
  if (!isWindowsBatchFile(executable, platform)) {
    return { command: executable, args: [...args], shell: false };
  }
  assertSafeWinBatchArgs(args, executable);
  const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
  return {
    command: comspec,
    args: ["/d", "/c", executable, ...args],
    shell: false,
  };
}

function start(session: Session, spec: Program, args: string[], commandSignal?: AbortSignal) {
  session.check();
  const detached = process.platform !== "win32";
  const launch = resolveConnectorSpawnSpec(spec.executable, args, spec.env);
  const child = spawn(launch.command, launch.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    detached,
    windowsHide: true,
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // Kill our own isolated group (POSIX) or full process tree (Windows taskkill /T /F).
    if (process.platform === "win32") {
      killProcessTree(child);
    } else if (detached && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    } else if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  };
  const dispose = session.onClose(stop);
  const onCmdAbort = () => stop();
  commandSignal?.addEventListener("abort", onCmdAbort, { once: true });
  child.once("close", () => {
    commandSignal?.removeEventListener("abort", onCmdAbort);
    dispose();
    stop();
  });
  child.stdin.on("error", () => stop());
  return { child, stop };
}

const KEYCHAIN_FAILURE_RE = /keychain|keyring|file-?dek|\bdek\b|decrypt|secret\s*service|钥匙串|解密/i;

function runCliOnce(
  session: Session,
  spec: Program,
  args: string[],
  cmdSignal: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { child, stop } = start(session, spec, args, cmdSignal);
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let count = 0;
    let errCount = 0;
    child.stdin.end();
    child.once("error", () => reject(new ConnectorIssue("无法启动插件")));
    child.stdout.once("error", () => reject(new ConnectorIssue("插件返回中断")));
    child.stderr.once("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        session.take(chunk.length);
        ensure((count += chunk.length) <= limit, "插件单次返回超过限制");
        chunks.push(chunk);
      } catch (error) {
        stop();
        reject(error);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errCount >= 4096) return;
      const room = 4096 - errCount;
      errChunks.push(chunk.length <= room ? chunk : chunk.subarray(0, room));
      errCount += Math.min(chunk.length, room);
    });
    child.once("close", (code) => {
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (code !== 0) {
        const issue = new ConnectorIssue("只读命令未成功完成，请核对插件和账号授权") as ConnectorIssue & {
          stderr?: string;
          hadStdout?: boolean;
        };
        issue.stderr = stderr;
        issue.hadStdout = count > 0;
        reject(issue);
        return;
      }
      try {
        resolve({ stdout: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), stderr });
      } catch {
        reject(new ConnectorIssue("插件未返回完整的 UTF-8 内容"));
      }
    });
  });
}

export function cliOutput(
  session: Session,
  spec: Program,
  args: string[],
  options?: { timeoutMs?: number; isolateTimeout?: boolean; allowKeychainFallback?: boolean }
) {
  return session.call(
    async (cmdSignal) => {
      try {
        return (await runCliOnce(session, spec, args, cmdSignal)).stdout;
      } catch (err) {
        const meta = err as { stderr?: string; hadStdout?: boolean } | null;
        const stderr = meta?.stderr ?? "";
        const fallbackEnv = spec.keychainFallbackEnv;
        const needsFallback = Boolean(
          fallbackEnv && Object.entries(fallbackEnv).some(([k, v]) => spec.env[k] !== v)
        );
        if (
          options?.allowKeychainFallback !== false &&
          needsFallback &&
          !cmdSignal.aborted &&
          !meta?.hadStdout &&
          KEYCHAIN_FAILURE_RE.test(stderr)
        ) {
          const fallbackSpec: Program = { ...spec, env: { ...spec.env, ...fallbackEnv } };
          return (await runCliOnce(session, fallbackSpec, args, cmdSignal)).stdout;
        }
        throw err;
      }
    },
    options?.timeoutMs ?? 60_000,
    options?.isolateTimeout ?? false
  );
}

/** SDK framing with host-owned process lifetime. SDK's default stdio env cannot be narrowed. */
export function stdio(session: Session, spec: Program): Transport {
  let running: ReturnType<typeof start> | undefined;
  const buffer = new ReadBuffer({ maxBufferSize: limit });
  const transport: Transport = {
    async start() {
      const { child, stop } = (running = start(session, spec, spec.args));
      const fail = () => {
        transport.onerror?.(new ConnectorIssue("本地服务返回无效或超出限制"));
        stop();
      };
      child.once("close", () => transport.onclose?.());
      // Keep this independent of the protocol byte budget. Diagnostics may contain credentials.
      // Drain continuously without retaining or forwarding them, even on long-lived subscriptions.
      child.stderr.once("error", fail);
      child.stderr.resume();
      child.stdout.once("error", fail);
      child.stdout.on("data", (chunk: Buffer) => {
        try {
          session.take(chunk.length);
          buffer.append(chunk);
          for (let message = buffer.readMessage(); message; message = buffer.readMessage())
            transport.onmessage?.(message);
        } catch {
          fail();
        }
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", () => {
          fail();
          reject(new ConnectorIssue("无法启动本地服务"));
        });
      });
    },
    async send(message) {
      session.check();
      const input = running?.child.stdin;
      ensure(input && input.writable, "本地服务连接已断开");
      await new Promise<void>((resolve, reject) => {
        input.write(serializeMessage(message), (error) =>
          error ? reject(new ConnectorIssue("插件连接中断")) : resolve()
        );
      });
    },
    async close() {
      running?.stop();
      buffer.clear();
    },
  };
  return transport;
}
