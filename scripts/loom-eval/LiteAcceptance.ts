/**
 * Explicit live evaluation only. Supply VELOOM_EVAL_CONFIG, VELOOM_EVAL_MODEL and run from repo root:
 * node --import tsx scripts/loom-eval/LiteAcceptance.ts --live baseline OUTPUT_DIRECTORY ROUND
 * Substitute "lite" for the candidate. Use LITE_CASES for a comma-separated subset.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { build } from "esbuild";

const [opt, side, directory, round] = process.argv.slice(2);
assert(opt === "--live" && (side === "baseline" || side === "lite") && directory && round);
assert.match(round, /^[A-Za-z0-9]+$/);
assert.equal(process.env.VELOOM_EVAL_MODEL, "deepseek-v4.1-flash");
assert(process.env.VELOOM_EVAL_CONFIG);
const out = resolve(directory);
mkdirSync(out, { recursive: true, mode: 0o700 });
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const root = mkdtempSync("/tmp/veloom-live-");
try {
  const entry = side === "baseline" ? "LiteBaseline" : "LiteCandidate";
  const runner = join(root, "Runner.cjs");
  const { metafile } = await build({
    entryPoints: ["scripts/loom-eval/" + entry + ".ts"],
    platform: "node",
    bundle: true,
    format: "cjs",
    target: "node24",
    external: ["electron"],
    metafile: true,
    outfile: runner,
    logLevel: "error",
  });
  const files = Object.keys(metafile.inputs).filter(
    (k) => k.startsWith("apps/") || k.startsWith("packages/") || k.startsWith("scripts/")
  );
  const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(
    join(out, round + "Source.json"),
    JSON.stringify(
      { revision, entry, runner: sha(runner), inputs: Object.fromEntries(files.map((k) => [k, sha(k)])) },
      null,
      2
    ),
    { flag: "wx", mode: 0o600 }
  );
  const app = spawn(
    createRequire(import.meta.url)("electron") as string,
    [runner, "--user-data-dir=" + root],
    {
      env: { ...process.env, OUT: out, ROUND: round, RUNROOT: root, REVISION: revision },
      stdio: ["ignore", "pipe", "ignore"],
    }
  );
  createInterface({ input: app.stdout }).on("line", (line) => {
    if (line.startsWith("LOOM ")) console.log(line);
  });
  const status = await new Promise<number>((done, fail) => {
    app.once("error", fail);
    app.once("close", (code) => done(code ?? 1));
  });
  process.exitCode = status;
} finally {
  await moveToSystemTrash(root);
}
