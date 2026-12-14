import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

function parseArgs(argv: string[]) {
  let outDir = resolve(repoRoot, ".runtime/visual-baseline");
  let fontScale = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]!);
    } else if (argv[i] === "--scale" && argv[i + 1]) {
      fontScale = Number(argv[++i]);
    }
  }
  return { outDir, fontScale };
}

async function main() {
  const { outDir, fontScale } = parseArgs(process.argv.slice(2));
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
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const outDir = ${JSON.stringify(outDir)};
const fontScale = ${JSON.stringify(fontScale)};
const scenes = ["shell_chat", "timeline_right", "settings_general", "settings_usage", "loom_plugins", "onboarding_step1", "onboarding_step2", "onboarding_step3"];
const themes = ["light", "dark"];

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    frame: false,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadFile(path.join(__dirname, "index.html"));
  const metrics = { fontScale, scenes: {} };
  for (const scene of scenes) {
    metrics.scenes[scene] = {};
    for (const theme of themes) {
      const measured = await win.webContents.executeJavaScript(
        \`window.renderVisualScene(\${JSON.stringify(scene)}, \${JSON.stringify(theme)}, \${JSON.stringify(fontScale)})\`,
        true
      );
      metrics.scenes[scene][theme] = measured;
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, \`\${scene}_\${theme}.png\`), img.toPNG());
    }
  }
  fs.writeFileSync(path.join(outDir, "metrics.json"), JSON.stringify(metrics, null, 2));
  console.log("VISUAL_BASELINE_CAPTURED:" + outDir);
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
      timeout: 45_000,
    });
    if (stderr.trim()) console.error(stderr.trim());
    console.log(stdout.trim());
  } finally {
    // Move temp build folder to macOS Trash to honor Iron Rule #3 (no permanent rm)
    await execFileAsync("/usr/bin/trash", [workDir]).catch(() => {});
  }
}

void main();
