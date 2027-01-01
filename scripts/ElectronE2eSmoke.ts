import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { runOfficeSnapshotSmoke } from "./OfficeSnapshotSmoke.js";
import { runReplicationChatSmoke } from "./ReplicationChatSmoke.js";

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");

interface DeepSmokeProbePayload {
  rootMounted: boolean;
  rootChildren: number;
  sandboxIsolated: boolean;
  appIsolated: boolean;
  rawHtmlInteractive: boolean;
  ipcProjectsOk: boolean;
  ipcAgentOk: boolean;
  ipcPreferencesOk: boolean;
  ipcBudgetOk: boolean;
  cssCascadeValid: boolean;
  cssCascadeMetrics?: {
    firstLayerOrder: string[];
    segmentedTabPaddingLeft: number;
    guideTilePaddingLeft: number;
    guideTileBg: string;
    switchBg: string;
  };
  cspViolations: number;
}

async function main() {
  const requiredBundles = [
    join(repoRoot, "dist", "desktop", "main.js"),
    join(repoRoot, "dist", "desktop", "preload.cjs"),
    join(repoRoot, "dist", "desktop", "CoreOfficeWorker.js"),
    join(repoRoot, "dist", "desktop", "BackupWorker.js"),
    join(repoRoot, "dist", "desktop", "SheetWorker.js"),
    join(repoRoot, "dist", "desktop", "speech-worker.cjs"),
    join(repoRoot, "dist", "desktop", "cua-proxy.js"),
    join(repoRoot, "dist", "desktop", "cua-observer.mjs"),
    join(repoRoot, "dist", "desktop", "CodexEphemeral.mjs"),
    join(repoRoot, "dist", "workspace-mcp", "server.js"),
    join(repoRoot, "dist", "workspace-mcp", "relay.js"),
    join(repoRoot, "dist", "ui", "index.html"),
    join(repoRoot, "dist", "desktop", "VeloomOffice"),
    join(repoRoot, "dist", "ui", "pdfjs"),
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
      ["--use-mock-keychain", "--password-store=basic", repoRoot, `--user-data-dir=${userDataDir}`],
      {
        cwd: repoRoot,
        timeout: 45_000,
        env: {
          ...process.env,
          VELOOM_SMOKE_TEST: "1",
          VELOOM_SMOKE_DEEP: "1",
          VELOOM_HEADLESS: "1",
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
    if (
      combined.includes("VELOOM_SMOKE_START_FAILED") ||
      combined.includes("[uncaughtException]") ||
      combined.includes("[unhandledRejection]")
    ) {
      throw new Error(`Electron E2E smoke detected fatal startup error:\n${combined}`);
    }

    const probeLine = stdout.split(/\r?\n/).find((line) => line.startsWith("VELOOM_SMOKE_PROBE:"));
    if (!probeLine) {
      throw new Error(`Electron E2E smoke did not emit VELOOM_SMOKE_PROBE payload.\nSTDOUT:\n${stdout}`);
    }
    const probe = JSON.parse(probeLine.slice("VELOOM_SMOKE_PROBE:".length)) as DeepSmokeProbePayload;
    if (!probe.rootMounted) {
      throw new Error(`Renderer React #root failed to mount DOM nodes: ${JSON.stringify(probe)}`);
    }
    if (!probe.appIsolated)
      throw new Error("Surface AppBlock isolation/inline-script probe failed: " + JSON.stringify(probe));
    if (!probe.rawHtmlInteractive)
      throw new Error("Raw HTML sandbox inline-script probe failed: " + JSON.stringify(probe));
    if (!probe.sandboxIsolated) {
      throw new Error(`Renderer contextIsolation / sandbox check failed: ${JSON.stringify(probe)}`);
    }
    if (!probe.ipcAgentOk || !probe.ipcProjectsOk || !probe.ipcPreferencesOk || !probe.ipcBudgetOk) {
      throw new Error(
        `Renderer -> Preload -> SecureIpc -> SQLite round-trip failed: ${JSON.stringify(probe)}`
      );
    }
    if (!probe.cssCascadeValid) {
      throw new Error(
        `CSS Cascade Layer inversion detected in built Electron renderer: ${JSON.stringify(probe.cssCascadeMetrics)}`
      );
    }
    if (probe.cspViolations > 0) {
      throw new Error(`Detected ${probe.cspViolations} Content-Security-Policy violation(s)`);
    }

    const dbPath = join(userDataDir, "veloom-data", "veloom.sqlite");
    const loomDbPath = join(userDataDir, "veloom-data", "loom-core", "state.sqlite");
    if (!existsSync(dbPath)) {
      throw new Error(`Expected initialized desktop SQLite database at ${dbPath}`);
    }
    for (const name of ["loom-lite.sqlite", "actions.sqlite"]) {
      if (!existsSync(join(userDataDir, "veloom-data", "loom-core", name)))
        throw new Error("Missing agent database " + name);
    }
    if (!existsSync(loomDbPath)) {
      throw new Error(`Expected initialized Loom worker SQLite database at ${loomDbPath}`);
    }
    await runReplicationChatSmoke(repoRoot);
    await runOfficeSnapshotSmoke(repoRoot);

    console.log(
      JSON.stringify({
        status: "ok",
        elapsedMs: Date.now() - startedAt,
        readySignal: true,
        databaseInitialized: true,
        loomDatabaseInitialized: true,
        replicationCommands: true,
        officeSnapshots: true,
        probe,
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
