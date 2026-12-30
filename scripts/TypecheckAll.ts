import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscEntry = join(repoRoot, "node_modules", "typescript", "bin", "tsc");

const TSCONFIGS = [
  "tsconfig.json",
  "packages/loomer/tsconfig.json",
  "packages/shared/tsconfig.json",
  "packages/config-store/tsconfig.json",
  "packages/acp-gateway/tsconfig.json",
  "packages/context-loom/tsconfig.json",
  "packages/workspace-mcp/tsconfig.json",
  "apps/desktop/tsconfig.json",
  "packages/ui/tsconfig.json",
] as const;

const MAX_CONCURRENCY = 4;

function typecheckEnv(): NodeJS.ProcessEnv {
  const existing = process.env.NODE_OPTIONS ?? "";
  if (existing.includes("--max-old-space-size")) return process.env;
  return {
    ...process.env,
    NODE_OPTIONS: [existing.trim(), "--max-old-space-size=4096"].filter(Boolean).join(" "),
  };
}

function runTsc(configRelPath: string): Promise<void> {
  return new Promise((resolveDone, reject) => {
    execFile(
      process.execPath,
      [tscEntry, "--noEmit", "-p", join(repoRoot, configRelPath)],
      { cwd: repoRoot, env: typecheckEnv(), maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`[${configRelPath}]\n${stdout}${stderr}`.trim()));
        } else {
          resolveDone();
        }
      }
    );
  });
}

const failures: Error[] = [];
let cursor = 0;
async function worker() {
  while (cursor < TSCONFIGS.length) {
    const cfg = TSCONFIGS[cursor++]!;
    try {
      await runTsc(cfg);
    } catch (err) {
      failures.push(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, TSCONFIGS.length) }, () => worker()));

if (failures.length > 0) {
  for (const f of failures) {
    console.error(f.message);
  }
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: "ok", checkedConfigs: TSCONFIGS.length }));
}
