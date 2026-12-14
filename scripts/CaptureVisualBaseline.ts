import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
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
    } else if (argv[i] === "--no-assert-layout") {
      assertLayout = false;
    }
  }
  return { outDir, compareDir, fontScale, maxDiffRatio, assertLayout };
}

async function main() {
  const { outDir, compareDir, fontScale, maxDiffRatio, assertLayout } = parseArgs(process.argv.slice(2));
  await mkdir(outDir, { recursive: true });
  const workDir = await mkdtemp(join(tmpdir(), "veloom-visual-baseline-"));

  try {
    const fixtureEntry = join(scriptDir, "fixtures/VisualBaselineShowcase.tsx");
    await build({
      entryPoints: [fixtureEntry],
      bundle: true,
      platform: "browser",
      format: "iife",
      outfile: join(workDir, "showcase.js"),
      define: { "process.env.NODE_ENV": '"development"' },
    });

    await writeFile(
      join(workDir, "index.html"),
      `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="showcase.css"><style>html,body,#app{margin:0;padding:0;width:100%;height:100%;overflow:hidden;}</style><div id="app"></div><script src="showcase.js"></script>`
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
const assertLayout = ${JSON.stringify(assertLayout)};
const scenes = [
  "shell_chat",
  "timeline_right",
  "settings_general",
  "settings_usage",
  "loom_plugins",
  "primitives_showcase",
  "onboarding_step1",
  "onboarding_step2",
  "onboarding_step3",
];
const themes = ["light", "dark"];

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
      Math.abs(aBuf[i] - rBuf[i]) > 6 ||
      Math.abs(aBuf[i + 1] - rBuf[i + 1]) > 6 ||
      Math.abs(aBuf[i + 2] - rBuf[i + 2]) > 6 ||
      Math.abs(aBuf[i + 3] - rBuf[i + 3]) > 6
    ) {
      diffPixels++;
    }
  }
  return { diffPixels, pixels, diffRatio: pixels > 0 ? diffPixels / pixels : 0 };
}

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    frame: false,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  win.webContents.on("console-message", (event) => {
    if (event.level >= 2) console.error("[showcase-console]", event.message);
  });
  await win.loadFile(path.join(__dirname, "index.html"));
  const metrics = { fontScale, scenes: {}, pixelDiffs: {} };
  const failures = [];

  for (const scene of scenes) {
    metrics.scenes[scene] = {};
    for (const theme of themes) {
      const measured = await win.webContents.executeJavaScript(
        \`window.renderVisualScene(\${JSON.stringify(scene)}, \${JSON.stringify(theme)}, \${JSON.stringify(fontScale)})\`,
        true
      );
      metrics.scenes[scene][theme] = measured;
      const img = await win.webContents.capturePage();
      const fileName = \`\${scene}_\${theme}.png\`;
      fs.writeFileSync(path.join(outDir, fileName), img.toPNG());

      if (assertLayout) {
        if (measured.viewportOverflowX) {
          failures.push(\`[\${scene}/\${theme}] viewport horizontal overflow detected\`);
        }
        if (Array.isArray(measured.overflowViolations) && measured.overflowViolations.length > 0) {
          failures.push(\`[\${scene}/\${theme}] element overflow: \${measured.overflowViolations.join(", ")}\`);
        }
        if (Array.isArray(measured.missingProbes) && measured.missingProbes.length > 0) {
          failures.push(\`[\${scene}/\${theme}] missing/empty probes: \${measured.missingProbes.join(", ")}\`);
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
  }

  if (assertLayout) {
    for (const theme of themes) {
      const heights = ["onboarding_step1", "onboarding_step2", "onboarding_step3"]
        .map((s) => metrics.scenes[s]?.[theme]?.probes?.[".vl-onboarding-modal"]?.height)
        .filter((h) => typeof h === "number");
      if (heights.length === 3 && Math.max(...heights) - Math.min(...heights) > 1) {
        failures.push(\`[onboarding/\${theme}] modal height drifted across steps: \${heights.join(", ")}\`);
      }
    }
  }

  fs.writeFileSync(path.join(outDir, "metrics.json"), JSON.stringify(metrics, null, 2));
  if (failures.length > 0) {
    console.error("VISUAL_BASELINE_FAILED:\\n" + failures.join("\\n"));
    app.exit(1);
    return;
  }
  console.log("VISUAL_BASELINE_VERIFIED:" + outDir + " (" + (scenes.length * themes.length) + " captures, 0 layout/overflow failures)");
  app.quit();
})().catch((err) => {
  console.error(err);
  app.exit(1);
});
`
    );

    const electronBin = createRequire(import.meta.url)("electron") as string;
    const { stdout, stderr } = await execFileAsync(electronBin, [join(workDir, "host.cjs")], {
      cwd: workDir,
      timeout: 60_000,
    });
    if (stderr.trim()) console.error(stderr.trim());
    console.log(stdout.trim());
  } finally {
    await moveToSystemTrash(workDir).catch(() => {});
  }
}

void main();
