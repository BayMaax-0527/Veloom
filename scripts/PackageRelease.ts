import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  adapterEntry,
  BINARY_ASSET_RE,
  checkContent,
  desktopAssets,
  iconFile,
  macosBundlePlistProps,
  RUNTIME_VERIFICATION_MODULES,
  readValidatedElectronRuntimeVersion,
  requireFile,
  verifyRuntimeModuleResolution,
} from "./PackageDesktopAssets.js";
import {
  detectDefaultReleaseTarget,
  type ReleaseTarget,
  verifyReleaseReadiness,
} from "./VerifyReleaseEnv.js";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = realpathSync(resolve(dirname(scriptPath), ".."));
const RELEASE_BUNDLE_ID = "app.veloom.desktop";
const MACOS_ENTITLEMENTS_REL = "apps/desktop/build/entitlements.mac.plist";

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
  let explicitOutDir: string | null = null;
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
      explicitOutDir = resolve(repoRoot, argv[++i]!);
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  const outDir = explicitOutDir ?? resolve(repoRoot, "release", `${target}-${arch}`);
  return { target, arch, outDir, strict, dryRun };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function sanitizeDependencyManifest(rawJson: string): string {
  const pkg = JSON.parse(rawJson) as Record<string, unknown>;
  const allowedKeys = ["name", "version", "type", "main", "exports", "imports", "license", "bin"];
  const filtered = Object.fromEntries(allowedKeys.filter((k) => k in pkg).map((k) => [k, pkg[k]]));
  return `${JSON.stringify(filtered)}\n`;
}

function scanAssetsForCredentials(files: string[]): number {
  let scannedTextFiles = 0;
  for (const rel of files) {
    const src = requireFile(repoRoot, rel);
    if (BINARY_ASSET_RE.test(rel)) continue;
    const content = readFileSync(src, "utf8");
    checkContent(rel, content);
    scannedTextFiles += 1;
  }
  return scannedTextFiles;
}

const ASAR_INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;

interface AsarFileNode {
  size: number;
  offset?: string;
  unpacked?: boolean;
  executable?: boolean;
  integrity?: {
    algorithm: "SHA256";
    hash: string;
    blockSize: number;
    blocks: string[];
  };
}

interface AsarLinkNode {
  link: string;
}

interface AsarDirNode {
  files: Record<string, AsarDirNode | AsarFileNode | AsarLinkNode>;
}

/**
 * Determines which staged assets must live in `app.asar.unpacked/` on the OS filesystem
 * (native `.node`/`.dylib`/`.dll`/`.so` binaries, child-process worker entrypoints,
 * PDF.js CMap/standard font tables, bundled plugin manifests/skills, and icons).
 * Main process, preload, frontend UI, and pure-JS runtime packages stay packed inside
 * the SHA-256 integrity-verified `app.asar` archive.
 */
export function shouldUnpackFromAsar(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  if (/\.(?:node|dylib|dll|so)$/i.test(norm)) return true;
  if (norm.startsWith("node_modules/.bin/")) return true;
  if (norm.startsWith("node_modules/@agentclientprotocol/codex-acp/")) return true;
  if (norm.startsWith("node_modules/pdfjs-dist/cmaps/")) return true;
  if (norm.startsWith("node_modules/pdfjs-dist/standard_fonts/")) return true;
  if (norm.startsWith("dist/workspace-mcp/")) return true;
  if (norm.startsWith("plugins/")) return true;
  if (norm.startsWith("apps/desktop/assets/icons/")) return true;
  if (
    norm === "dist/desktop/CoreWorker.cjs" ||
    norm === "dist/desktop/CoreOfficeWorker.js" ||
    norm === "dist/desktop/BackupWorker.js" ||
    norm === "dist/desktop/SheetWorker.js" ||
    norm === "dist/desktop/speech-worker.cjs" ||
    norm === "dist/desktop/cua-proxy.js" ||
    norm === "dist/desktop/cua-observer.mjs" ||
    norm === "dist/desktop/CodexEphemeral.mjs"
  ) {
    return true;
  }
  return false;
}

