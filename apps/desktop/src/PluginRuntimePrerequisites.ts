import { basename } from "node:path";
import type { ApiProviderProfile } from "@veloom/shared";
import { installManagedConnectorCli } from "./ManagedConnectorCli.js";
import type { MainRuntime } from "./MainRuntime.js";

const VALID_NPM_PACKAGE_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-z0-9._-]+)?$/i;

export function assertApiProfileCredentialsAvailable(
  profile: Pick<ApiProviderProfile, "name" | "credentialsUnavailable">,
  scene: "schedule" | "chat" = "schedule"
): void {
  if (profile.credentialsUnavailable) {
    const suffix = scene === "chat" ? "补齐后再发送。" : "补齐后再运行";
    throw new Error(
      `模型服务「${profile.name}」凭据不可用，请到「设置 → 模型与用量 → 直连 API」检查密钥和请求头，${suffix}`
    );
  }
}

export function formatRuntimePrerequisiteGuidance(
  command: string | undefined,
  rawDetail?: string
): string | null {
  const cmdName = basename((command ?? "").trim()).toLowerCase();
  if (!cmdName) return null;
  const detail = (rawDetail ?? "").trim();
  const detailLower = detail.toLowerCase();
  const isFileReadEnoent =
    detailLower.includes("enoent") &&
    !detailLower.includes("spawn") &&
    (detailLower.includes(", open ") ||
      detailLower.includes(", stat ") ||
      detailLower.includes(", lstat ") ||
      detailLower.includes(", scandir ") ||
      detailLower.includes(", access "));
  const isMissingBinary =
    !detail ||
    (!isFileReadEnoent &&
      ((detailLower.includes("spawn") && detailLower.includes("enoent")) ||
        detailLower === "enoent" ||
        detailLower.includes("command not found") ||
        detailLower.includes("not recognized as an internal or external command") ||
        detailLower.includes(`${cmdName}: not found`) ||
        detailLower.includes(`'${cmdName}' is not recognized`) ||
        detail.includes(`未找到 ${cmdName}`) ||
        detail.includes("找不到启动命令") ||
        detail.includes("未找到可执行文件")));
  if (!isMissingBinary) return null;

  if (cmdName === "node" || cmdName === "npm" || cmdName === "npx") {
    return "本机尚未安装 Node.js / npm 运行环境（无法启动 npx 或 npm 插件），请先前往 nodejs.org 下载安装 LTS 版本或通过 Homebrew 执行 brew install node 后重试";
  }
  if (cmdName === "uv" || cmdName === "uvx") {
    return "本机尚未安装 uv（Python 工具运行器，无法启动 uvx 插件），请先通过 Homebrew 执行 brew install uv 或前往 docs.astral.sh/uv 安装后重试";
  }
  if (
    cmdName === "python" ||
    cmdName === "python3" ||
    cmdName === "pip" ||
    cmdName === "pip3" ||
    cmdName === "pipx"
  ) {
    return "本机尚未安装 Python 3 运行环境，请先前往 python.org 或通过 Homebrew 执行 brew install python 安装后重试";
  }
  return null;
}

export async function installManagedNpmCliPackageForRuntime(
  rt: MainRuntime,
  npmPackage: string
): Promise<{ ok: boolean; error?: string }> {
  const cleanPkg = npmPackage.trim();
  if (!VALID_NPM_PACKAGE_RE.test(cleanPkg)) {
    return { ok: false, error: "无效的 npm CLI 包名" };
  }
  const { buildCliSpawnEnv, probeLocalCliCommand } = await import("./MainRuntime.js");
  const searchDirs = rt.cliAgentInstaller.getSearchDirs();
  const spawnEnv = { ...process.env, ...buildCliSpawnEnv(null, searchDirs) };
  const npmProbe = await probeLocalCliCommand("npm", ["--version"], searchDirs);
  if (!npmProbe.installed || !npmProbe.cliPath) {
    return {
      ok: false,
      error:
        formatRuntimePrerequisiteGuidance("npm", npmProbe.error) ??
        "本机未找到 npm，请先安装 Node.js LTS 后再安装官方 CLI",
    };
  }
  try {
    await installManagedConnectorCli(cleanPkg, rt.dataDir, npmProbe.cliPath, spawnEnv);
    return { ok: true };
  } catch (err) {
    const detail =
      err &&
      typeof err === "object" &&
      "stderr" in err &&
      typeof (err as { stderr?: unknown }).stderr === "string"
        ? (err as { stderr: string }).stderr.trim()
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, error: detail.slice(0, 220) || "自动安装官方 CLI 失败" };
  }
}
