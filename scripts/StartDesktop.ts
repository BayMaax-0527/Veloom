import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix as posixPath, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ElectronBinaryStatus =
  | {
      status: "ready";
      binaryPath: string;
      electronDir: string;
      installScriptPath: string;
    }
  | {
      status: "missing-package";
      electronDir: string;
      installScriptPath: string;
    }
  | {
      status: "missing-binary";
      expectedBinaryPath: string | null;
      electronDir: string;
      installScriptPath: string;
    };

export interface EnsureElectronBinaryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  autoInstall?: boolean;
  execInstallScript?: (installScriptPath: string) => { ok: boolean; status: number | null; error?: string };
  log?: (line: string) => void;
}

export type EnsureElectronBinaryResult =
  | {
      ok: true;
      binaryPath: string;
      autoInstalled: boolean;
    }
  | {
      ok: false;
      reason: "missing-package" | "missing-binary" | "install-failed";
      message: string;
    };

export interface SandboxStat {
  uid: number;
  gid: number;
  mode: number;
}

export type UsernsProbeResult = "available" | "blocked" | "unknown";

export interface LinuxSandboxCheckDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  statSandbox?: (sandboxPath: string) => SandboxStat | null;
  readSysctl?: (sysctlPath: string) => string | null;
  probeUserns?: () => UsernsProbeResult;
}

export type LinuxSandboxBlockReason =
  | "apparmor-restrict-userns"
  | "unprivileged-userns-disabled"
  | "max-user-namespaces-zero"
  | "userns-probe-blocked";

export type LinuxSandboxReadiness =
  | {
      status: "ready";
      reason:
        | "non-linux"
        | "sandbox-disabled-by-user"
        | "sandbox-preflight-skipped"
        | "no-suid-helper"
        | "suid-configured"
        | "userns-available"
        | "userns-unverified";
      sandboxPath?: string;
      suidConfigured?: boolean;
    }
  | {
      status: "blocked";
      reason: LinuxSandboxBlockReason;
      sandboxPath: string;
      actualUid: number;
      actualGid: number;
      actualModeOctal: string;
      message: string;
    };

const ZERO_ARG_HOIST_FLAGS = new Set([
  "--no-sandbox",
  "--disable-gpu",
  "--disable-gpu-sandbox",
  "--in-process-gpu",
  "--enable-logging",
  "--inspect",
  "--inspect-brk",
]);

export function defaultElectronBinaryRelativePath(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "win32":
      return "electron.exe";
    default:
      return "electron";
  }
}

export function resolveElectronBinaryStatus(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): ElectronBinaryStatus {
  const electronDir = join(repoRoot, "node_modules", "electron");
  const installScriptPath = join(electronDir, "install.js");
  const pathFile = join(electronDir, "path.txt");

  let pathTxt: string | null = null;
  if (existsSync(pathFile)) {
    const raw = readFileSync(pathFile, "utf8").trim();
    if (raw.length > 0) {
      pathTxt = raw;
    }
  }

  const overrideDist = env.ELECTRON_OVERRIDE_DIST_PATH?.trim();
  if (overrideDist) {
    const candidate = join(overrideDist, pathTxt || defaultElectronBinaryRelativePath(platform));
    if (existsSync(candidate)) {
      return { status: "ready", binaryPath: candidate, electronDir, installScriptPath };
    }
    return { status: "missing-binary", expectedBinaryPath: candidate, electronDir, installScriptPath };
  }

  if (!existsSync(join(electronDir, "package.json"))) {
    return { status: "missing-package", electronDir, installScriptPath };
  }

  const distDir = join(electronDir, "dist");
  if (pathTxt) {
    const candidate = resolve(distDir, pathTxt);
    const rel = relative(distDir, candidate);
    const staysInsideDist =
      rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\");
    if (staysInsideDist && existsSync(candidate)) {
      return { status: "ready", binaryPath: candidate, electronDir, installScriptPath };
    }
    return { status: "missing-binary", expectedBinaryPath: candidate, electronDir, installScriptPath };
  }

  const fallbackExpected = join(distDir, defaultElectronBinaryRelativePath(platform));
  return { status: "missing-binary", expectedBinaryPath: fallbackExpected, electronDir, installScriptPath };
}

