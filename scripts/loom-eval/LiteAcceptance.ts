/**
 * Explicit live evaluation only. Supply VELOOM_EVAL_CONFIG, VELOOM_EVAL_MODEL, optional
 * VELOOM_EVAL_PROFILE=ordinary|mixed|high (and optional VELOOM_EVAL_LIGHT_MODEL for mixed), and run from repo root:
 * node --import tsx scripts/loom-eval/LiteAcceptance.ts --live baseline OUTPUT_DIRECTORY ROUND
 * Substitute "lite" for the candidate. Use LITE_CASES for a comma-separated subset.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { build } from "esbuild";

export const EVAL_PROFILES = ["ordinary", "mixed", "high"] as const;
export type EvalProfile = (typeof EVAL_PROFILES)[number];

export interface ResolvedLiteEvalProfile {
  profile: EvalProfile;
  model: string;
  lightModel?: string;
}

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function resolveLiteEvalProfile(env: NodeJS.ProcessEnv = process.env): ResolvedLiteEvalProfile {
  const rawProfile = (env.VELOOM_EVAL_PROFILE ?? "ordinary").trim();
  assert(
    (EVAL_PROFILES as readonly string[]).includes(rawProfile),
    `VELOOM_EVAL_PROFILE must be one of ${EVAL_PROFILES.join("|")} (received: ${rawProfile || "<empty>"})`
  );
  const profile = rawProfile as EvalProfile;
  const model = (env.VELOOM_EVAL_MODEL ?? "").trim();
  assert(SAFE_MODEL_ID_RE.test(model), "VELOOM_EVAL_MODEL must be provided as a valid model identifier");
  const rawLight = (env.VELOOM_EVAL_LIGHT_MODEL ?? "").trim();
  if (profile === "mixed" && rawLight) {
    assert(SAFE_MODEL_ID_RE.test(rawLight), "VELOOM_EVAL_LIGHT_MODEL is invalid");
    return { profile, model, lightModel: rawLight };
  }
  return { profile, model };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const [opt, side, directory, round] = process.argv.slice(2);
  assert(opt === "--live" && (side === "baseline" || side === "lite") && directory && round);
  assert.match(round, /^[A-Za-z0-9]+$/);
  const evalConfig = resolveLiteEvalProfile(process.env);
  assert(process.env.VELOOM_EVAL_CONFIG);
  const out = resolve(directory);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "veloom-live-"));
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
        {
          revision,
          entry,
          evalProfile: evalConfig.profile,
          model: evalConfig.model,
          ...(evalConfig.lightModel ? { lightModel: evalConfig.lightModel } : {}),
          runner: sha(runner),
          inputs: Object.fromEntries(files.map((k) => [k, sha(k)])),
        },
        null,
        2
      ),
      { flag: "wx", mode: 0o600 }
    );
    const app = spawn(
      createRequire(import.meta.url)("electron") as string,
      [runner, "--user-data-dir=" + root],
      {
        env: {
          ...process.env,
          VELOOM_EVAL_PROFILE: evalConfig.profile,
          VELOOM_EVAL_MODEL: evalConfig.model,
          ...(evalConfig.lightModel ? { VELOOM_EVAL_LIGHT_MODEL: evalConfig.lightModel } : {}),
          OUT: out,
          ROUND: round,
          RUNROOT: root,
          REVISION: revision,
        },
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
}
