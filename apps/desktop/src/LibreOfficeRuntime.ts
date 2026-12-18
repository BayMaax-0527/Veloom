import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { PluginManifest } from "../../../packages/shared/src/Types.js";
import { findSofficeBinary, resetSofficeBinaryCache, setCustomSofficeBinaryPath } from "./OfficePreview.js";

const execFileAsync = promisify(execFile);

export const LIBREOFFICE_PLUGIN_ID = "veloom.tool.libreoffice";
export const LIBREOFFICE_DOWNLOAD_URL = "https://www.libreoffice.org/download/download-libreoffice/";

export function getLibreOfficeSearchDirs(): string[] {
  if (process.platform === "win32") {
    return ["C:\\Program Files\\LibreOffice\\program", "C:\\Program Files (x86)\\LibreOffice\\program"];
  }
  if (process.platform === "darwin") {
    return [
      "/Applications/LibreOffice.app/Contents/MacOS",
      join(homedir(), "Applications/LibreOffice.app/Contents/MacOS"),
      "/Applications/LibreOfficeDev.app/Contents/MacOS",
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];
  }
  return ["/usr/bin", "/usr/local/bin", "/snap/bin"];
}

export function getCliPluginSearchDirs(command: string, baseSearchDirs: string[]): string[] {
  const lower = command.trim().toLowerCase();
  if (lower === "soffice" || lower.endsWith("/soffice") || lower.endsWith("\\soffice.exe")) {
    return Array.from(new Set([...baseSearchDirs, ...getLibreOfficeSearchDirs()]));
  }
  return baseSearchDirs;
}

export function getLibreOfficeInstallPreview(): string {
  if (process.platform === "win32") {
    return "winget install --id TheDocumentFoundation.LibreOffice --exact";
  }
  if (process.platform === "linux") {
    return "sudo apt install libreoffice";
  }
  return "brew install --cask libreoffice";
}

export function syncLibreOfficePluginPreference(plugin: PluginManifest | undefined): void {
  const custom = plugin?.enabled ? plugin.settings?.cliCommand?.trim() : "";
  setCustomSofficeBinaryPath(custom && custom !== "soffice" ? custom : null);
  resetSofficeBinaryCache();
}

async function resolveExecutable(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export interface LibreOfficeInstallResult {
  ok: boolean;
  alreadyInstalled?: boolean;
  cliPath?: string;
  fallbackUrl?: string;
  error?: string;
}

/**
 * Installs unmodified official LibreOffice through the host OS package manager
 * (Homebrew Cask on macOS, winget on Windows) without redistributing any binaries.
 */
export async function installOfficialLibreOfficeCli(
  extraSearchDirs: string[] = []
): Promise<LibreOfficeInstallResult> {
  const existing = await findSofficeBinary(true);
  if (existing) {
    return { ok: true, alreadyInstalled: true, cliPath: existing };
  }

  const pathEnv = Array.from(
    new Set([
      ...extraSearchDirs,
      ...getLibreOfficeSearchDirs(),
      ...(process.env.PATH ? process.env.PATH.split(delimiter) : []),
    ])
  )
    .filter(Boolean)
    .join(delimiter);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: pathEnv };

  if (process.platform === "darwin") {
    const brew = await resolveExecutable(["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
    if (!brew) {
      return {
        ok: false,
        fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
        error: `未检测到 Homebrew，请从官方页面下载安装（${LIBREOFFICE_DOWNLOAD_URL}），或先安装 Homebrew 后执行 brew install --cask libreoffice`,
      };
    }
    try {
      await execFileAsync(brew, ["install", "--cask", "libreoffice"], {
        env,
        timeout: 600_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
        error: `Homebrew 安装未完成（${msg.slice(0, 180)}），也可从官网直接下载安装包：${LIBREOFFICE_DOWNLOAD_URL}`,
      };
    }
    const installedPath = await findSofficeBinary(true);
    if (installedPath) return { ok: true, cliPath: installedPath };
    return {
      ok: false,
      fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
      error: "已完成包管理器执行但未探测到 soffice，请检查 /Applications/LibreOffice.app 并点击重新检测",
    };
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync(
        "winget",
        [
          "install",
          "--id",
          "TheDocumentFoundation.LibreOffice",
          "--exact",
          "--accept-source-agreements",
          "--accept-package-agreements",
        ],
        { env, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
        error: `winget 安装未完成（${msg.slice(0, 180)}），请从官网下载安装：${LIBREOFFICE_DOWNLOAD_URL}`,
      };
    }
    const installedPath = await findSofficeBinary(true);
    if (installedPath) return { ok: true, cliPath: installedPath };
    return {
      ok: false,
      fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
      error: "已完成安装但未探测到 soffice.exe，请在配置中指定路径或点击重新检测",
    };
  }

  return {
    ok: false,
    fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
    error: `请在终端通过系统包管理器安装（如 sudo apt install libreoffice）或访问 ${LIBREOFFICE_DOWNLOAD_URL}`,
  };
}