function computeAsarFileIntegrity(data: Buffer): NonNullable<AsarFileNode["integrity"]> {
  const hash = createHash("sha256").update(data).digest("hex");
  const blocks: string[] = [];
  if (data.length === 0) {
    blocks.push(hash);
  } else {
    for (let offset = 0; offset < data.length; offset += ASAR_INTEGRITY_BLOCK_SIZE) {
      const slice = data.subarray(offset, Math.min(data.length, offset + ASAR_INTEGRITY_BLOCK_SIZE));
      blocks.push(createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash,
    blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

/**
 * Creates a spec-compliant Electron `.asar` archive (+ optional `.asar.unpacked/` directory)
 * using Chromium Pickle framing and SHA-256 per-file/block integrity metadata, returning the
 * exact SHA-256 header digest required by macOS `Info.plist` `ElectronAsarIntegrity`.
 */
export function createAsarArchive(
  sourceDir: string,
  asarPath: string,
  options?: { unpackPredicate?: (relPath: string) => boolean }
): { headerHash: string; packedFiles: number; unpackedFiles: number; totalPackedBytes: number } {
  const unpackPredicate = options?.unpackPredicate ?? shouldUnpackFromAsar;
  const realSourceDir = realpathSync(sourceDir);
  const unpackedRoot = `${asarPath}.unpacked`;
  const payloadChunks: Buffer[] = [];
  let payloadOffset = 0;
  let packedFiles = 0;
  let unpackedFiles = 0;

  function buildTree(currentDir: string, relDir: string): AsarDirNode {
    const files: Record<string, AsarDirNode | AsarFileNode | AsarLinkNode> = {};
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const abs = join(currentDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        const target = readlinkSync(abs);
        const linkRel = relative(realSourceDir, realpathSync(abs)).replaceAll("\\", "/");
        if (!linkRel || linkRel === ".." || linkRel.startsWith("../") || isAbsolute(linkRel)) {
          throw new Error(`ASAR symlink escapes archive root: ${rel} -> ${target}`);
        }
        if (unpackPredicate(rel)) {
          const dest = join(unpackedRoot, rel);
          mkdirSync(dirname(dest), { recursive: true });
          symlinkSync(target, dest);
          unpackedFiles += 1;
        }
        files[entry.name] = { link: linkRel };
      } else if (lst.isDirectory()) {
        files[entry.name] = buildTree(abs, rel);
      } else if (lst.isFile()) {
        const executable = (lst.mode & 0o111) !== 0;
        if (unpackPredicate(rel)) {
          const dest = join(unpackedRoot, rel);
          mkdirSync(dirname(dest), { recursive: true });
          cpSync(abs, dest);
          if (executable && process.platform !== "win32") chmodSync(dest, lst.mode & 0o777);
          files[entry.name] = {
            size: lst.size,
            unpacked: true,
            ...(executable ? { executable: true } : {}),
          };
          unpackedFiles += 1;
        } else {
          const data = readFileSync(abs);
          const node: AsarFileNode = {
            size: data.length,
            offset: String(payloadOffset),
            ...(executable ? { executable: true } : {}),
            integrity: computeAsarFileIntegrity(data),
          };
          payloadChunks.push(data);
          payloadOffset += data.length;
          files[entry.name] = node;
          packedFiles += 1;
        }
      }
    }
    return { files };
  }

  const rootTree = buildTree(sourceDir, "");
  const headerJson = JSON.stringify(rootTree);
  const headerBytes = Buffer.from(headerJson, "utf8");
  const headerHash = createHash("sha256").update(headerBytes).digest("hex");

  const padLen = (4 - (headerBytes.length % 4)) % 4;
  const alignedHeaderLen = headerBytes.length + padLen;
  const innerPayloadSize = 4 + alignedHeaderLen;
  const headerPickleSize = 4 + innerPayloadSize;

  const prefix = Buffer.alloc(16 + alignedHeaderLen);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerPickleSize, 4);
  prefix.writeUInt32LE(innerPayloadSize, 8);
  prefix.writeUInt32LE(headerBytes.length, 12);
  headerBytes.copy(prefix, 16);

  mkdirSync(dirname(asarPath), { recursive: true });
  writeFileSync(asarPath, Buffer.concat([prefix, ...payloadChunks]));

  return { headerHash, packedFiles, unpackedFiles, totalPackedBytes: payloadOffset };
}

/** Reads the Chromium Pickle JSON header and SHA-256 integrity hash from an `.asar` archive. */
export function readAsarHeaderAndIntegrity(asarPath: string): {
  headerJson: string;
  headerHash: string;
  header: AsarDirNode;
} {
  const buf = readFileSync(asarPath);
  if (buf.length < 16) throw new Error(`Invalid ASAR archive (truncated header): ${asarPath}`);
  const strLen = buf.readUInt32LE(12);
  if (16 + strLen > buf.length) throw new Error(`Invalid ASAR archive (corrupt header length): ${asarPath}`);
  const headerBytes = buf.subarray(16, 16 + strLen);
  const headerJson = headerBytes.toString("utf8");
  const headerHash = createHash("sha256").update(headerBytes).digest("hex");
  return { headerJson, headerHash, header: JSON.parse(headerJson) as AsarDirNode };
}

/**
 * Generates minimal least-privilege macOS Hardened Runtime entitlements per Electron Helper app:
 * - Never grants TCC entitlements (`audio-input`, `calendars`) to helper processes.
 * - Never grants `allow-unsigned-executable-memory`.
 * - Isolates `disable-library-validation` strictly to `Helper (Plugin).app`.
 */
export function buildMacosHelperEntitlementsPlist(helperBundleName: string): string {
  const isPluginHelper = /\(Plugin\)\.app$/i.test(helperBundleName);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>com.apple.security.cs.allow-jit</key>",
    "  <true/>",
    "  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    "  <false/>",
    "  <key>com.apple.security.cs.disable-library-validation</key>",
    isPluginHelper ? "  <true/>" : "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function customizeMacosBundleMetadata(appBundle: string, version: string, asarIntegrityHash: string): void {
  const contentsDir = join(appBundle, "Contents");
  const resourcesDir = join(contentsDir, "Resources");
  cpSync(requireFile(repoRoot, iconFile), join(resourcesDir, "Veloom.icns"));

  if (process.platform !== "darwin") return;
  const plistPath = join(contentsDir, "Info.plist");
  const original = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8" })
  ) as Record<string, unknown>;
  original.ElectronAsarIntegrity = {
    "Resources/app.asar": {
      algorithm: "SHA256",
      hash: asarIntegrityHash,
    },
  };
  const props = macosBundlePlistProps({
    bundleName: "Veloom",
    displayName: "Veloom",
    bundleId: RELEASE_BUNDLE_ID,
    executableName: String(original.CFBundleExecutable || "Electron"),
    version,
  });
  const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
    input: JSON.stringify({ ...original, ...props }),
  });
  writeFileSync(plistPath, xml);
}

