import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkContent, desktopAssets, requireFile } from "./PackageDesktopAssets.js";
import { detectDefaultReleaseTarget, type ReleaseTarget, verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");

export interface PackageReleaseOptions {
  target: ReleaseTarget;
  arch: string;
  outDir: string;
  strict: boolean;
  dryRun: boolean;
}

export function parsePackageReleaseArgs(argv: string[]): PackageReleaseOptions {
  let target: ReleaseTarget = detectDefaultReleaseTarget();
  let arch: string = process.arch;
  let outDir = resolve(repoRoot, "release", `${target}-${arch}`);
  let strict = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "macos" && val !== "windows" && val !== "linux") {
        throw new Error(`Unsupported --target value: ${val}`);
      }
      target = val;
    } else if (arg === "--arch" && argv[i + 1]) {
      arch = argv[++i]!;
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(repoRoot, argv[++i]!);
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  return { target, arch, outDir, strict, dryRun };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function writeAppPayload(appDir: string, version: string, files: string[]): void {
  mkdirSync(appDir, { recursive: true });
  const manifest = {
    name: "veloom",
    productName: "Veloom",
    private: true,
    version,
    type: "module",
    main: "dist/desktop/main.js",
  };
  writeFileSync(join(appDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  for (const rel of files) {
    const src = requireFile(repoRoot, rel);
    const dest = join(appDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (/\.(?:icns|png|ico|node|wasm|bin|pak|dat|dylib|dll|so)$/i.test(rel)) {
      cpSync(src, dest);
    } else {
      const content = readFileSync(src, "utf8");
      checkContent(rel, content);
      writeFileSync(dest, content, "utf8");
    }
  }
}

export async function packageRelease(opts: PackageReleaseOptions) {
  const preflight = verifyReleaseReadiness({
    repoRoot,
    target: opts.target,
    strict: opts.strict,
  });
  if (preflight.status === "failed") {
    throw new Error(`Release preflight failed:\n${preflight.errors.join("\n")}`);
  }

  const version = preflight.version!;
  const plan = await desktopAssets(repoRoot);
  if (opts.dryRun) {
    return {
      status: "ok",
      dryRun: true,
      target: opts.target,
      arch: opts.arch,
      version,
      assets: plan.files.length,
      signedReady: preflight.signedReady,
      notarizationReady: preflight.notarizationReady,
    };
  }

  const electronDist = join(repoRoot, "node_modules", "electron", "dist");
  if (!existsSync(electronDist)) {
    throw new Error(`Missing Electron runtime at ${electronDist}`);
  }

  mkdirSync(opts.outDir, { recursive: true });
  const stageDir = join(opts.outDir, `Veloom-${version}-${opts.target}-${opts.arch}`);
  mkdirSync(stageDir, { recursive: true });

  let appDir: string;
  let signedMode = "unsigned";

  if (opts.target === "macos") {
    const appBundle = join(stageDir, "Veloom.app");
    cpSync(join(electronDist, "Electron.app"), appBundle, { recursive: true, verbatimSymlinks: true });
    appDir = join(appBundle, "Contents", "Resources", "app");
    writeAppPayload(appDir, version, plan.files);

    const identity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "-";
    signedMode = identity === "-" ? "ad-hoc" : "developer-id";
    if (process.platform === "darwin") {
      const signArgs =
        identity === "-"
          ? ["--force", "--deep", "--timestamp=none", "--sign", "-", appBundle]
          : ["--force", "--deep", "--options", "runtime", "--timestamp", "--sign", identity, appBundle];
      execFileSync("/usr/bin/codesign", signArgs, { stdio: "pipe" });
    }
  } else {
    cpSync(electronDist, stageDir, { recursive: true, verbatimSymlinks: true });
    appDir = join(stageDir, "resources", "app");
    writeAppPayload(appDir, version, plan.files);
  }

  const checksumDir = join(opts.outDir, "checksums");
  mkdirSync(checksumDir, { recursive: true });
  const stagedFiles = walkFiles(stageDir);
  const checksumLines = stagedFiles
    .slice(0, 5000)
    .map((file) => `${sha256File(file)}  ${relative(opts.outDir, file).replaceAll("\\", "/")}`);
  const checksumFile = join(checksumDir, `sha256-${opts.target}-${opts.arch}.txt`);
  writeFileSync(checksumFile, `${checksumLines.join("\n")}\n`, "utf8");

  const manifestFile = join(opts.outDir, `manifest-${opts.target}-${opts.arch}.json`);
  const summary = {
    status: "ok",
    target: opts.target,
    arch: opts.arch,
    version,
    electronVersion: preflight.electronVersion,
    signedMode,
    notarizationReady: preflight.notarizationReady,
    stageDir,
    checksumFile,
    stagedFileCount: stagedFiles.length,
    totalBytes: stagedFiles.reduce((acc, f) => acc + statSync(f).size, 0),
  };
  writeFileSync(manifestFile, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const opts = parsePackageReleaseArgs(process.argv.slice(2));
  packageRelease(opts)
    .then((summary) => {
      console.log(JSON.stringify(summary));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
