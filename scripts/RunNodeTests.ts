import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type SuiteMode = "audit" | "loom-eval" | "loomer";

interface SuiteConfig {
  dir: string;
  suffix: string;
  preloadCssStub: boolean;
}

const SUITE_CONFIGS: Readonly<Record<SuiteMode, SuiteConfig>> = {
  audit: {
    dir: "scripts",
    suffix: "Regression.test.ts",
    preloadCssStub: true,
  },
  "loom-eval": {
    dir: join("scripts", "loom-eval"),
    suffix: ".test.ts",
    preloadCssStub: false,
  },
  loomer: {
    dir: join("packages", "loomer", "tests"),
    suffix: ".test.ts",
    preloadCssStub: false,
  },
};

function isSuiteMode(value: string | undefined): value is SuiteMode {
  return value === "audit" || value === "loom-eval" || value === "loomer";
}

function discoverTests(mode: SuiteMode): string[] {
  const cfg = SUITE_CONFIGS[mode];
  const absDir = join(REPO_ROOT, cfg.dir);
  const files = readdirSync(absDir)
    .filter((entry) => entry.endsWith(cfg.suffix))
    .sort((a, b) => a.localeCompare(b))
    .map((entry) => join(cfg.dir, entry));

  if (files.length === 0) {
    throw new Error(`No test files matched mode "${mode}" in ${absDir} (*${cfg.suffix})`);
  }
  return files;
}

const BATCH_SIZE = 25;
const TEST_TIMEOUT_MS = 90_000;

function main(): void {
  const mode = process.argv[2];
  if (!isSuiteMode(mode)) {
    console.error("Usage: node --import tsx scripts/RunNodeTests.ts <audit|loom-eval|loomer>");
    process.exit(1);
  }

  const cfg = SUITE_CONFIGS[mode];
  const files = discoverTests(mode);
  const baseArgs = ["--import", "tsx"];
  if (cfg.preloadCssStub) {
    baseArgs.push("--import", pathToFileURL(join(REPO_ROOT, "scripts", "NodeCssStub.ts")).href);
  }
  baseArgs.push(`--test-timeout=${TEST_TIMEOUT_MS}`, "--test-force-exit", "--test");

  let failed = false;
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    const result = spawnSync(process.execPath, [...baseArgs, ...batch], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      shell: false,
    });

    if (result.error) {
      console.error(`Failed to launch Node test runner for "${mode}": ${result.error.message}`);
      process.exit(1);
    }
    if (result.signal) {
      process.kill(process.pid, result.signal);
      process.exit(1);
    }
    if ((result.status ?? 1) !== 0) {
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
