import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const ASAR_SEGMENT_RE = /(^|[\\/])app\.asar(?=$|[\\/])/;

/**
 * Canonical Veloom macOS / cross-platform bundle identifiers (release, local dev, and legacy)
 * used by Computer Use self-protection guardrails so Veloom can never target itself.
 */
export const VELOOM_SELF_BUNDLE_IDS = [
  "app.veloom.desktop",
  "local.veloom.loom-development",
  "com.veloom.desktop",
  "com.veloom.app",
] as const;

/**
 * Extra bundle identifier protected ONLY when running unpackaged in local development
 * (where Electron's own host app bundle hosts Veloom).
 */
export const VELOOM_DEV_SELF_BUNDLE_IDS = ["com.github.electron"] as const;

/**
 * True when executing inside an unpackaged Electron dev runtime or when explicitly opted in
 * via `VELOOM_DEV_SELF_PROTECT=1`.
 */
export function isVeloomDevSelfProtectEnabled(): boolean {
  const proc = process as NodeJS.Process & { defaultApp?: boolean };
  return proc.defaultApp === true || process.env.VELOOM_DEV_SELF_PROTECT === "1";
}

export function getVeloomSelfBundleIds(isDev = isVeloomDevSelfProtectEnabled()): readonly string[] {
  return isDev ? [...VELOOM_SELF_BUNDLE_IDS, ...VELOOM_DEV_SELF_BUNDLE_IDS] : VELOOM_SELF_BUNDLE_IDS;
}

/**
 * Single source of truth for password managers & OS keychains hard-blocked by Computer Use
 * across both the host target policy and the standalone Cordis observer bundle.
 */
export const HARD_BLOCKED_SENSITIVE_APPS = [
  "1password",
  "com.1password",
  "bitwarden",
  "com.bitwarden",
  "keepassxc",
  "keepass",
  "keychain access",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "apple passwords",
  "lastpass",
  "dashlane",
  "enpass",
  "nordpass",
  "钥匙串访问",
  "钥匙串",
] as const;

/** Exact normalized app names blocked without triggering on prose substrings. */
export const HARD_BLOCKED_EXACT_APP_NAMES: ReadonlySet<string> = new Set([
  "passwords",
  "passwords.app",
  "密码",
  "密码.app",
]);

export function isHardBlockedSensitiveApp(appName: string, rawMessage?: string): boolean {
  const appKey = appName.trim().toLowerCase().replace(/\s+/g, " ");
  const hay = `${appName} ${rawMessage ?? ""}`.toLowerCase();
  return (
    HARD_BLOCKED_EXACT_APP_NAMES.has(appKey) || HARD_BLOCKED_SENSITIVE_APPS.some((tok) => hay.includes(tok))
  );
}

/**
 * Resolves a path inside an Electron `app.asar` archive to its sibling `app.asar.unpacked`
 * filesystem location when that unpacked target exists on disk; otherwise returns `rawPath`.
 */
export function toUnpackedAsarPath(
  rawPath: string,
  existsImpl: (candidate: string) => boolean = existsSync
): string {
  if (!rawPath || !ASAR_SEGMENT_RE.test(rawPath)) return rawPath;
  const unpacked = rawPath.replace(ASAR_SEGMENT_RE, "$1app.asar.unpacked");
  if (unpacked === rawPath) return rawPath;
  try {
    return existsImpl(unpacked) ? unpacked : rawPath;
  } catch {
    return rawPath;
  }
}

/**
 * On macOS `.app` bundles (packaged Electron), locates the isolated `Helper (Plugin).app`
 * executable adjacent to `execPath` (`Contents/Frameworks/*Helper (Plugin).app/Contents/MacOS/*`)
 * so child `ELECTRON_RUN_AS_NODE=1` processes loading third-party `.node`/`.dylib` addons run
 * under the Plugin Helper's `disable-library-validation` entitlement rather than the main bundle.
 * Falls back to `execPath` on non-macOS platforms, bare Node binaries, or when not found.
 */
export function resolveMacPluginHelperExecutable(
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== "darwin" || !execPath) return execPath;
  const macOsDir = dirname(execPath);
  const contentsDir = dirname(macOsDir);
  if (basename(macOsDir) !== "MacOS" || basename(contentsDir) !== "Contents") {
    return execPath;
  }
  const frameworksDir = join(contentsDir, "Frameworks");
  if (!existsSync(frameworksDir)) return execPath;
  try {
    const helperApps = readdirSync(frameworksDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /Helper \(Plugin\)\.app$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const appName of helperApps) {
      const helperMacOsDir = join(frameworksDir, appName, "Contents", "MacOS");
      if (!existsSync(helperMacOsDir)) continue;
      const expectedStem = appName.replace(/\.app$/i, "");
      const candidates = [join(helperMacOsDir, expectedStem)];
      for (const item of readdirSync(helperMacOsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )) {
        if (!item.isFile()) continue;
        const full = join(helperMacOsDir, item.name);
        if (!candidates.includes(full)) candidates.push(full);
      }
      for (const candidate of candidates) {
        try {
          if (!statSync(candidate).isFile()) continue;
          if (platform === process.platform) {
            accessSync(candidate, constants.X_OK);
          }
          return candidate;
        } catch {
          // try next candidate
        }
      }
    }
  } catch {
    // ignore unreadable Frameworks directory
  }
  return execPath;
}
