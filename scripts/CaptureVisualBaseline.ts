import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

function parseArgs(argv: string[]) {
  let outDir = resolve(repoRoot, ".runtime/visual-baseline");
  let compareDir: string | null = null;
  let fontScale = 1;
  let maxDiffRatio = 0.02;
  let pixelTolerance = 6;
  let assertLayout = true;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    } else if (argv[i] === "--compare" && argv[i + 1]) {
      compareDir = resolve(argv[++i]!);
    } else if (argv[i] === "--scale" && argv[i + 1]) {
      fontScale = Number(argv[++i]);
    } else if (argv[i] === "--max-diff-ratio" && argv[i + 1]) {
      maxDiffRatio = Number(argv[++i]);
    } else if (argv[i] === "--pixel-tolerance" && argv[i + 1]) {
      pixelTolerance = Math.max(0, Math.min(255, Number(argv[++i])));
    } else if (argv[i] === "--no-assert-layout") {
      assertLayout = false;
    }
  }
  return { outDir, compareDir, fontScale, maxDiffRatio, pixelTolerance, assertLayout };
}

async function main() {
  const { outDir, compareDir, fontScale, maxDiffRatio, pixelTolerance, assertLayout } = parseArgs(
    process.argv.slice(2)
  );
  await mkdir(outDir, { recursive: true });
  const workDir = await mkdtemp(join(tmpdir(), "veloom-visual-baseline-"));

  try {
    const guide = await readFile(
      join(repoRoot, "plugins/intelligent-ui/skills/veloom-intelligent-ui/SKILL.md"),
      "utf8"
    );
    const panels = Array.from(guide.matchAll(/```veloom-ui\r?\n([\s\S]+?)\r?\n```/g), (m) => m[1]);
    if (panels.length !== 3) throw Error("交互面板技能缺少示例");
    const fixtureEntry = join(scriptDir, "fixtures/VisualBaselineShowcase.tsx");
    await build({
      entryPoints: [fixtureEntry],
      bundle: true,
      platform: "browser",
      plugins: [
        {
          name: "vite-assets",
          setup(b) {
            b.onLoad({ filter: /\.mjs$/ }, async ({ suffix, path }) =>
              suffix === "?url" ? { contents: await readFile(path), loader: "file" } : undefined
            );
          },
        },
      ],
      format: "iife",
      outfile: join(workDir, "showcase.js"),
      define: { VELOOM_SURFACE_EXAMPLES: JSON.stringify(panels), "process.env.NODE_ENV": '"development"' },
    });

    await writeFile(
      join(workDir, "index.html"),
      `<!doctype html><meta charset="utf-8"><style>@layer tokens, base, vendor, components, themes, overrides;</style><link rel="stylesheet" href="showcase.css"><style>html,body,#app{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}</style><div id="app"></div><script src="showcase.js"></script>`
    );

    await writeFile(
      join(workDir, "host.cjs"),
      `
const { app, BrowserWindow, nativeImage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const outDir = ${JSON.stringify(outDir)};
const compareDir = ${JSON.stringify(compareDir)};
const fontScale = ${JSON.stringify(fontScale)};
const maxDiffRatio = ${JSON.stringify(maxDiffRatio)};
const pixelTolerance = ${JSON.stringify(pixelTolerance)};
const assertLayout = ${JSON.stringify(assertLayout)};
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;
const scenes = [
  "shell_chat",
  "shell_chat_en",
  "timeline_right",
  "surface",
  "settings_general",
  "settings_general_en",
  "settings_data",
  "settings_data_en",
  "settings_backup",
  "settings_backup_en",
  "settings_security_en",
  "settings_chat_en",
  "settings_loomi_en",
  "settings_usage",
  "settings_usage_en",
  "detached_workbench",
  "detached_workbench_en",
  "loom_plugins",
  "loom_plugins_en",
  "primitives_showcase",
  "onboarding_step1",
  "onboarding_step1_en",
  "onboarding_step2",
  "onboarding_step2_en",
  "onboarding_step3",
  "onboarding_step3_en",
  "chat_replicate", "chat_replay", "chat_waiting", "chat_resumed",
  "popup_replicate", "popup_replay", "popup_waiting", "popup_resumed",
];
const themes = ["light", "dark"];

// The DOM can be ready one compositor frame before the visible surface.
// Never admit a uniform frame as a reference, even when both runs are blank.
async function stableCapture(contents, scene, theme) {
  let previous = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const image = await contents.capturePage();
    if (image.isEmpty()) throw new Error("Empty screenshot: " + scene + "/" + theme);
    const bitmap = image.toBitmap();
    let samples = 0, ink = 0, changes = 0;
    const comparable = previous && previous.length === bitmap.length;
    for (let i = 0; i < bitmap.length; i += 4 * 13) {
      samples++;
      const differs = (other, j) =>
        Math.abs(bitmap[i] - other[j]) > 3 ||
        Math.abs(bitmap[i+1] - other[j+1]) > 3 ||
        Math.abs(bitmap[i+2] - other[j+2]) > 3;
      if (differs(bitmap, 0)) ink++;
      if (comparable && differs(previous, i)) changes++;
    }
    if (comparable && ink > 0 && changes / samples < 0.0005) return image;
    previous = ink > 0 ? bitmap : null;
    await contents.executeJavaScript("new Promise(r => requestAnimationFrame(() => r(true)))");
  }
  throw new Error("Blank or changing frame: " + scene + "/" + theme);
}

function comparePngBuffers(actualImg, refPath) {
  if (!fs.existsSync(refPath)) return { missingRef: true, diffRatio: 1 };
  const refImg = nativeImage.createFromPath(refPath);
  const aSize = actualImg.getSize();
  const rSize = refImg.getSize();
  if (aSize.width !== rSize.width || aSize.height !== rSize.height) {
    return { sizeMismatch: true, actual: aSize, ref: rSize, diffRatio: 1 };
  }
  const aBuf = actualImg.toBitmap();
  const rBuf = refImg.toBitmap();
  const pixels = aSize.width * aSize.height;
  let diffPixels = 0;
  for (let i = 0; i < aBuf.length; i += 4) {
    if (
      Math.abs(aBuf[i] - rBuf[i]) > pixelTolerance ||
      Math.abs(aBuf[i + 1] - rBuf[i + 1]) > pixelTolerance ||
      Math.abs(aBuf[i + 2] - rBuf[i + 2]) > pixelTolerance ||
      Math.abs(aBuf[i + 3] - rBuf[i + 3]) > pixelTolerance
    ) {
      diffPixels++;
    }
  }
  return { diffPixels, pixels, diffRatio: pixels > 0 ? diffPixels / pixels : 0 };
}

(async () => {
  if (process.platform === "darwin" && process.env.VELOOM_VISUAL_DISPLAY !== "1") app.setActivationPolicy("prohibited");
  await app.whenReady();
  if (process.platform === "darwin" && app.dock) {
    app.dock.hide();
  }
  const win = new BrowserWindow({
    width: VIEWPORT_WIDTH,
    height: VIEWPORT_HEIGHT,
    frame: false,
    // In an isolated Xvfb display a mapped window keeps Chromium's frame clock running.
    show: process.env.VELOOM_VISUAL_DISPLAY === "1",
    webPreferences: { backgroundThrottling: false },
  });
  const failures = [];
  win.webContents.on("console-message", (event) => {
    const lvl = event.level;
    if (lvl === "error" || (typeof lvl === "number" && lvl >= 2)) {
      console.error("[showcase-console]", event.message);
      failures.push(\`[console-error] \${event.message}\`);
    }
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    failures.push(\`[did-fail-load] code=\${errorCode} \${errorDescription} (\${validatedURL})\`);
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    failures.push(\`[render-process-gone] reason=\${details.reason} exitCode=\${details.exitCode}\`);
  });
  await win.loadFile(path.join(__dirname, "index.html"));
  const metrics = { fontScale, pixelTolerance, scenes: {}, geometryChecks: 0, pixelDiffs: {} };

  for (const scene of scenes) {
    const popup = scene.startsWith("popup_");
    const width = popup ? 620 : VIEWPORT_WIDTH;
    win.setContentSize(width, popup ? 440 : VIEWPORT_HEIGHT);
    metrics.scenes[scene] = {};
    for (const theme of themes) {
      const started = performance.now();
      const measured = await win.webContents.executeJavaScript(
        \`(async () => {
          const base = await window.renderVisualScene(\${JSON.stringify(scene)}, \${JSON.stringify(theme)}, \${JSON.stringify(fontScale)});
          const appEl = document.getElementById("app");
          const appRect = appEl ? appEl.getBoundingClientRect() : null;
          return {
            ...base,
            appBounds: appRect
              ? { width: Math.round(appRect.width), height: Math.round(appRect.height) }
              : null,
          };
        })()\`,
        true
      );
      const rendered = performance.now();
      metrics.scenes[scene][theme] = measured;
      const img = await stableCapture(win.webContents, scene, theme);
      const captured = performance.now();
      const fileName = \`\${scene}_\${theme}.png\`;
      fs.writeFileSync(path.join(outDir, fileName), img.toPNG());
      if (process.env.VELOOM_VISUAL_TIMING === "1") {
        console.error(JSON.stringify({ scene, theme, renderMs: Math.round(rendered - started),
          captureMs: Math.round(captured - rendered), pngMs: Math.round(performance.now() - captured) }));
      }

      if (assertLayout) {
        if (measured.viewportOverflowX) {
          failures.push(\`[\${scene}/\${theme}] viewport horizontal overflow detected\`);
        }
        if (Array.isArray(measured.overflowViolations) && measured.overflowViolations.length > 0) {
          failures.push(\`[\${scene}/\${theme}] element overflow: \${measured.overflowViolations.join(", ")}\`);
        }
        if (Array.isArray(measured.squishViolations) && measured.squishViolations.length > 0) {
          failures.push(\`[\${scene}/\${theme}] squished text layout: \${measured.squishViolations.join(", ")}\`);
        }
        if (Array.isArray(measured.residualCjkViolations) && measured.residualCjkViolations.length > 0) {
          failures.push(\`[\${scene}/\${theme}] residual CJK in EN scene: \${measured.residualCjkViolations.join(", ")}\`);
        }
        if (Array.isArray(measured.missingProbes) && measured.missingProbes.length > 0) {
          failures.push(\`[\${scene}/\${theme}] missing/empty probes: \${measured.missingProbes.join(", ")}\`);
        }
        if (
          !measured.appBounds ||
          measured.appBounds.width < 320 ||
          measured.appBounds.height < 240 ||
          measured.appBounds.width > width + 1
        ) {
          failures.push(\`[\${scene}/\${theme}] invalid #app geometry bounds: \${JSON.stringify(measured.appBounds)}\`);
        }
        metrics.geometryChecks++;
        for (const [selector, box] of Object.entries(measured.probes || {})) {
          if (!box || typeof box !== "object") continue;
          metrics.geometryChecks++;
          if (
            !Number.isFinite(box.width) ||
            !Number.isFinite(box.height) ||
            box.width <= 0 ||
            box.height <= 0
          ) {
            failures.push(\`[\${scene}/\${theme}] collapsed probe \${selector}: \${JSON.stringify(box)}\`);
          }
          if (typeof box.right === "number" && box.right > width + 2) {
            failures.push(\`[\${scene}/\${theme}] probe \${selector} exceeds viewport right (\${box.right} > \${width})\`);
          }
        }
      }

      if (compareDir) {
        const diff = comparePngBuffers(img, path.join(compareDir, fileName));
        metrics.pixelDiffs[\`\${scene}_\${theme}\`] = diff;
        if (diff.diffRatio > maxDiffRatio) {
          failures.push(\`[\${scene}/\${theme}] pixel diff \${(diff.diffRatio * 100).toFixed(2)}% exceeds \${(maxDiffRatio * 100).toFixed(2)}%\`);
        }
      }
    }

    if (assertLayout) {
      const lightProbes = metrics.scenes[scene]?.light?.probes || {};
      const darkProbes = metrics.scenes[scene]?.dark?.probes || {};
      for (const selector of Object.keys(lightProbes)) {
        const lh = lightProbes[selector]?.height;
        const dh = darkProbes[selector]?.height;
        if (typeof lh === "number" && typeof dh === "number" && Math.abs(lh - dh) > 4) {
          failures.push(\`[\${scene}] light/dark probe height drift on \${selector}: light=\${lh}px vs dark=\${dh}px\`);
        }
      }
    }
  }

  if (assertLayout) {
    for (const theme of themes) {
      for (const group of [
        ["onboarding_step1", "onboarding_step2", "onboarding_step3"],
        ["onboarding_step1_en", "onboarding_step2_en", "onboarding_step3_en"],
      ]) {
        const heights = group
          .map((s) => metrics.scenes[s]?.[theme]?.probes?.[".vl-onboarding-modal"]?.height)
          .filter((h) => typeof h === "number");
        if (heights.length === 3 && Math.max(...heights) - Math.min(...heights) > 1) {
          failures.push(\`[\${group[0]}/\${theme}] modal height drifted across steps: \${heights.join(", ")}\`);
        }
      }
    }
  }

  fs.writeFileSync(path.join(outDir, "metrics.json"), JSON.stringify(metrics, null, 2));
  if (failures.length > 0) {
    console.error("VISUAL_BASELINE_FAILED:\\n" + failures.join("\\n"));
    app.exit(1);
    return;
  }
  console.log(
    "VISUAL_BASELINE_VERIFIED:" +
      outDir +
      " (" +
      scenes.length * themes.length +
      " captures, " +
      metrics.geometryChecks +
      " geometry assertions, 0 layout/overflow failures)"
  );
  app.quit();
})().catch((err) => {
  console.error(err);
  app.exit(1);
});
`
    );

    const electronBin = createRequire(import.meta.url)("electron") as string;
    const { stdout, stderr } = await execFileAsync(
      electronBin,
      ["--use-mock-keychain", "--password-store=basic", join(workDir, "host.cjs")],
      {
        cwd: workDir,
        timeout: 60_000,
        env: {
          ...process.env,
          VELOOM_SMOKE_TEST: "1",
          ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
        },
      }
    );
    if (stderr.trim()) console.error(stderr.trim());
    // Electron can exit cleanly during shutdown before the last scene has been checked.
    if (!stdout.includes("VISUAL_BASELINE_VERIFIED:" + outDir + " (")) {
      throw new Error("Visual baseline stopped before reporting its geometry checks");
    }
    console.log(stdout.trim());
  } finally {
    await moveToSystemTrash(workDir).catch(() => {});
  }
}

main().catch((err) => {
  const stderr =
    err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
      ? err.stderr.trim()
      : "";
  console.error("VISUAL_BASELINE_ERROR:", err instanceof Error ? err.message : String(err));
  if (stderr) console.error(stderr);
  process.exitCode = 1;
});
