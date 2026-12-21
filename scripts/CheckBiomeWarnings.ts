import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Monotonically ratcheting ceiling on total Biome lint warnings across the repo.
 * Burned down from 800 -> 510 in Wave 5 (noUnusedImports, useImportType, and
 * useButtonType promoted to hard errors in biome.json).
 */
export const MAX_BIOME_WARNINGS_BASELINE = 505;

export interface BiomeWarningReport {
  warnings: number;
  errors: number;
  ceiling: number;
  exceeded: boolean;
  failureReason?: string;
}

export function parseBiomeSummaryOutput(output: string): {
  warnings: number;
  errors: number;
  hasSummary: boolean;
} {
  const warnMatch = /Found\s+(\d+)\s+warnings?\.?/i.exec(output);
  const errMatch = /Found\s+(\d+)\s+errors?\.?/i.exec(output);
  const checkedMatch = /Checked\s+\d+\s+files?/i.exec(output);
  return {
    warnings: warnMatch ? Number(warnMatch[1]) : 0,
    errors: errMatch ? Number(errMatch[1]) : 0,
    hasSummary: Boolean(checkedMatch || warnMatch || errMatch),
  };
}

export function checkBiomeWarnings(
  repoRoot: string,
  ceiling: number = MAX_BIOME_WARNINGS_BASELINE
): BiomeWarningReport {
  const biomeJsEntry = resolve(repoRoot, "node_modules", "@biomejs", "biome", "bin", "biome");
  const biomeBin = resolve(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "biome.cmd" : "biome"
  );
  let combined = "";
  let spawnError: string | undefined;
  try {
    if (existsSync(biomeJsEntry)) {
      combined = execFileSync(process.execPath, [biomeJsEntry, "lint", "--reporter=summary"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      combined = execFileSync(biomeBin, ["lint", "--reporter=summary"], {
        cwd: repoRoot,
        encoding: "utf8",
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: string; message?: string };
    combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    if (typeof e.code === "string" && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      spawnError = `${e.code}: ${e.message ?? "Biome spawn failed"}`;
    }
  }

  const { warnings, errors, hasSummary } = parseBiomeSummaryOutput(combined);
  if (spawnError || !hasSummary) {
    return {
      warnings,
      errors: Math.max(errors, 1),
      ceiling,
      exceeded: true,
      failureReason: spawnError ?? "Biome did not emit a recognizable summary report",
    };
  }
  return {
    warnings,
    errors,
    ceiling,
    exceeded: errors > 0 || warnings > ceiling,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkBiomeWarnings(repoRoot);
  if (report.exceeded) {
    console.error(
      `Biome Warning Burn-Down Guard FAILED: errors=${report.errors}, warnings=${report.warnings} (ceiling=${report.ceiling})${report.failureReason ? ` — ${report.failureReason}` : ""}`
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