function writeAppPayload(appDir: string, version: string, files: string[], target: ReleaseTarget): void {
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
    if (BINARY_ASSET_RE.test(rel)) {
      cpSync(src, dest);
    } else {
      let content = readFileSync(src, "utf8");
      checkContent(rel, content);
      if (rel.startsWith("node_modules/") && rel.endsWith("/package.json")) {
        content = sanitizeDependencyManifest(content);
      }
      writeFileSync(dest, content, "utf8");
      if (rel === adapterEntry && target !== "windows") {
        chmodSync(dest, 0o755);
      }
    }
  }

  const binDir = join(appDir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const targetAdapter = join(appDir, adapterEntry);
  if (target === "windows") {
    const relAdapter = relative(binDir, targetAdapter).replaceAll("/", "\\");
    // Prefer bundled Electron with ELECTRON_RUN_AS_NODE=1 so end-user machines do not need global node.exe
    const cmdScript = [
      "@ECHO off",
      "SETLOCAL",
      'SET "ELECTRON_RUN_AS_NODE=1"',
      'IF EXIST "%~dp0..\\..\\..\\..\\electron.exe" (',
      `  "%~dp0..\\..\\..\\..\\electron.exe" "%~dp0\\${relAdapter}" %*`,
      ") ELSE (",
      `  node "%~dp0\\${relAdapter}" %*`,
      ")",
      "",
    ].join("\r\n");
    writeFileSync(join(binDir, "codex-acp.cmd"), cmdScript, "utf8");
  } else {
    const linkPath = join(binDir, "codex-acp");
    if (!existsSync(linkPath)) {
      symlinkSync(relative(binDir, targetAdapter), linkPath);
    }
  }
}

function codesignMacTarget(
  targetPath: string,
  identity: string,
  entitlementsPath?: string,
  hardenedRuntime = false
): void {
  const args = ["--force"];
  if (hardenedRuntime) {
    args.push("--options", "runtime", "--timestamp");
  } else {
    args.push("--timestamp=none");
  }
  if (entitlementsPath) {
    args.push("--entitlements", entitlementsPath);
  }
  args.push("--sign", identity, targetPath);
  execFileSync("/usr/bin/codesign", args, { stdio: "pipe" });
}

