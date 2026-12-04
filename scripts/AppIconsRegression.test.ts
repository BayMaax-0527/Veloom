import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  resolveDesktopIconPaths,
  resolveSystemAppearance,
  selectDesktopIconPath,
  selectTrayIconSpec,
} from "../apps/desktop/src/AppIcons.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("resolveSystemAppearance tracks OS-level system appearance over in-app theme override", () => {
  assert.equal(
    resolveSystemAppearance({
      shouldUseDarkColorsForSystemIntegratedUI: true,
      shouldUseDarkColors: false,
    }),
    "dark"
  );
  assert.equal(
    resolveSystemAppearance({
      shouldUseDarkColorsForSystemIntegratedUI: false,
      shouldUseDarkColors: true,
    }),
    "light"
  );
  assert.equal(
    resolveSystemAppearance({
      shouldUseDarkColors: true,
    }),
    "dark"
  );
});

test("selectDesktopIconPath and selectTrayIconSpec choose platform-appropriate light/dark assets", () => {
  const paths = resolveDesktopIconPaths(repoRoot);

  // macOS Dock / App icon switches between Light & Dark PNGs
  assert.equal(selectDesktopIconPath(repoRoot, "light", "darwin"), paths.appLightPng);
  assert.equal(selectDesktopIconPath(repoRoot, "dark", "darwin"), paths.appDarkPng);

  // Windows taskbar / Window icon switches between Light & Dark multi-res ICOs
  assert.equal(selectDesktopIconPath(repoRoot, "light", "win32"), paths.winLightIco);
  assert.equal(selectDesktopIconPath(repoRoot, "dark", "win32"), paths.winDarkIco);

  // macOS menu bar uses pure-white extracted Template icon (auto-adapts to menu bar appearance)
  assert.deepEqual(selectTrayIconSpec(repoRoot, "light", "darwin"), {
    path: paths.macTrayTemplatePng,
    isTemplate: true,
  });
  assert.deepEqual(selectTrayIconSpec(repoRoot, "dark", "darwin"), {
    path: paths.macTrayTemplatePng,
    isTemplate: true,
  });

  // Windows system tray switches explicitly between white (dark taskbar) and dark (light taskbar)
  assert.deepEqual(selectTrayIconSpec(repoRoot, "dark", "win32"), {
    path: paths.winTrayWhitePng,
    isTemplate: false,
  });
  assert.deepEqual(selectTrayIconSpec(repoRoot, "light", "win32"), {
    path: paths.winTrayDarkPng,
    isTemplate: false,
  });
});

test("all bundled macOS, Windows, tray, and UI favicon icon assets exist with valid file headers", () => {
  const paths = resolveDesktopIconPaths(repoRoot);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const icnsSig = Buffer.from("icns", "ascii");
  const icoSig = Buffer.from([0x00, 0x00, 0x01, 0x00]);

  const pngFiles = [
    paths.appLightPng,
    paths.appDarkPng,
    paths.macTrayTemplatePng,
    join(paths.iconsDir, "trayTemplate@2x.png"),
    join(paths.iconsDir, "trayTemplate@3x.png"),
    paths.winTrayWhitePng,
    join(paths.iconsDir, "tray-white@2x.png"),
    paths.winTrayDarkPng,
    join(paths.iconsDir, "tray-dark@2x.png"),
    join(paths.iconsDir, "veloom-mark-white.png"),
  ];
  for (const file of pngFiles) {
    const buf = readFileSync(file);
    assert.ok(buf.subarray(0, 8).equals(pngSig), `Expected PNG header in ${file}`);
  }

  for (const file of [paths.macLightIcns, paths.macDarkIcns, join(paths.iconsDir, "icon.icns")]) {
    const buf = readFileSync(file);
    assert.ok(buf.subarray(0, 4).equals(icnsSig), `Expected ICNS header in ${file}`);
  }

  for (const file of [paths.winLightIco, paths.winDarkIco, join(paths.iconsDir, "icon.ico")]) {
    const buf = readFileSync(file);
    assert.ok(buf.subarray(0, 4).equals(icoSig), `Expected ICO header in ${file}`);
  }

  const lightSvg = readFileSync(join(repoRoot, "packages/ui/public/favicon-light.svg"), "utf8");
  const darkSvg = readFileSync(join(repoRoot, "packages/ui/public/favicon-dark.svg"), "utf8");
  assert.ok(lightSvg.includes("<svg") && lightSvg.includes("#3769E0"));
  assert.ok(darkSvg.includes("<svg") && darkSvg.includes("#3769E0"));

  const indexHtml = readFileSync(join(repoRoot, "packages/ui/index.html"), "utf8");
  assert.ok(indexHtml.includes("favicon-light.svg") && indexHtml.includes("favicon-dark.svg"));
});
