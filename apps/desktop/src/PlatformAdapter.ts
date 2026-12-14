import { homedir } from "node:os";
import { join } from "node:path";

export type PlatformKind = "darwin" | "win32" | "linux";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?: () => string;
}

export interface PlatformAdapter {
  readonly platform: PlatformKind;
  readonly isMac: boolean;
  readonly isWindows: boolean;
  readonly isLinux: boolean;
  readonly pathDelimiter: ";" | ":";
  readonly whichCommand: string;
  readonly supportsTrafficLights: boolean;
  readonly supportsLoginItemSettings: boolean;
  readonly titleBarStyle: "hiddenInset" | "default";
  readonly trafficLightPosition: { x: number; y: number } | undefined;
  readonly needsWindowIcon: boolean;
  extraSystemBinDirs(): string[];
  executableCandidates(command: string): string[];
  normalizePathForCompare(targetPath: string): string;
  supportsSecureKeyring(storage: SafeStorageLike): boolean;
  formatShortcutDisplay(accelerator: string): string;
  defaultShell(): string;
}

function resolvePlatformKind(raw: NodeJS.Platform): PlatformKind {
  if (raw === "darwin") return "darwin";
  if (raw === "win32") return "win32";
  return "linux";
}

const WINDOWS_EXEC_EXT_RE = /\.(?:exe|cmd|bat|ps1)$/i;

export function createPlatformAdapter(
  rawPlatform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): PlatformAdapter {
  const platform = resolvePlatformKind(rawPlatform);
  const isMac = platform === "darwin";
  const isWindows = platform === "win32";
  const isLinux = platform === "linux";

  return {
    platform,
    isMac,
    isWindows,
    isLinux,
    pathDelimiter: isWindows ? ";" : ":",
    whichCommand: isWindows ? "where" : isMac ? "/usr/bin/which" : "which",
    supportsTrafficLights: isMac,
    supportsLoginItemSettings: isMac || isWindows,
    titleBarStyle: isMac ? "hiddenInset" : "default",
    trafficLightPosition: isMac ? { x: 16, y: 18 } : undefined,
    needsWindowIcon: !isMac,

    extraSystemBinDirs(): string[] {
      if (isMac) {
        return ["/opt/homebrew/bin", "/usr/local/bin", join(homeDir, ".local", "bin")];
      }
      if (isWindows) {
        const dirs = [
          env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : "",
          env.APPDATA ? join(env.APPDATA, "npm") : "",
          join(homeDir, ".local", "bin"),
        ].filter(Boolean);
        return Array.from(new Set(dirs));
      }
      return ["/usr/local/bin", "/usr/bin", join(homeDir, ".local", "bin")];
    },

    executableCandidates(command: string): string[] {
      if (!isWindows) return [command];
      if (WINDOWS_EXEC_EXT_RE.test(command)) return [command];
      return [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`];
    },

    normalizePathForCompare(targetPath: string): string {
      const trimmed = targetPath.trim();
      return isWindows ? trimmed.replace(/\//g, "\\").toLowerCase() : trimmed;
    },

    supportsSecureKeyring(storage: SafeStorageLike): boolean {
      try {
        if (!storage.isEncryptionAvailable()) return false;
        if (isLinux && typeof storage.getSelectedStorageBackend === "function") {
          return storage.getSelectedStorageBackend() !== "basic_text";
        }
        return true;
      } catch {
        return false;
      }
    },

    formatShortcutDisplay(accelerator: string): string {
      if (isMac) {
        return accelerator
          .replace(/CommandOrControl|CmdOrCtrl/gi, "⌘")
          .replace(/Option|Alt/gi, "⌥")
          .replace(/Shift/gi, "⇧")
          .replace(/Control|Ctrl/gi, "⌃");
      }
      return accelerator
        .replace(/CommandOrControl|CmdOrCtrl/gi, "Ctrl")
        .replace(/Option/gi, "Alt");
    },

    defaultShell(): string {
      if (isWindows) return env.COMSPEC || "powershell.exe";
      if (isMac) return env.SHELL || "/bin/zsh";
      return env.SHELL || "/bin/bash";
    },
  };
}

export const platformAdapter: PlatformAdapter = createPlatformAdapter();