async function signMacosBundleInnerToOuter(
  appBundle: string,
  unpackedDir: string,
  identity: string,
  entitlementsPath: string,
  scratchDir: string
): Promise<void> {
  const hardened = identity !== "-";
  // 1. Sign all native .node / .dylib binaries inside app.asar.unpacked first
  if (existsSync(unpackedDir)) {
    for (const file of walkFiles(unpackedDir)) {
      if (/\.(?:node|dylib)$/i.test(file)) {
        codesignMacTarget(file, identity, undefined, hardened);
      }
    }
  }
  // 2. Sign frameworks and helper apps inside Contents/Frameworks from innermost binaries outward
  const helperPlistDir = join(scratchDir, ".veloom-helper-entitlements");
  try {
    const frameworksDir = join(appBundle, "Contents", "Frameworks");
    if (existsSync(frameworksDir)) {
      const entries = readdirSync(frameworksDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        const full = join(frameworksDir, entry.name);
        if (entry.name.endsWith(".framework")) {
          for (const inner of walkFiles(full)) {
            if (
              /\.(?:dylib|so)$/i.test(inner) ||
              /\/(?:ShipIt|chrome_crashpad_handler|app_shim_loader)$/.test(inner)
            ) {
              codesignMacTarget(inner, identity, undefined, hardened);
            }
          }
          codesignMacTarget(full, identity, undefined, hardened);
        } else if (entry.name.endsWith(".app")) {
          let helperEntitlementsPath: string | undefined;
          if (hardened) {
            mkdirSync(helperPlistDir, { recursive: true });
            const safeSlug = entry.name.replace(/[^A-Za-z0-9._-]+/g, "_");
            helperEntitlementsPath = join(helperPlistDir, `${safeSlug}.entitlements.plist`);
            writeFileSync(helperEntitlementsPath, buildMacosHelperEntitlementsPlist(entry.name), "utf8");
          }
          codesignMacTarget(full, identity, helperEntitlementsPath, hardened);
        }
      }
    }
    // 3. Sign outer app bundle with main Hardened Runtime entitlements and verify
    codesignMacTarget(appBundle, identity, hardened ? entitlementsPath : undefined, hardened);
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle], { stdio: "pipe" });
  } finally {
    if (existsSync(helperPlistDir)) {
      await moveToSystemTrash(helperPlistDir).catch(() => {});
    }
  }
}

async function notarizeMacosBundle(appBundle: string, outDir: string): Promise<boolean> {
  const hasApiKey = Boolean(
    process.env.APPLE_API_KEY?.trim() &&
      process.env.APPLE_API_KEY_ID?.trim() &&
      process.env.APPLE_API_ISSUER?.trim()
  );
  const hasAppleId = Boolean(
    process.env.APPLE_ID?.trim() &&
      process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim() &&
      process.env.APPLE_TEAM_ID?.trim()
  );
  if (!hasApiKey && !hasAppleId) return false;

  const zipPath = join(outDir, "Veloom-notarize-upload.zip");
  if (existsSync(zipPath)) await moveToSystemTrash(zipPath);
  try {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", appBundle, zipPath], { stdio: "pipe" });
    const submitArgs = ["notarytool", "submit", zipPath, "--wait"];
    if (hasApiKey) {
      submitArgs.push(
        "--key",
        process.env.APPLE_API_KEY!.trim(),
        "--key-id",
        process.env.APPLE_API_KEY_ID!.trim(),
        "--issuer",
        process.env.APPLE_API_ISSUER!.trim()
      );
    } else {
      submitArgs.push(
        "--apple-id",
        process.env.APPLE_ID!.trim(),
        "--password",
        process.env.APPLE_APP_SPECIFIC_PASSWORD!.trim(),
        "--team-id",
        process.env.APPLE_TEAM_ID!.trim()
      );
    }
    execFileSync("/usr/bin/xcrun", submitArgs, { stdio: "pipe", timeout: 1_200_000 });
    execFileSync("/usr/bin/xcrun", ["stapler", "staple", appBundle], { stdio: "pipe" });
    return true;
  } finally {
    if (existsSync(zipPath)) await moveToSystemTrash(zipPath).catch(() => {});
  }
}

