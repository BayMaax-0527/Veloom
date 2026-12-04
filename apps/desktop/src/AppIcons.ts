import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow, NativeImage, Tray } from "electron";

export type SystemAppearance = "light" | "dark";

export interface SystemThemeSnapshot {
  shouldUseDarkColorsForSystemIntegratedUI?: boolean;
  shouldUseDarkColors: boolean;
}

export interface DesktopIconPaths {
  iconsDir: string;
  appLightPng: string;
  appDarkPng: string;
  macLightIcns: string;
  macDarkIcns: string;
  winLightIco: string;
  winDarkIco: string;
  macTrayTemplatePng: string;
  winTrayWhitePng: string;
  winTrayDarkPng: string;
}

export interface TrayIconSpec {
  path: string;
  isTemplate: boolean;
}

/**
 * Resolve OS-level Light/Dark appearance for system-integrated chrome
 * (macOS Dock / menu bar, Windows taskbar / system tray).
 * Prefers `shouldUseDarkColorsForSystemIntegratedUI` so OS icons always track
 * the real OS theme even if the user overrides the in-app editor theme.
 */
export function resolveSystemAppearance(theme: SystemThemeSnapshot): SystemAppearance {
  const isDark =
    typeof theme.shouldUseDarkColorsForSystemIntegratedUI === "boolean"
      ? theme.shouldUseDarkColorsForSystemIntegratedUI
      : theme.shouldUseDarkColors;
  return isDark ? "dark" : "light";
}

export function resolveDesktopIconPaths(appRoot: string): DesktopIconPaths {
  const iconsDir = join(appRoot, "apps", "desktop", "assets", "icons");
  return {
    iconsDir,
    appLightPng: join(iconsDir, "app-icon-light.png"),
    appDarkPng: join(iconsDir, "app-icon-dark.png"),
    macLightIcns: join(iconsDir, "icon-light.icns"),
    macDarkIcns: join(iconsDir, "icon-dark.icns"),
    winLightIco: join(iconsDir, "icon-light.ico"),
    winDarkIco: join(iconsDir, "icon-dark.ico"),
    macTrayTemplatePng: join(iconsDir, "trayTemplate.png"),
    winTrayWhitePng: join(iconsDir, "tray-white.png"),
    winTrayDarkPng: join(iconsDir, "tray-dark.png"),
  };
}

export function selectDesktopIconPath(
  appRoot: string,
  appearance: SystemAppearance,
  platform: NodeJS.Platform = process.platform
): string {
  const paths = resolveDesktopIconPaths(appRoot);
  if (platform === "win32") {
    return appearance === "dark" ? paths.winDarkIco : paths.winLightIco;
  }
  return appearance === "dark" ? paths.appDarkPng : paths.appLightPng;
}

export function selectTrayIconSpec(
  appRoot: string,
  appearance: SystemAppearance,
  platform: NodeJS.Platform = process.platform
): TrayIconSpec {
  const paths = resolveDesktopIconPaths(appRoot);
  if (platform === "darwin") {
    // Pure white extracted V emblem with @2x/@3x Retina representations.
    // Marking as a macOS Template image renders pure white on dark menu bars
    // and automatically adapts on light menu bars so it never disappears.
    return { path: paths.macTrayTemplatePng, isTemplate: true };
  }
  // Windows & Linux system trays do not auto-invert Template images;
  // switch between the white emblem (dark taskbar) and dark emblem (light taskbar).
  return {
    path: appearance === "dark" ? paths.winTrayWhitePng : paths.winTrayDarkPng,
    isTemplate: false,
  };
}

export function loadNativeAppIcon(
  nativeImageApi: { createFromPath(path: string): NativeImage },
  appRoot: string,
  appearance: SystemAppearance,
  platform: NodeJS.Platform = process.platform
): NativeImage | null {
  const iconPath = selectDesktopIconPath(appRoot, appearance, platform);
  if (!existsSync(iconPath)) return null;
  try {
    const img = nativeImageApi.createFromPath(iconPath);
    return img.isEmpty() ? null : img;
  } catch {
    return null;
  }
}

export function loadNativeTrayIcon(
  nativeImageApi: { createFromPath(path: string): NativeImage },
  appRoot: string,
  appearance: SystemAppearance,
  platform: NodeJS.Platform = process.platform
): NativeImage | null {
  const spec = selectTrayIconSpec(appRoot, appearance, platform);
  if (!existsSync(spec.path)) return null;
  try {
    const img = nativeImageApi.createFromPath(spec.path);
    if (img.isEmpty()) return null;
    if (spec.isTemplate) {
      img.setTemplateImage(true);
    }
    return img;
  } catch {
    return null;
  }
}

export function syncDesktopSystemIcons(params: {
  appRoot: string;
  appearance: SystemAppearance;
  appApi: { dock?: { setIcon(image: NativeImage | string): void } };
  nativeImageApi: { createFromPath(path: string): NativeImage };
  mainWindow: BrowserWindow | null;
  tray: Tray | null;
  platform?: NodeJS.Platform;
}): void {
  const platform = params.platform ?? process.platform;
  const appIcon = loadNativeAppIcon(params.nativeImageApi, params.appRoot, params.appearance, platform);
  if (appIcon) {
    if (platform === "darwin") {
      try {
        params.appApi.dock?.setIcon(appIcon);
      } catch {
        // Ignore Dock icon update errors in headless/smoke environments
      }
    } else if (params.mainWindow && !params.mainWindow.isDestroyed()) {
      try {
        params.mainWindow.setIcon(appIcon);
      } catch {
        // Ignore window icon errors
      }
    }
  }

  if (platform !== "darwin" && params.tray && !params.tray.isDestroyed()) {
    const trayIcon = loadNativeTrayIcon(params.nativeImageApi, params.appRoot, params.appearance, platform);
    if (trayIcon) {
      try {
        params.tray.setImage(trayIcon);
      } catch {
        // Ignore tray image update errors
      }
    }
  }
}
