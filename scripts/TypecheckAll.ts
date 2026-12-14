import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = join(
  repoRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc"
);

const TSCONFIGS = [
  "tsconfig.json",
  "packages/shared/tsconfig.json",
  "packages/config-store/tsconfig.json",
  "packages/acp-gateway/tsconfig.json",
  "packages/context-loom/tsconfig.json",
  "packages/workspace-mcp/tsconfig.json",
  "apps/desktop/tsconfig.json",
  "packages/ui/tsconfig.json",
] as const;

function runTsc(configRelPath: string): Promise<void> {
  return new Promise((resolveDone, reject) => {
    execFile(
      tscBin,
      ["--noEmit", "-p", join(repoRoot, configRelPath)],
      { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 },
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

const results = await Promise.allSettled(TSCONFIGS.map((cfg) => runTsc(cfg)));
const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");

if (failures.length > 0) {
  for (const f of failures) {
    console.error(f.reason instanceof Error ? f.reason.message : String(f.reason));
  }
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: "ok", checkedConfigs: TSCONFIGS.length }));
}