export const DEFAULT_WINDOWS_TIMESTAMP_URL = "https://timestamp.digicert.com";

export function resolveWindowsTimestampUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.WIN_TIMESTAMP_URL?.trim() || DEFAULT_WINDOWS_TIMESTAMP_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid WIN_TIMESTAMP_URL: ${raw}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Windows timestamp server must use https:// (got ${parsed.protocol})`);
  }
  return parsed.href;
}

export function collectWindowsSignTargets(stageDir: string): string[] {
  return walkFiles(stageDir).filter((file) => /\.(?:exe|dll|node)$/i.test(file));
}

export function buildWindowsSignArgs(
  thumbprint: string,
  timestampUrl: string,
  targetFiles: readonly string[]
): string[] {
  if (!/^[0-9a-f]{40}$/i.test(thumbprint)) {
    throw new Error("Invalid Windows certificate SHA-1 thumbprint");
  }
  return ["sign", "/fd", "SHA256", "/tr", timestampUrl, "/td", "SHA256", "/sha1", thumbprint, ...targetFiles];
}

function importTemporaryWindowsCert(pfxPath: string, password: string): string {
  // Pass PFX path and password strictly via child env vars (never argv) to avoid process-list leakage.
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$sec = ConvertTo-SecureString -String $env:VELOOM_SIGN_PW -AsPlainText -Force",
    "$cert = Import-PfxCertificate -FilePath $env:VELOOM_SIGN_PFX -CertStoreLocation 'Cert:\\CurrentUser\\My' -Password $sec",
    "Write-Output $cert.Thumbprint",
  ].join("; ");
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], {
    input: `${psScript}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, VELOOM_SIGN_PFX: pfxPath, VELOOM_SIGN_PW: password },
  });
  const thumbprint = out.trim().split(/\r?\n/).pop()?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/i.test(thumbprint)) {
    throw new Error("Failed to import Windows signing certificate into ephemeral user store");
  }
  return thumbprint;
}

function removeTemporaryWindowsCert(thumbprint: string): void {
  if (!/^[0-9a-f]{40}$/i.test(thumbprint)) return;
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], {
      input:
        "$ErrorActionPreference = 'SilentlyContinue'; Remove-Item -LiteralPath ('Cert:\\CurrentUser\\My\\' + $env:VELOOM_SIGN_THUMB) -Force\n",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, VELOOM_SIGN_THUMB: thumbprint },
    });
  } catch {
    // best-effort cleanup of ephemeral cert store entry
  }
}

async function signWindowsStage(stageDir: string, strict: boolean): Promise<string> {
  const exePath = join(stageDir, "electron.exe");
  const pfxRaw = process.env.WIN_CSC_LINK?.trim() || process.env.CSC_LINK?.trim();
  const pw = process.env.WIN_CSC_KEY_PASSWORD?.trim() || process.env.CSC_KEY_PASSWORD?.trim();
  if (!pfxRaw || !pw) {
    if (strict) {
      throw new Error("Strict Windows signing requires WIN_CSC_LINK/CSC_LINK and password");
    }
    return "unsigned";
  }
  if (process.platform !== "win32" || !existsSync(exePath)) {
    if (strict) throw new Error("Windows Authenticode signing requires running on win32 with electron.exe");
    return "unsigned";
  }
  const timestampUrl = resolveWindowsTimestampUrl(process.env);
  const signTargets = collectWindowsSignTargets(stageDir);
  if (signTargets.length === 0) {
    throw new Error("No Windows binaries (.exe/.dll/.node) found to sign");
  }
  let pfxPath = pfxRaw;
  let tempPfxPath: string | null = null;
  if (!existsSync(pfxPath)) {
    tempPfxPath = join(dirname(stageDir), `.veloom-win-sign-${process.pid}.pfx`);
    writeFileSync(tempPfxPath, Buffer.from(pfxRaw, "base64"), { mode: 0o600 });
    pfxPath = tempPfxPath;
  }
  let thumbprint = "";
  try {
    thumbprint = importTemporaryWindowsCert(pfxPath, pw);
    const batchSize = 32;
    for (let i = 0; i < signTargets.length; i += batchSize) {
      const batch = signTargets.slice(i, i + batchSize);
      execFileSync("signtool.exe", buildWindowsSignArgs(thumbprint, timestampUrl, batch), { stdio: "pipe" });
    }
    return "authenticode";
  } finally {
    if (thumbprint) removeTemporaryWindowsCert(thumbprint);
    if (tempPfxPath && existsSync(tempPfxPath)) {
      await moveToSystemTrash(tempPfxPath).catch(() => {});
    }
  }
}

function signLinuxChecksums(checksumFile: string): string {
  const gpgKey = process.env.GPG_SIGNING_KEY?.trim();
  if (!gpgKey) return "unsigned";
  execFileSync(
    "gpg",
    ["--batch", "--yes", "--armor", "--local-user", gpgKey, "--detach-sign", checksumFile],
    { stdio: "pipe" }
  );
  return "gpg-detached";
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
  const electronRuntimeVersion = readValidatedElectronRuntimeVersion(repoRoot);
  const plan = await desktopAssets(repoRoot);
  const entitlementsPath = resolve(repoRoot, MACOS_ENTITLEMENTS_REL);
  const entitlementsPresent = existsSync(entitlementsPath);
  const pdfjsCmapsCount = plan.files.filter((f) => f.startsWith("node_modules/pdfjs-dist/cmaps/")).length;
  const pdfjsStandardFontsCount = plan.files.filter((f) =>
    f.startsWith("node_modules/pdfjs-dist/standard_fonts/")
  ).length;
  const hasWinIcons = plan.files.includes("apps/desktop/assets/icons/icon.ico");
  const hasCrossPlatformTrayIcons =
    plan.files.includes("apps/desktop/assets/icons/tray-white.png") &&
    plan.files.includes("apps/desktop/assets/icons/tray-dark.png");

  if (pdfjsCmapsCount === 0 || pdfjsStandardFontsCount === 0) {
    throw new Error("Packaged asset plan is missing pdfjs-dist cmaps or standard_fonts");
  }
  if (!hasWinIcons || !hasCrossPlatformTrayIcons) {
    throw new Error("Packaged asset plan is missing Windows .ico or cross-platform tray icons");
  }
  if (opts.target === "macos" && !entitlementsPresent) {
    throw new Error(`Missing required macOS entitlements file: ${MACOS_ENTITLEMENTS_REL}`);
  }

  const plistProps = macosBundlePlistProps({
    bundleName: "Veloom",
    displayName: "Veloom",
    bundleId: RELEASE_BUNDLE_ID,
    executableName: "Electron",
    version,
  });
  const plistPrivacyKeysVerified = Boolean(
    plistProps.NSCalendarsUsageDescription &&
      plistProps.NSCalendarsFullAccessUsageDescription &&
      plistProps.NSCalendarsWriteOnlyAccessUsageDescription &&
      plistProps.NSMicrophoneUsageDescription &&
      plistProps.CFBundleIconFile === "Veloom.icns"
  );
  if (!plistPrivacyKeysVerified) {
    throw new Error("macOS Info.plist privacy usage descriptions are incomplete");
  }

  if (opts.dryRun) {
    const secretScanFiles = scanAssetsForCredentials(plan.files);
    verifyRuntimeModuleResolution(repoRoot);
    return {
      status: "ok" as const,
      dryRun: true as const,
      target: opts.target,
      arch: opts.arch,
      version,
      electronRuntimeVersion,
      electronLockMatched: true,
      assets: plan.files.length,
      packages: plan.packages,
      uiAssets: plan.ui,
      pdfjsCmapsCount,
      pdfjsStandardFontsCount,
      entitlementsPresent,
      asarIntegrityEnabled: true,
      secretScanFiles,
      secretScanPassed: true,
      runtimeModulesVerified: RUNTIME_VERIFICATION_MODULES.length,
      plistPrivacyKeysVerified,
      signedReady: preflight.signedReady,
      notarizationReady: preflight.notarizationReady,
    };
  }

  const expectedHostPlatform =
    opts.target === "macos" ? "darwin" : opts.target === "windows" ? "win32" : "linux";
  if (process.platform !== expectedHostPlatform && process.env.VELOOM_ALLOW_CROSS_STAGE !== "1") {
    throw new Error(
      `Cannot stage ${opts.target} Electron bundle on ${process.platform} host (expected ${expectedHostPlatform})`
    );
  }

  const electronDist = join(repoRoot, "node_modules", "electron", "dist");
  if (!existsSync(electronDist)) {
    throw new Error(`Missing Electron runtime at ${electronDist}`);
  }

  mkdirSync(opts.outDir, { recursive: true });
  const stageDir = join(opts.outDir, `Veloom-${version}-${opts.target}-${opts.arch}`);
  if (existsSync(stageDir)) {
    await moveToSystemTrash(stageDir);
  }
  mkdirSync(stageDir, { recursive: true });

  let signedMode = "unsigned";
  let notarized = false;
  let asarHeaderHash = "";

  const tempPayloadDir = join(opts.outDir, `.veloom-asar-stage-${process.pid}`);
  if (existsSync(tempPayloadDir)) await moveToSystemTrash(tempPayloadDir);

  try {
    writeAppPayload(tempPayloadDir, version, plan.files, opts.target);
    const targetMatchesHost =
      (opts.target === "macos" && process.platform === "darwin") ||
      (opts.target === "windows" && process.platform === "win32") ||
      (opts.target === "linux" && process.platform === "linux");
    if (targetMatchesHost && opts.arch === process.arch) {
      verifyRuntimeModuleResolution(tempPayloadDir);
    }

    if (opts.target === "macos") {
      const appBundle = join(stageDir, "Veloom.app");
      cpSync(join(electronDist, "Electron.app"), appBundle, { recursive: true, verbatimSymlinks: true });
      const resourcesDir = join(appBundle, "Contents", "Resources");
      const defaultAsar = join(resourcesDir, "default_app.asar");
      if (existsSync(defaultAsar)) await moveToSystemTrash(defaultAsar);
      const asarPath = join(resourcesDir, "app.asar");
      const asarResult = createAsarArchive(tempPayloadDir, asarPath);
      asarHeaderHash = asarResult.headerHash;
      customizeMacosBundleMetadata(appBundle, version, asarHeaderHash);

      const identity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "";
      if (!identity && opts.strict) {
        throw new Error(
          "Strict macOS release signing requires APPLE_SIGNING_IDENTITY (refusing silent ad-hoc '-' fallback)"
        );
      }
      const effectiveIdentity = identity || "-";
      signedMode = effectiveIdentity === "-" ? "ad-hoc" : "developer-id";
      if (process.platform === "darwin") {
        await signMacosBundleInnerToOuter(
          appBundle,
          `${asarPath}.unpacked`,
          effectiveIdentity,
          entitlementsPath,
          opts.outDir
        );
        if (effectiveIdentity !== "-") {
          notarized = await notarizeMacosBundle(appBundle, opts.outDir);
          if (opts.strict && !notarized) {
            throw new Error("Strict macOS release requires notarization to succeed");
          }
        }
      }
    } else {
      cpSync(electronDist, stageDir, { recursive: true, verbatimSymlinks: true });
      const resourcesDir = join(stageDir, "resources");
      const defaultAsar = join(resourcesDir, "default_app.asar");
      if (existsSync(defaultAsar)) await moveToSystemTrash(defaultAsar);
      const asarPath = join(resourcesDir, "app.asar");
      const asarResult = createAsarArchive(tempPayloadDir, asarPath);
      asarHeaderHash = asarResult.headerHash;
      if (opts.target === "windows") {
        signedMode = await signWindowsStage(stageDir, opts.strict);
      }
    }
  } finally {
    if (existsSync(tempPayloadDir)) {
      await moveToSystemTrash(tempPayloadDir).catch(() => {});
    }
  }

  const checksumDir = join(opts.outDir, "checksums");
  mkdirSync(checksumDir, { recursive: true });
  const stagedFiles = walkFiles(stageDir);
  const checksumLines = stagedFiles.map(
    (file) => `${sha256File(file)}  ${relative(opts.outDir, file).replaceAll("\\", "/")}`
  );
  const checksumFile = join(checksumDir, `sha256-${opts.target}-${opts.arch}.txt`);
  writeFileSync(checksumFile, `${checksumLines.join("\n")}\n`, "utf8");
  if (opts.target === "linux") {
    signedMode = signLinuxChecksums(checksumFile);
  }

  const manifestFile = join(opts.outDir, `manifest-${opts.target}-${opts.arch}.json`);
  const summary = {
    status: "ok" as const,
    dryRun: false as const,
    target: opts.target,
    arch: opts.arch,
    version,
    electronVersion: preflight.electronVersion,
    electronRuntimeVersion,
    signedMode,
    notarized,
    notarizationReady: preflight.notarizationReady,
    asarHeaderHash,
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
