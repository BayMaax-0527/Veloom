import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

const EXCLUDED_EXPORT_NAMES = new Set([".git", ".DS_Store", "node_modules", "dist", "release", "coverage"]);
const PRESERVED_TARGET_TOP_LEVEL = new Set([".git", "node_modules"]);
const PRESERVED_OSS_REPO_TOP_LEVEL = new Set([
  ".git",
  "node_modules",
  "dist",
  "bin",
  "package.json",
  "package-lock.json",
  ".github",
  ".editorconfig",
  ".gitignore",
  "README.md",
  "README.zh-CN.md",
  "NOTICE",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "CHANGELOG.md",
  "docs",
  "examples",
  "tsconfig.build.json",
]);
const SKIP_OVERWRITE_IF_EXISTS_IN_OSS_REPO = new Set(["package.json", "README.md"]);
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const FORBIDDEN_IMPORT_RE =
  /(?:from|import|require)\s*\(?\s*["'](?:@veloom\/[^"']*|electron(?:\/[^"']*)?)["']/;
const FORBIDDEN_TOKEN_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "@veloom/*", re: /@veloom\// },
  { label: "electron import", re: FORBIDDEN_IMPORT_RE },
  { label: "surface_states", re: /\bsurface_states\b/ },
  { label: "BlockedProviders", re: /\bBlockedProviders\b/ },
  { label: "SafeTrash", re: /\bSafeTrash\b/ },
];
const PERMANENT_DELETE_CALL_RE = /\b(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/;

export interface PurityViolation {
  file: string;
  reason: string;
}

export interface SyncExportResult {
  sourceDir: string;
  targetDir: string;
  copiedFiles: number;
  trashedStaleEntries: number;
  violations: PurityViolation[];
}

export interface StandaloneVerifyResult {
  status: "ok" | "failed";
  exportedFiles: number;
  testFilesRun: string[];
  synthesizedManifest: boolean;
  synthesizedTsconfig: boolean;
  violations: PurityViolation[];
  error?: string;
}

function walkRelativeFiles(rootDir: string, skipNames: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!existsSync(rootDir)) return out;

  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (skipNames.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        out.push(relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  };

  visit(rootDir);
  return out;
}

function collectEmptySubdirsBottomUp(rootDir: string, skipNames: ReadonlySet<string>): string[] {
  const emptyDirs: string[] = [];
  const visit = (dir: string, isRoot: boolean): boolean => {
    const entries = readdirSync(dir, { withFileTypes: true });
    let hasRemaining = false;
    for (const entry of entries) {
      if (isRoot && skipNames.has(entry.name)) {
        hasRemaining = true;
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!visit(full, false)) {
          emptyDirs.push(full);
        } else {
          hasRemaining = true;
        }
      } else {
        hasRemaining = true;
      }
    }
    return hasRemaining;
  };
  if (existsSync(rootDir)) {
    visit(rootDir, true);
  }
  return emptyDirs;
}

/**
 * Audit an exported Loomer directory to guarantee zero Veloom/Electron leakage,
 * zero permanent-delete FS calls inside `src/`, and Apache-2.0 / `zod`-only manifest compliance.
 */