export function formatMissingElectronPackageMessage(): string {
  return [
    "[Veloom] 未找到 node_modules/electron 依赖包。",
    "请先在项目根目录安装依赖，再重新启动：",
    "  npm install",
    "  node node_modules/electron/install.js",
    "  npm start",
  ].join("\n");
}

export function formatMissingElectronBinaryMessage(installScriptPath: string): string {
  return [
    "[Veloom] 未检测到 Electron 运行时二进制文件。",
    "这在 npm 11 默认跳过安装脚本（ignore-scripts / allow-scripts 策略）时很常见。",
    "",
    "请任选以下方式补齐 Electron 二进制后重新运行 npm start：",
    "  1) 手动执行 Electron 安装脚本（推荐）：",
    "     node node_modules/electron/install.js",
    "     # 或运行: npm run electron:install",
    "  2) 允许依赖安装脚本并重装：",
    "     npm install --foreground-scripts",
    "     # 如使用了禁用脚本策略，请为 electron 开启 allow-scripts 或检查 npm config get ignore-scripts",
    "  3) 若直连 GitHub 下载缓慢或超时，可配置镜像后再执行安装脚本：",
    "     ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js",
    `     (安装脚本路径: ${installScriptPath})`,
  ].join("\n");
}

export function ensureElectronBinary(
  repoRoot: string,
  options: EnsureElectronBinaryOptions = {}
): EnsureElectronBinaryResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const log = options.log ?? ((line: string) => console.log(line));
  const initial = resolveElectronBinaryStatus(repoRoot, env, platform);

  if (initial.status === "ready") {
    return { ok: true, binaryPath: initial.binaryPath, autoInstalled: false };
  }
  if (initial.status === "missing-package") {
    return {
      ok: false,
      reason: "missing-package",
      message: formatMissingElectronPackageMessage(),
    };
  }

  const shouldAutoInstall =
    options.autoInstall !== false &&
    env.VELOOM_NO_AUTO_INSTALL_ELECTRON !== "1" &&
    !env.ELECTRON_OVERRIDE_DIST_PATH?.trim() &&
    existsSync(initial.installScriptPath);

  if (!shouldAutoInstall) {
    return {
      ok: false,
      reason: "missing-binary",
      message: formatMissingElectronBinaryMessage(initial.installScriptPath),
    };
  }

  log(
    "[Veloom] 未检测到 Electron 运行时二进制（常见于 npm 11 默认跳过安装脚本），正在自动执行 node node_modules/electron/install.js ..."
  );

  const runInstall =
    options.execInstallScript ??
    ((scriptPath: string) => {
      const res = spawnSync(process.execPath, [scriptPath], {
        cwd: repoRoot,
        stdio: "inherit",
        env,
      });
      return {
        ok: res.status === 0 && !res.error,
        status: res.status,
        error: res.error?.message,
      };
    });

  const installOutcome = runInstall(initial.installScriptPath);
  if (!installOutcome.ok) {
    return {
      ok: false,
      reason: "install-failed",
      message: formatMissingElectronBinaryMessage(initial.installScriptPath),
    };
  }

  const after = resolveElectronBinaryStatus(repoRoot, env, platform);
  if (after.status === "ready") {
    return { ok: true, binaryPath: after.binaryPath, autoInstalled: true };
  }

  return {
    ok: false,
    reason: "install-failed",
    message: formatMissingElectronBinaryMessage(initial.installScriptPath),
  };
}

function defaultStatSandbox(sandboxPath: string): SandboxStat | null {
  try {
    const st = statSync(sandboxPath);
    return { uid: st.uid, gid: st.gid, mode: st.mode };
  } catch {
    return null;
  }
}

function defaultReadSysctl(sysctlPath: string): string | null {
  try {
    return readFileSync(sysctlPath, "utf8").trim();
  } catch {
    return null;
  }
}

function defaultProbeUserns(): UsernsProbeResult {
  const res = spawnSync("unshare", ["-Ur", "true"], {
    stdio: "ignore",
    timeout: 2_000,
  });
  if (res.status === 0 && !res.error) {
    return "available";
  }
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === "ENOENT") {
    return "unknown";
  }
  return "blocked";
}

