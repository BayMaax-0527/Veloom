import { type ChildProcess, execFile, spawn } from "node:child_process";
import { access, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { platformAdapter } from "@veloom/shared/PlatformAdapter.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";

const execFileAsync = promisify(execFile);

export const SOFFICE_HEADLESS_FLAGS = [
  "--headless",
  "--nologo",
  "--nodefault",
  "--nolockcheck",
  "--norestore",
] as const;
export const MAX_PDF_BYTES = 40 * 1024 * 1024;
const MAX_PREVIEW_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_PREVIEW_CACHE_FILES = 60;
const SOFFICE_KILL_GRACE_MS = 1500;

const activePreviewCacheKeyCounts = new Map<string, number>();
const activePruneByDir = new Map<string, Promise<void>>();

export function retainPreviewCacheKey(cacheFileName: string): () => void {
  activePreviewCacheKeyCounts.set(cacheFileName, (activePreviewCacheKeyCounts.get(cacheFileName) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activePreviewCacheKeyCounts.get(cacheFileName) ?? 1) - 1;
    if (next <= 0) activePreviewCacheKeyCounts.delete(cacheFileName);
    else activePreviewCacheKeyCounts.set(cacheFileName, next);
  };
}

function killPreviewProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* exited */
      }
    }
    return;
  }
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* exited */
      }
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) signalGroup("SIGKILL");
  }, SOFFICE_KILL_GRACE_MS);
  timer.unref?.();
}

export async function runSofficeIsolatedProcess(
  soffice: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv }
): Promise<void> {
  const launch = resolveSafeSpawnCommand(soffice, args, options.env ?? process.env);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let timedOut = false;
    let settled = false;
    let stderrText = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrText.length < 1024) stderrText += chunk.toString("utf8").slice(0, 1024 - stderrText.length);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killPreviewProcessTree(child);
    }, options.timeoutMs);
    timer.unref?.();
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    child.once("error", finish);
    child.once("close", (code) => {
      if (timedOut) finish(new Error(`LibreOffice preview timed out after ${options.timeoutMs}ms`));
      else if (code !== 0) finish(new Error(`LibreOffice exit ${code}: ${stderrText.trim()}`));
      else finish();
    });
  });
}

export async function prunePreviewCache(
  cacheDir: string,
  protectedFileNames?: ReadonlySet<string>
): Promise<void> {
  const prev = activePruneByDir.get(cacheDir) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      try {
        const names = await readdir(cacheDir);
        const pdfs: Array<{ name: string; path: string; mtimeMs: number; size: number }> = [];
        let total = 0;
        for (const name of names) {
          if (!name.endsWith(".pdf")) continue;
          const p = join(cacheDir, name);
          const info = await stat(p).catch(() => null);
          if (!info || !info.isFile()) continue;
          total += info.size;
          pdfs.push({ name, path: p, mtimeMs: info.mtimeMs, size: info.size });
        }
        if (total <= MAX_PREVIEW_CACHE_BYTES && pdfs.length <= MAX_PREVIEW_CACHE_FILES) return;
        pdfs.sort((a, b) => a.mtimeMs - b.mtimeMs);
        let remainingCount = pdfs.length;
        for (const item of pdfs) {
          if (total <= MAX_PREVIEW_CACHE_BYTES * 0.8 && remainingCount <= MAX_PREVIEW_CACHE_FILES) break;
          if (activePreviewCacheKeyCounts.has(item.name) || protectedFileNames?.has(item.name)) continue;
          await moveToSystemTrash(item.path).catch(() => {});
          total -= item.size;
          remainingCount -= 1;
        }
      } catch {
        // best-effort cache hygiene
      }
    });
  activePruneByDir.set(cacheDir, run);
  try {
    await run;
  } finally {
    if (activePruneByDir.get(cacheDir) === run) activePruneByDir.delete(cacheDir);
  }
}

let cachedSofficePath: string | null | undefined;
let customSofficePath: string | null = null;
let sofficePluginEnabled = true;

export function setSofficePluginEnabled(enabled: boolean): void {
  if (sofficePluginEnabled !== enabled) {
    sofficePluginEnabled = enabled;
    cachedSofficePath = undefined;
  }
}

export function setCustomSofficeBinaryPath(binaryPath: string | null): void {
  const cleaned = binaryPath?.trim() || null;
  if (cleaned !== customSofficePath) {
    customSofficePath = cleaned;
    cachedSofficePath = undefined;
  }
}

export function resetSofficeBinaryCache(): void {
  cachedSofficePath = undefined;
}

export async function findSofficeBinary(forceRefresh = false): Promise<string | null> {
  if (!sofficePluginEnabled) return null;
  if (forceRefresh) cachedSofficePath = undefined;
  if (cachedSofficePath !== undefined) return cachedSofficePath;
  if (customSofficePath) {
    try {
      await access(customSofficePath);
      cachedSofficePath = customSofficePath;
      return customSofficePath;
    } catch {
      // fall through to standard detection
    }
  }
  const stableCandidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : [
          "/Applications/LibreOffice.app/Contents/MacOS/soffice",
          join(homedir(), "Applications/LibreOffice.app/Contents/MacOS/soffice"),
          "/opt/homebrew/bin/soffice",
          "/usr/local/bin/soffice",
          "/usr/bin/soffice",
        ];
  for (const p of stableCandidates) {
    try {
      await access(p);
      cachedSofficePath = p;
      return p;
    } catch {
      // continue
    }
  }
  let devFallback: string | null = null;
  try {
    const { stdout } = await execFileAsync(platformAdapter.whichCommand, ["soffice"], {
      timeout: 2500,
      windowsHide: true,
    });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    if (found) {
      if (!found.toLowerCase().includes("libreOfficedev".toLowerCase())) {
        cachedSofficePath = found;
        return found;
      }
      devFallback = found;
    }
  } catch {
    // ignore
  }
  if (!devFallback && process.platform === "darwin") {
    const devPath = "/Applications/LibreOfficeDev.app/Contents/MacOS/soffice";
    try {
      await access(devPath);
      devFallback = devPath;
    } catch {
      // ignore
    }
  }
  cachedSofficePath = devFallback;
  return cachedSofficePath;
}

// Some macOS headless builds ship an older fontconfig that cannot see
// system-managed fonts. Only change the converter's private environment.
export async function officeFontEnvironment(workDir: string) {
  if (process.platform !== "darwin" || process.env.FONTCONFIG_FILE || process.env.FONTCONFIG_PATH) return;
  const root = "/System/Library/AssetsV2";
  const assets = (await readdir(root).catch(() => []))
    .filter((name) => /^com_apple_MobileAsset_Font[0-9]+$/.test(name))
    .map((name) => join(root, name));
  if (!assets.length) return;
  const dirs = ["/System/Library/Fonts", "/Library/Fonts", "~/Library/Fonts", ...assets];
  const config = join(workDir, "OfficeFonts.conf");
  await writeFile(
    config,
    [
      '<?xml version="1.0"?>',
      '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
      "<fontconfig>",
      ...dirs.map((dir) => "<dir>" + dir + "</dir>"),
      '<cachedir prefix="xdg">fontconfig</cachedir>',
      "</fontconfig>",
    ].join("\n"),
    { flag: "wx", mode: 0o600 }
  );
  return { ...process.env, FONTCONFIG_FILE: config };
}

export interface OfficePreviewConvertOptions {
  sofficeOverride?: string | null;
  timeoutMs?: number;
  runConvert?: (params: {
    soffice: string;
    filePath: string;
    workDir: string;
    profileDir: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
  }) => Promise<void>;
}