export function auditExportPurity(loomerDir: string): PurityViolation[] {
  const violations: PurityViolation[] = [];
  const pkgPath = join(loomerDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        license?: string;
        dependencies?: Record<string, string>;
      };
      if (pkg.license !== "Apache-2.0") {
        violations.push({
          file: "package.json",
          reason: `Expected license "Apache-2.0", got "${pkg.license ?? "(missing)"}"`,
        });
      }
      const depNames = Object.keys(pkg.dependencies ?? {});
      const disallowedDeps = depNames.filter((dep) => dep !== "zod");
      if (disallowedDeps.length > 0) {
        violations.push({
          file: "package.json",
          reason: `Only "zod" is allowed in dependencies; found: ${disallowedDeps.join(", ")}`,
        });
      }
    } catch (err) {
      violations.push({
        file: "package.json",
        reason: `Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const rel of walkRelativeFiles(loomerDir, EXCLUDED_EXPORT_NAMES)) {
    if (!rel.startsWith("src/") && !rel.startsWith("tests/")) continue;
    if (!CODE_EXTS.has(extname(rel))) continue;
    const content = readFileSync(join(loomerDir, rel), "utf8");
    for (const check of FORBIDDEN_TOKEN_PATTERNS) {
      if (check.re.test(content)) {
        violations.push({ file: rel, reason: `Forbidden host coupling detected: ${check.label}` });
      }
    }
    if (PERMANENT_DELETE_CALL_RE.test(content)) {
      violations.push({
        file: rel,
        reason: "Direct permanent-delete filesystem call detected (use FileDisposalPort)",
      });
    }
  }

  return violations;
}

/**
 * Mirror `packages/loomer/` cleanly into an external standalone directory or git repo.
 * Moves stale files in target (excluding `.git` and `node_modules`) to the OS Trash.
 */
export async function exportLoomerPackage(
  sourceDir: string,
  targetDir: string,
  options?: { preserveOssExtras?: boolean }
): Promise<SyncExportResult> {
  const absSource = resolve(sourceDir);
  const absTarget = resolve(targetDir);
  const preservedTopLevel = options?.preserveOssExtras
    ? PRESERVED_OSS_REPO_TOP_LEVEL
    : PRESERVED_TARGET_TOP_LEVEL;

  if (!existsSync(absSource)) {
    throw new Error(`Loomer source directory does not exist: ${absSource}`);
  }
  if (
    absTarget === absSource ||
    absTarget.startsWith(`${absSource}${sep}`) ||
    absSource.startsWith(`${absTarget}${sep}`)
  ) {
    throw new Error(
      `Target directory cannot overlap with or contain source directory: target=${absTarget}, source=${absSource}`
    );
  }

  mkdirSync(absTarget, { recursive: true });
  const sourceFiles = walkRelativeFiles(absSource, EXCLUDED_EXPORT_NAMES);
  const sourceFileSet = new Set(sourceFiles);

  for (const rel of sourceFiles) {
    const srcPath = join(absSource, rel);
    const dstPath = join(absTarget, rel);
    if (options?.preserveOssExtras && SKIP_OVERWRITE_IF_EXISTS_IN_OSS_REPO.has(rel) && existsSync(dstPath)) {
      continue;
    }
    mkdirSync(dirname(dstPath), { recursive: true });
    copyFileSync(srcPath, dstPath);
  }

  let trashedStaleEntries = 0;
  const existingTargetFiles = walkRelativeFiles(absTarget, preservedTopLevel);
  for (const rel of existingTargetFiles) {
    if (!sourceFileSet.has(rel)) {
      const stalePath = join(absTarget, rel);
      if (await moveToSystemTrash(stalePath)) {
        trashedStaleEntries++;
      }
    }
  }

  for (const emptyDir of collectEmptySubdirsBottomUp(absTarget, preservedTopLevel)) {
    if (await moveToSystemTrash(emptyDir)) {
      trashedStaleEntries++;
    }
  }

  const violations = auditExportPurity(absTarget);
  return {
    sourceDir: absSource,
    targetDir: absTarget,
    copiedFiles: sourceFiles.length,
    trashedStaleEntries,
    violations,
  };
}

function linkIfPresent(sourcePath: string, linkPath: string): void {
  if (!existsSync(sourcePath)) return;
  mkdirSync(dirname(linkPath), { recursive: true });
  const exists = (() => {
    try {
      lstatSync(linkPath);
      return true;
    } catch {
      return false;
    }
  })();
  if (!exists) {
    symlinkSync(realpathSync(sourcePath), linkPath, process.platform === "win32" ? "junction" : "dir");
  }
}

/**
 * Export `packages/loomer/` into an isolated temporary folder with ZERO Veloom files present,
 * run standalone `tsc --noEmit` + `node --import tsx --test tests/*.test.ts`, and dispose of
 * the temporary directory via `moveToSystemTrash`.
 */
export async function verifyLoomerStandalone(
  repoRoot: string,
  options?: { tempRoot?: string }
): Promise<StandaloneVerifyResult> {
  const sourceDir = join(repoRoot, "packages", "loomer");
  const baseTmp = options?.tempRoot ? resolve(options.tempRoot) : tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const verifyRoot = mkdtempSync(join(baseTmp, "loomer-verify-"));
  // Place exported package and sibling `node_modules/` under `verifyRoot` so
  // `node_modules/@loomer/core -> verifyDir` is never a self-referential directory cycle.
  const verifyDir = join(verifyRoot, "pkg");

  let synthesizedManifest = false;
  let synthesizedTsconfig = false;
  let exportedFiles = 0;
  let testFilesRun: string[] = [];

  try {
    const exported = await exportLoomerPackage(sourceDir, verifyDir);
    exportedFiles = exported.copiedFiles;
    if (exported.violations.length > 0) {
      return {
        status: "failed",
        exportedFiles,
        testFilesRun,
        synthesizedManifest,
        synthesizedTsconfig,
        violations: exported.violations,
        error: `Purity check failed with ${exported.violations.length} violation(s)`,
      };
    }

    // Bootstrap strictly isolated dependencies as sibling `verifyRoot/node_modules`:
    // ONLY zod + @types/node + @loomer/core -> verifyDir (ZERO @veloom/* or electron).
    const verifyNodeModules = join(verifyRoot, "node_modules");
    mkdirSync(verifyNodeModules, { recursive: true });
    linkIfPresent(join(repoRoot, "node_modules", "zod"), join(verifyNodeModules, "zod"));
    linkIfPresent(
      join(repoRoot, "node_modules", "@types", "node"),
      join(verifyNodeModules, "@types", "node")
    );

    const pkgJsonPath = join(verifyDir, "package.json");
    if (!existsSync(pkgJsonPath)) {
      synthesizedManifest = true;
      writeFileSync(
        pkgJsonPath,
        JSON.stringify(
          {
            name: "@loomer/core",
            version: "0.1.0",
            license: "Apache-2.0",
            type: "module",
            dependencies: { zod: "^4.0.0" },
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
    }
    linkIfPresent(verifyDir, join(verifyNodeModules, "@loomer", "core"));

    let tsconfigPath = join(verifyDir, "tsconfig.json");
    if (!existsSync(tsconfigPath)) {
      synthesizedTsconfig = true;
      tsconfigPath = join(verifyDir, "tsconfig.verify.json");
      writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2023",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              strict: true,
              skipLibCheck: true,
              noEmit: true,
              esModuleInterop: true,
              forceConsistentCasingInFileNames: true,
              lib: ["ES2023"],
              types: ["node"],
            },
            include: ["src/**/*.ts", "tests/**/*.ts"],
          },
          null,
          2
        ) + "\n",
        "utf8"
      );
    }

    const tscEntry = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    if (!existsSync(tscEntry)) {
      throw new Error(`TypeScript compiler not found at ${tscEntry}`);
    }
    execFileSync(process.execPath, [tscEntry, "--noEmit", "-p", tsconfigPath], {
      cwd: verifyDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const testsDir = join(verifyDir, "tests");
    const relTests = walkRelativeFiles(testsDir, EXCLUDED_EXPORT_NAMES).filter((f) => f.endsWith(".test.ts"));
    testFilesRun = relTests.map((f) => `tests/${f}`);

    if (testFilesRun.length === 0) {
      throw new Error("No standalone test files found under packages/loomer/tests/");
    }

    const tsxLoader = join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs");
    if (!existsSync(tsxLoader)) {
      throw new Error(`tsx ESM loader not found at ${tsxLoader}`);
    }
    execFileSync(process.execPath, ["--import", pathToFileURL(tsxLoader).href, "--test", ...testFilesRun], {
      cwd: verifyDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    return {
      status: "ok",
      exportedFiles,
      testFilesRun,
      synthesizedManifest,
      synthesizedTsconfig,
      violations: [],
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = [e.message, e.stdout, e.stderr].filter(Boolean).join("\n").trim();
    return {
      status: "failed",
      exportedFiles,
      testFilesRun,
      synthesizedManifest,
      synthesizedTsconfig,
      violations: [],
      error: detail || String(err),
    };
  } finally {
    await moveToSystemTrash(verifyRoot).catch(() => {});
  }
}

function parseCliArgs(argv: readonly string[]): {
  target?: string;
  verify: boolean;
  preserveOssExtras: boolean;
  tempRoot?: string;
} {
  let target: string | undefined;
  let verify = false;
  let preserveOssExtras = false;
  let tempRoot: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--verify") {
      verify = true;
    } else if (arg === "--preserve-oss-extras") {
      preserveOssExtras = true;
    } else if (arg === "--target") {
      target = argv[++i];
      if (!target) throw new Error("--target requires a directory path");
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg === "--temp-root") {
      tempRoot = argv[++i];
      if (!tempRoot) throw new Error("--temp-root requires a directory path");
    } else if (arg.startsWith("--temp-root=")) {
      tempRoot = arg.slice("--temp-root=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node --import tsx scripts/SyncLoomerOss.ts [--target <dir>] [--preserve-oss-extras] [--verify] [--temp-root <dir>]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { target, verify, preserveOssExtras, tempRoot };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.target && !args.verify) {
    console.error(
      "Usage: node --import tsx scripts/SyncLoomerOss.ts [--target <dir>] [--preserve-oss-extras] [--verify] [--temp-root <dir>]"
    );
    process.exitCode = 1;
  } else {
    let failed = false;
    if (args.target) {
      const exportResult = await exportLoomerPackage(join(repoRoot, "packages", "loomer"), args.target, {
        preserveOssExtras: args.preserveOssExtras,
      });
      console.log(JSON.stringify({ action: "export", ...exportResult }));
      if (exportResult.violations.length > 0) {
        failed = true;
      }
    }
    if (args.verify) {
      const verifyResult = await verifyLoomerStandalone(repoRoot, { tempRoot: args.tempRoot });
      console.log(JSON.stringify({ action: "verify", ...verifyResult }));
      if (verifyResult.status !== "ok") {
        failed = true;
      }
    }
    if (failed) {
      process.exitCode = 1;
    }
  }
}
