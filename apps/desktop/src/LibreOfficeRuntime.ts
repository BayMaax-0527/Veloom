import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PluginManifest } from "@veloom/shared/Types.js";
import {
  joinUniquePathDirs,
  mergeProcessEnv,
  readEnvPath,
  setSingleEnvPath,
} from "@veloom/shared/WinFsHelpers.js";
import { getDshSearchDirs } from "./ComputerUseRuntime.js";
import {
  findSofficeBinary,
  resetSofficeBinaryCache,
  setCustomSofficeBinaryPath,
  setSofficePluginEnabled,
} from "./OfficePreview.js";
import { isPrivateOrReservedIp, publicWebHostname } from "./PublicWebDns.js";
import { assertSafeArchiveDownloadUrl } from "./SafeArchiveExtract.js";
import {
  type LookupAddressesFn,
  resolveEffectiveProxyActive,
  resolveSafePublicHttpTarget,
} from "./WorkspaceToolsExtra.js";

const execFileAsync = promisify(execFile);

export const LIBREOFFICE_PLUGIN_ID = "veloom.tool.libreoffice";
export const LIBREOFFICE_DOWNLOAD_URL = "https://www.libreoffice.org/download/download-libreoffice/";
export const LIBREOFFICE_MAC_TEAM_ID = "7P5S3ZLCN7";
const LIBREOFFICE_STABLE_INDEX_URL = "https://download.documentfoundation.org/libreoffice/stable/";
const MAX_LIBREOFFICE_REDIRECT_HOPS = 5;
const MAX_LIBREOFFICE_DMG_BYTES = 600 * 1024 * 1024;
const LIBREOFFICE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Enforces strict public HTTPS for LibreOffice download endpoints and MirrorBrain redirects,
 * blocking cleartext HTTP downgrades, embedded credentials, and loopback/private/metadata SSRF.
 */
export function assertSafeLibreOfficeDownloadUrl(rawUrl: string): string {
  const validated = assertSafeArchiveDownloadUrl(rawUrl);
  const parsed = new URL(validated);
  if (parsed.protocol !== "https:") {
    throw new Error(`安全拦截：LibreOffice 安装包地址必须使用 HTTPS（${parsed.protocol}）`);
  }
  const cleanHost = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!cleanHost) {
    throw new Error("安全拦截：无效的 LibreOffice 下载主机");
  }
  if (isIP(cleanHost) !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error(`安全拦截：禁止从内网或保留地址下载 LibreOffice（${cleanHost}）`);
    }
    return validated;
  }
  if (!publicWebHostname(cleanHost)) {
    throw new Error(`安全拦截：禁止从本机或内网域名下载 LibreOffice（${cleanHost}）`);
  }
  return validated;
}

async function verifyLibreOfficePublicDns(
  rawUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  lookupImpl?: LookupAddressesFn
): Promise<void> {
  const isElectronFetch = Boolean(
    (fetchImpl as { __veloomElectronFetch?: boolean } | undefined)?.__veloomElectronFetch
  );
  const isMockFetch = fetchImpl !== globalThis.fetch && !isElectronFetch && !lookupImpl;
  const proxyActive = await resolveEffectiveProxyActive({ targetUrl: rawUrl }).catch(() => false);
  try {
    await resolveSafePublicHttpTarget(rawUrl, lookupImpl, proxyActive, !proxyActive ? signal : undefined);
  } catch (err) {
    if (isMockFetch && err instanceof Error && /^(?:域名解析失败|域名未解析出有效地址)/.test(err.message)) {
      return;
    }
    throw err;
  }
}

export async function fetchLibreOfficeWithSafeRedirects(
  fetchImpl: typeof fetch,
  initialUrl: string,
  timeoutMs: number,
  lookupImpl?: LookupAddressesFn
): Promise<Response> {
  let currentUrl = assertSafeLibreOfficeDownloadUrl(initialUrl);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_LIBREOFFICE_REDIRECT_HOPS; hop += 1) {
    await verifyLibreOfficePublicDns(currentUrl, fetchImpl, signal, lookupImpl);
    const res = await fetchImpl(currentUrl, { redirect: "manual", signal });
    if (LIBREOFFICE_REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`LibreOffice 下载重定向缺少目标地址（HTTP ${res.status}）`);
      }
      if (hop === MAX_LIBREOFFICE_REDIRECT_HOPS) {
        throw new Error("LibreOffice 下载重定向次数过多，已中止安装");
      }
      currentUrl = assertSafeLibreOfficeDownloadUrl(new URL(location, currentUrl).href);
      continue;
    }
    if (res.url) {
      const finalSafe = assertSafeLibreOfficeDownloadUrl(res.url);
      if (finalSafe !== currentUrl) {
        await verifyLibreOfficePublicDns(finalSafe, fetchImpl, signal, lookupImpl);
      }
    }
    return res;
  }
  throw new Error("LibreOffice 下载重定向次数过多，已中止安装");
}

export function parseCodesignTeamIdentifier(codesignOutput: string): string | null {
  const match = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(codesignOutput);
  return match?.[1] ?? null;
}

