import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Monotonically ratcheting ceiling on total Biome lint warnings across the repo.
 * Burned down from 800 -> 510 in Wave 5 (noUnusedImports, useImportType, and
 * useButtonType promoted to hard errors in biome.json).
 */
export const MAX_BIOME_WARNINGS_BASELINE = 510;

export interface BiomeWarningReport {
  warnings: number;
  errors: number;
  ceiling: number;
  exceeded: boolean;
}

export function parseBiomeSummaryOutput(output: string): { warnings: number; errors: number } {
  const warnMatch = /Found\s+(\d+)\s+warnings?\.?/i.exec(output);
  const errMatch = /Found\s+(\d+)\s+errors?\.?/i.exec(output);
  return {
    warnings: warnMatch ? Number(warnMatch[1]) : 0,
    errors: errMatch ? Number(errMatch[1]) : 0,
  };
}

export function checkBiomeWarnings(
  repoRoot: string,
  ceiling: number = MAX_BIOME_WARNINGS_BASELINE
): BiomeWarningReport {
  const biomeBin = resolve(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "biome.cmd" : "biome"
  );
  let combined = "";
  try {
    combined = execFileSync(biomeBin, ["lint", "--reporter=summary"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }

  const { warnings, errors } = parseBiomeSummaryOutput(combined);
  return {
    warnings,
    errors,
    ceiling,
    exceeded: errors > 0 || warnings > ceiling,
  };
}

const isMainEntry =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkBiomeWarnings(repoRoot);
  if (report.exceeded) {
    console.error(
      `Biome Warning Burn-Down Guard FAILED: errors=${report.errors}, warnings=${report.warnings} (ceiling=${report.ceiling})`
    );
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        warnings: report.warnings,
        ceiling: report.ceiling,
        headroom: report.ceiling - report.warnings,
      })
    );
  }
}