function describeLinuxSandboxReason(reason: LinuxSandboxBlockReason): string {
  switch (reason) {
    case "apparmor-restrict-userns":
      return "Ubuntu/AppArmor 启用了 kernel.apparmor_restrict_unprivileged_userns=1";
    case "unprivileged-userns-disabled":
      return "内核禁用了非特权 user namespace（kernel.unprivileged_userns_clone=0）";
    case "max-user-namespaces-zero":
      return "内核 user namespace 配额为 0（user.max_user_namespaces=0）";
    case "userns-probe-blocked":
      return "当前 Linux 环境限制了非特权 user namespace 创建";
  }
}

export function formatLinuxSandboxMessage(
  sandboxPath: string,
  reason: LinuxSandboxBlockReason | "runtime-exit",
  actualModeOctal?: string
): string {
  const causeLine =
    reason === "runtime-exit"
      ? "Electron 在 Linux 启动阶段异常退出，且 chrome-sandbox 尚未配置 root:root + 4755 setuid 权限。"
      : `${describeLinuxSandboxReason(reason)}，且 chrome-sandbox 缺少 root:root + 4755 setuid 权限${actualModeOctal ? `（当前权限: ${actualModeOctal}）` : ""}。`;

  return [
    "[Veloom] Linux Electron 沙箱权限检查未通过：",
    `  原因: ${causeLine}`,
    "",
    "请任选以下方式解决（Veloom 不会静默关闭 Chromium 沙箱）：",
    "  1) 推荐：为源码目录中的 chrome-sandbox 设置 setuid 权限（保持完整 OS 沙箱）",
    `     sudo chown root:root "${sandboxPath}"`,
    `     sudo chmod 4755 "${sandboxPath}"`,
    "     npm start",
    "  2) 仅限本地开发调试：显式传入 --no-sandbox 启动（会关闭 Chromium OS 沙箱，请勿用于不可信内容）",
    "     npm start -- --no-sandbox",
  ].join("\n");
}

export function inspectLinuxSandboxReadiness(
  electronBinaryPath: string,
  electronArgs: readonly string[],
  deps: LinuxSandboxCheckDeps = {}
): LinuxSandboxReadiness {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;

  if (platform !== "linux") {
    return { status: "ready", reason: "non-linux" };
  }

  if (electronArgs.includes("--no-sandbox") || env.ELECTRON_DISABLE_SANDBOX === "1") {
    return { status: "ready", reason: "sandbox-disabled-by-user" };
  }

  if (env.VELOOM_SKIP_SANDBOX_PREFLIGHT === "1") {
    return { status: "ready", reason: "sandbox-preflight-skipped" };
  }

  const sandboxPath = posixPath.join(
    posixPath.dirname(electronBinaryPath.replaceAll("\\", "/")),
    "chrome-sandbox"
  );
  const statSandbox = deps.statSandbox ?? defaultStatSandbox;
  const st = statSandbox(sandboxPath);
  if (!st) {
    return { status: "ready", reason: "no-suid-helper", sandboxPath };
  }

  const modeBits = st.mode & 0o7777;
  const suidConfigured = st.uid === 0 && modeBits === 0o4755;
  if (suidConfigured) {
    return { status: "ready", reason: "suid-configured", sandboxPath, suidConfigured: true };
  }

  const actualModeOctal = modeBits.toString(8).padStart(4, "0");
  const readSysctl = deps.readSysctl ?? defaultReadSysctl;

  const apparmorRestrict = readSysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns");
  if (apparmorRestrict === "1") {
    return {
      status: "blocked",
      reason: "apparmor-restrict-userns",
      sandboxPath,
      actualUid: st.uid,
      actualGid: st.gid,
      actualModeOctal,
      message: formatLinuxSandboxMessage(sandboxPath, "apparmor-restrict-userns", actualModeOctal),
    };
  }

  const usernsClone = readSysctl("/proc/sys/kernel/unprivileged_userns_clone");
  if (usernsClone === "0") {
    return {
      status: "blocked",
      reason: "unprivileged-userns-disabled",
      sandboxPath,
      actualUid: st.uid,
      actualGid: st.gid,
      actualModeOctal,
      message: formatLinuxSandboxMessage(sandboxPath, "unprivileged-userns-disabled", actualModeOctal),
    };
  }

  const maxUserns = readSysctl("/proc/sys/user/max_user_namespaces");
  if (maxUserns === "0") {
    return {
      status: "blocked",
      reason: "max-user-namespaces-zero",
      sandboxPath,
      actualUid: st.uid,
      actualGid: st.gid,
      actualModeOctal,
      message: formatLinuxSandboxMessage(sandboxPath, "max-user-namespaces-zero", actualModeOctal),
    };
  }

  const probeUserns = deps.probeUserns ?? defaultProbeUserns;
  const probe = probeUserns();
  if (probe === "blocked") {
    return {
      status: "blocked",
      reason: "userns-probe-blocked",
      sandboxPath,
      actualUid: st.uid,
      actualGid: st.gid,
      actualModeOctal,
      message: formatLinuxSandboxMessage(sandboxPath, "userns-probe-blocked", actualModeOctal),
    };
  }

  return {
    status: "ready",
    reason: probe === "available" ? "userns-available" : "userns-unverified",
    sandboxPath,
    suidConfigured: false,
  };
}