export type CodesignExecFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number }
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Verifies macOS code signature integrity (`codesign --verify --deep --strict`) and confirms
 * The Document Foundation official Apple Developer Team ID (`7P5S3ZLCN7`) before installation.
 */
export async function verifyLibreOfficeMacBundleSignature(
  appBundlePath: string,
  execImpl: CodesignExecFn = (file, args, options) => execFileAsync(file, [...args], options)
): Promise<void> {
  try {
    await execImpl("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundlePath], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`LibreOffice.app 代码签名完整性校验失败，已中止安装：${msg.slice(0, 160)}`);
  }
  const detail = await execImpl("/usr/bin/codesign", ["-dv", "--verbose=2", appBundlePath], {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const combined = `${detail.stdout ?? ""}\n${detail.stderr ?? ""}`;
  const teamId = parseCodesignTeamIdentifier(combined);
  if (teamId !== LIBREOFFICE_MAC_TEAM_ID) {
    throw new Error(
      `LibreOffice.app 签名开发团队校验不匹配（期望 ${LIBREOFFICE_MAC_TEAM_ID}，实际 ${teamId ?? "未签名"}），已中止安装`
    );
  }
}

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
  if (
    lower === "dsh" ||
    lower.endsWith("/dsh") ||
    lower.endsWith("\\dsh.cmd") ||
    lower.endsWith("\\dsh.exe")
  ) {
    return Array.from(new Set([...baseSearchDirs, ...getDshSearchDirs()]));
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
  return "brew update && brew install --cask libreoffice";
}

export function syncLibreOfficePluginPreference(plugin: PluginManifest | undefined): void {
  setSofficePluginEnabled(plugin ? Boolean(plugin.enabled) : true);
  const custom = plugin?.enabled ? plugin.settings?.cliCommand?.trim() : "";
  setCustomSofficeBinaryPath(custom && custom !== "soffice" ? custom : null);
  resetSofficeBinaryCache();
}

function compareSemverTuple(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number(n));
  const pb = b.split(".").map((n) => Number(n));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function parseLatestLibreOfficeVersion(indexHtml: string): string | null {
  const versions = Array.from(
    new Set(Array.from(indexHtml.matchAll(/(?:href=["'])?(\d+\.\d+\.\d+)\//g), (m) => m[1]!).filter(Boolean))
  );
  if (!versions.length) return null;
  versions.sort(compareSemverTuple);
  return versions[versions.length - 1] ?? null;
}

export function parseLibreOfficeSha256File(shaText: string): string | null {
  const match = /\b([0-9a-f]{64})\b/i.exec(shaText);
  return match ? match[1]!.toLowerCase() : null;
}

export async function resolveLatestLibreOfficeMacRelease(
  fetchImpl: typeof fetch = fetch,
  arch: NodeJS.Architecture = process.arch
): Promise<{ version: string; dmgUrl: string; sha256Url: string; fileName: string }> {
  const indexRes = await fetchLibreOfficeWithSafeRedirects(fetchImpl, LIBREOFFICE_STABLE_INDEX_URL, 20_000);
  if (!indexRes.ok) {
    throw new Error(`无法获取 LibreOffice 官方版本列表（HTTP ${indexRes.status}）`);
  }
  const version = parseLatestLibreOfficeVersion(await indexRes.text());
  if (!version) {
    throw new Error("未能从官方目录解析 LibreOffice 最新稳定版本号");
  }
  const macArch = arch === "arm64" ? "aarch64" : "x86_64";
  const fileName = `LibreOffice_${version}_MacOS_${macArch}.dmg`;
  const baseUrl = `${LIBREOFFICE_STABLE_INDEX_URL}${version}/mac/${macArch}/${fileName}`;
  return { version, dmgUrl: baseUrl, sha256Url: `${baseUrl}.sha256`, fileName };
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

async function installOfficialMacDmg(fetchImpl: typeof fetch): Promise<string> {
  const release = await resolveLatestLibreOfficeMacRelease(fetchImpl);
  const shaRes = await fetchLibreOfficeWithSafeRedirects(fetchImpl, release.sha256Url, 20_000);
  if (!shaRes.ok) {
    throw new Error(`无法获取官方校验文件（HTTP ${shaRes.status}）`);
  }
  const expectedSha = parseLibreOfficeSha256File(await shaRes.text());
  if (!expectedSha) {
    throw new Error("官方 SHA-256 校验文件格式无效");
  }

  const workDir = await mkdtemp(join(tmpdir(), "veloom-lo-install-"));
  const dmgPath = join(workDir, release.fileName);
  const mountDir = join(workDir, "mnt");
  let mounted = false;
  let stageAppToCleanup: string | null = null;

  try {
    const dmgRes = await fetchLibreOfficeWithSafeRedirects(fetchImpl, release.dmgUrl, 480_000);
    if (!dmgRes.ok || !dmgRes.body) {
      throw new Error(`官方安装包下载失败（HTTP ${dmgRes.status}）`);
    }
    const declaredLen = Number(dmgRes.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > MAX_LIBREOFFICE_DMG_BYTES) {
      await dmgRes.body.cancel().catch(() => {});
      throw new Error("官方安装包体积超过 600 MB 安全上限，已中止安装");
    }

    let downloadedBytes = 0;
    const hash = createHash("sha256");
    const reader = Readable.fromWeb(dmgRes.body as unknown as WebReadableStream<Uint8Array>);
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        downloadedBytes += chunk.byteLength;
        if (downloadedBytes > MAX_LIBREOFFICE_DMG_BYTES) {
          callback(new Error("官方安装包下载体积超过 600 MB 安全上限，已中止安装"));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(reader, hasher, createWriteStream(dmgPath));

    const actualSha = hash.digest("hex").toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error("官方安装包 SHA-256 校验不匹配，已中止安装");
    }

    await mkdir(mountDir, { recursive: true });
    await execFileAsync(
      "/usr/bin/hdiutil",
      ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath],
      { timeout: 60_000 }
    );
    mounted = true;

    const sourceApp = join(mountDir, "LibreOffice.app");
    await access(join(sourceApp, "Contents", "MacOS", "soffice"));
    await verifyLibreOfficeMacBundleSignature(sourceApp);

    const userAppsDir = join(homedir(), "Applications");
    await mkdir(userAppsDir, { recursive: true });
    const stageApp = join(userAppsDir, `.LibreOffice-${Date.now()}.app`);
    stageAppToCleanup = stageApp;
    const targetApp = join(userAppsDir, "LibreOffice.app");

    await execFileAsync("/usr/bin/ditto", [sourceApp, stageApp], { timeout: 180_000 });
    await moveToSystemTrash(targetApp).catch(() => {});
    await rename(stageApp, targetApp);
    stageAppToCleanup = null;

    const installedSoffice = join(targetApp, "Contents", "MacOS", "soffice");
    await access(installedSoffice);
    resetSofficeBinaryCache();
    return installedSoffice;
  } finally {
    if (mounted) {
      await execFileAsync("/usr/bin/hdiutil", ["detach", mountDir, "-force"], { timeout: 30_000 }).catch(
        () => {}
      );
    }
    if (stageAppToCleanup) {
      await moveToSystemTrash(stageAppToCleanup).catch(() => {});
    }
    await moveToSystemTrash(workDir).catch(() => {});
  }
}

export interface LibreOfficeInstallResult {
  ok: boolean;
  alreadyInstalled?: boolean;
  cliPath?: string;
  fallbackUrl?: string;
  error?: string;
}

/**
 * Installs unmodified official LibreOffice (MPL-2.0, The Document Foundation)
 * without redistributing any binaries:
 * - macOS: downloads latest official DMG + verifies official SHA-256 into ~/Applications/LibreOffice.app
 *   (zero Homebrew/sudo dependency, immune to stale Homebrew cask cache), falling back to fresh `brew update && brew install --cask libreoffice`.
 * - Windows: invokes official `winget install --id TheDocumentFoundation.LibreOffice --exact`.
 */
export async function installOfficialLibreOfficeCli(
  extraSearchDirs: string[] = [],
  fetchImpl: typeof fetch = fetch
): Promise<LibreOfficeInstallResult> {
  const existing = await findSofficeBinary(true);
  if (existing) {
    return { ok: true, alreadyInstalled: true, cliPath: existing };
  }

  const env: NodeJS.ProcessEnv = mergeProcessEnv(process.env, {});
  const pathEnv = joinUniquePathDirs([...extraSearchDirs, ...getLibreOfficeSearchDirs(), readEnvPath(env)]);
  setSingleEnvPath(env, pathEnv);

  if (process.platform === "darwin") {
    let dmgError = "";
    try {
      const cliPath = await installOfficialMacDmg(fetchImpl);
      return { ok: true, cliPath };
    } catch (err) {
      dmgError = err instanceof Error ? err.message : String(err);
    }

    // Secondary fallback via Homebrew with stale auto-update lock cleared
    const brew = await resolveExecutable(["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
    if (brew) {
      const brewEnv: NodeJS.ProcessEnv = { ...env };
      delete brewEnv.HOMEBREW_NO_AUTO_UPDATE;
      try {
        await execFileAsync(brew, ["update", "--quiet"], {
          env: brewEnv,
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
        }).catch(() => {});
        await execFileAsync(brew, ["install", "--cask", "libreoffice"], {
          env: brewEnv,
          timeout: 600_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        const installedPath = await findSofficeBinary(true);
        if (installedPath) return { ok: true, cliPath: installedPath };
      } catch {
        // report primary error with official download fallback
      }
    }

    return {
      ok: false,
      fallbackUrl: LIBREOFFICE_DOWNLOAD_URL,
      error: `官方安装包自动安装未完成（${dmgError.slice(0, 140)}），请前往官网下载安装（${LIBREOFFICE_DOWNLOAD_URL}）或执行 brew update && brew install --cask libreoffice`,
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
        { env, timeout: 600_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }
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
