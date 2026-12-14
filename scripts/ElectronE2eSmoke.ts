import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

async function main() {
  const requiredBundles = [
    join(repoRoot, "dist", "desktop", "main.js"),
    join(repoRoot, "dist", "desktop", "preload.cjs"),
    join(repoRoot, "dist", "ui", "index.html"),
  ];
  for (const file of requiredBundles) {
    if (!existsSync(file)) {
      throw new Error(`Missing built artifact: ${file}. Run "npm run build" before "npm run test:e2e".`);
    }
  }

  const userDataDir = await mkdtemp(join(tmpdir(), "veloom-e2e-smoke-"));
  const electronBin = createRequire(import.meta.url)("electron") as string;
  const startedAt = Date.now();

  try {
    const { stdout, stderr } = await execFileAsync(
      electronBin,
      [repoRoot, `--user-data-dir=${userDataDir}`],
      {
        cwd: repoRoot,
        timeout: 45_000,
        env: {
          ...process.env,
          VELOOM_SMOKE_TEST: "1",
          ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
        },
      }
    );

    const combined = `${stdout}\n${stderr}`;
    if (!stdout.includes("VELOOM_SMOKE_READY")) {
      throw new Error(
        `Electron E2E smoke did not emit VELOOM_SMOKE_READY.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
      );
    }
    if (combined.includes("VELOOM_SMOKE_START_FAILED") || combined.includes("[uncaughtException]")) {
      throw new Error(`Electron E2E smoke detected fatal startup error:\n${combined}`);
    }

    const dbPath = join(userDataDir, "veloom-data", "veloom.sqlite");
    if (!existsSync(dbPath)) {
      throw new Error(`Expected initialized desktop SQLite database at ${dbPath}`);
    }

    console.log(
      JSON.stringify({
        status: "ok",
        elapsedMs: Date.now() - startedAt,
        readySignal: true,
        databaseInitialized: true,
      })
    );
  } finally {
    await moveToSystemTrash(userDataDir).catch(() => {});
  }
}

main().catch((err) => {
  console.error("ELECTRON_E2E_SMOKE_FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