export function buildElectronLaunchArgs(repoRoot: string, userArgs: readonly string[]): string[] {
  const hoisted: string[] = [];
  const trailing: string[] = [];
  const seenHoisted = new Set<string>();

  for (const arg of userArgs) {
    const isHoistableFlag =
      ZERO_ARG_HOIST_FLAGS.has(arg) || (arg.startsWith("--") && arg.includes("=") && !arg.startsWith("--="));
    if (isHoistableFlag) {
      if (!ZERO_ARG_HOIST_FLAGS.has(arg) || !seenHoisted.has(arg)) {
        seenHoisted.add(arg);
        hoisted.push(arg);
      }
    } else {
      trailing.push(arg);
    }
  }

  return [...hoisted, repoRoot, ...trailing];
}

export function shouldSuggestLinuxSandboxFix(params: {
  platform: NodeJS.Platform;
  sandboxReadiness: LinuxSandboxReadiness;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  elapsedMs: number;
}): boolean {
  if (params.platform !== "linux") return false;
  if (params.sandboxReadiness.status !== "ready") return false;
  if (params.sandboxReadiness.suidConfigured !== false || !params.sandboxReadiness.sandboxPath) return false;
  if (params.elapsedMs > 15_000) return false;
  return params.signal === "SIGTRAP" || params.exitCode === 133 || params.exitCode === 1;
}

function runDesktopCli(): void {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const userArgs = process.argv.slice(2);

  const electronCheck = ensureElectronBinary(repoRoot);
  if (!electronCheck.ok) {
    console.error(electronCheck.message);
    process.exit(1);
  }

  const launchArgs = buildElectronLaunchArgs(repoRoot, userArgs);
  const sandboxCheck = inspectLinuxSandboxReadiness(electronCheck.binaryPath, launchArgs);
  if (sandboxCheck.status === "blocked") {
    console.error(sandboxCheck.message);
    process.exit(1);
  }

  const startedAt = Date.now();
  const child = spawn(electronCheck.binaryPath, launchArgs, {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: false,
  });

  let childClosed = false;
  child.on("error", (err) => {
    childClosed = true;
    console.error(`[Veloom] 启动 Electron 失败: ${err.message}`);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    childClosed = true;
    const elapsedMs = Date.now() - startedAt;
    if (
      shouldSuggestLinuxSandboxFix({
        platform: process.platform,
        sandboxReadiness: sandboxCheck,
        exitCode: code,
        signal,
        elapsedMs,
      }) &&
      sandboxCheck.status === "ready" &&
      sandboxCheck.sandboxPath
    ) {
      console.error(`\n${formatLinuxSandboxMessage(sandboxCheck.sandboxPath, "runtime-exit")}`);
    }
    if (code === null) {
      console.error(`${electronCheck.binaryPath} exited with signal ${signal}`);
      process.exit(1);
    }
    process.exit(code);
  });

  for (const sig of ["SIGINT", "SIGTERM", "SIGUSR2"] as const) {
    process.on(sig, () => {
      if (!childClosed) {
        child.kill(sig);
      }
    });
  }
}

const isMainEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  runDesktopCli();
}
