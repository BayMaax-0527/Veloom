import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnvPath } from "../packages/shared/src/WinFsHelpers.js";

const SECRET_WIPE_CHUNK_BYTES = 64 * 1024;
const MAX_OVERWRITE_BYTES = 64 * 1024 * 1024;

/** Creates an isolated `0o700` ephemeral signing directory inside OS `tmpdir()`, never under `release/`. */
export function createEphemeralSigningDir(prefix = "veloom-sign-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
  return dir;
}

function overwriteRegularFileWithPattern(filePath: string, size: number): void {
  if (size <= 0 || size > MAX_OVERWRITE_BYTES) return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // proceed to open directly if chmod is unsupported on host filesystem
  }
  const fd = openSync(filePath, "r+");
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      let remaining = size;
      let offset = 0;
      const zeros = pass === 1 ? Buffer.alloc(Math.min(SECRET_WIPE_CHUNK_BYTES, size), 0) : null;
      while (remaining > 0) {
        const len = Math.min(SECRET_WIPE_CHUNK_BYTES, remaining);
        const chunk = zeros ? zeros.subarray(0, len) : randomBytes(len);
        writeSync(fd, chunk, 0, len, offset);
        offset += len;
        remaining -= len;
      }
      fsyncSync(fd);
    }
  } finally {
    closeSync(fd);
  }
}

function overwriteFilesRecursively(targetPath: string): void {
  const lst = lstatSync(targetPath);
  if (lst.isSymbolicLink()) return;
  if (lst.isFile()) {
    overwriteRegularFileWithPattern(targetPath, lst.size);
    return;
  }
  if (lst.isDirectory()) {
    for (const entry of readdirSync(targetPath)) {
      overwriteFilesRecursively(join(targetPath, entry));
    }
  }
}

/**
 * Overwrites ephemeral signing key material (`.p12`, `.p8`, `.pfx`, GPG secret keyrings)
 * with random bytes then zeros (+ fsync) before permanently removing it.
 * Never moves private signing keys into OS Trash / Recycle Bin.
 */
export function securelyWipeAndRemovePath(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  overwriteFilesRecursively(targetPath);
  // iron-rule-3-allow: secret-wipe
  rmSync(targetPath, { recursive: true, force: true });
}

export const DEFAULT_WINDOWS_TIMESTAMP_URL = "https://timestamp.digicert.com";
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]+-----/;
const PGP_PRIVATE_HEADER_RE = /-----BEGIN PGP PRIVATE KEY BLOCK-----/;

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

export function codesignMacTarget(
  targetPath: string,
  identity: string,
  entitlementsPath?: string,
  hardenedRuntime = false,
  keychainPath?: string
): void {
  const args = ["--force"];
  if (hardenedRuntime) {
    args.push("--options", "runtime", "--timestamp");
  } else {
    args.push("--timestamp=none");
  }
  if (keychainPath) {
    args.push("--keychain", keychainPath);
  }
  if (entitlementsPath) {
    args.push("--entitlements", entitlementsPath);
  }
  args.push("--sign", identity, targetPath);
  execFileSync("/usr/bin/codesign", args, { stdio: "pipe" });
}

function listUserMacosKeychains(): string[] {
  try {
    const raw = execFileSync("/usr/bin/security", ["list-keychains", "-d", "user"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * When `CSC_LINK` is configured on macOS (base64 `.p12` payload or existing `.p12` file path),
 * imports the certificate into an ephemeral keychain, executes `fn(keychainPath)`, and always
 * restores user keychain search paths and removes the temporary keychain in `finally`.
 */
export async function withTemporaryMacosKeychain<T>(
  _ignoredScratchDir: string | undefined,
  fn: (keychainPath?: string) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env
): Promise<T> {
  const cscLink = env.CSC_LINK?.trim();
  if (process.platform !== "darwin" || !cscLink) {
    return fn(undefined);
  }
  const cscPassword = env.CSC_KEY_PASSWORD ?? "";
  // Always isolate ephemeral signing material inside OS tmpdir(), never inside release/ outDir.
  const tempDir = createEphemeralSigningDir("veloom-sign-");
  const keychainPath = join(tempDir, "veloom-signing.keychain-db");
  const keychainPassword = randomBytes(24).toString("hex");
  const previousKeychains = listUserMacosKeychains();
  let keychainCreated = false;
  let searchListUpdated = false;
  let result!: T;
  let bodyError: unknown = null;
  let hasBodyError = false;
  const cleanupErrors: unknown[] = [];

  try {
    let p12Path = cscLink;
    if (!existsSync(p12Path)) {
      p12Path = join(tempDir, "signing-identity.p12");
      writeFileSync(p12Path, Buffer.from(cscLink, "base64"), { mode: 0o600 });
    }
    // macOS /usr/bin/security exposes no env/stdin flag for non-interactive CI keychains;
    // keychain/import passwords are scoped strictly to this ephemeral temp keychain.
    execFileSync("/usr/bin/security", ["create-keychain", "-p", keychainPassword, keychainPath], {
      stdio: "pipe",
    });
    keychainCreated = true;
    execFileSync("/usr/bin/security", ["set-keychain-settings", "-lut", "21600", keychainPath], {
      stdio: "pipe",
    });
    execFileSync("/usr/bin/security", ["unlock-keychain", "-p", keychainPassword, keychainPath], {
      stdio: "pipe",
    });
    execFileSync(
      "/usr/bin/security",
      [
        "import",
        p12Path,
        "-k",
        keychainPath,
        "-P",
        cscPassword,
        "-T",
        "/usr/bin/codesign",
        "-T",
        "/usr/bin/security",
      ],
      { stdio: "pipe" }
    );
    execFileSync(
      "/usr/bin/security",
      [
        "set-key-partition-list",
        "-S",
        "apple-tool:,apple:,codesign:",
        "-s",
        "-k",
        keychainPassword,
        keychainPath,
      ],
      { stdio: "pipe" }
    );
    const nextSearchList = Array.from(new Set([keychainPath, ...previousKeychains]));
    execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...nextSearchList], {
      stdio: "pipe",
    });
    searchListUpdated = true;
    result = await fn(keychainPath);
  } catch (err) {
    hasBodyError = true;
    bodyError = err;
  } finally {
    if (searchListUpdated && previousKeychains.length > 0) {
      try {
        execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...previousKeychains], {
          stdio: "pipe",
        });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (keychainCreated) {
      try {
        execFileSync("/usr/bin/security", ["delete-keychain", keychainPath], { stdio: "pipe" });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    try {
      securelyWipeAndRemovePath(tempDir);
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  if (cleanupErrors.length > 0) {
    const detail = cleanupErrors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ");
    if (!hasBodyError) {
      throw new Error(`Failed to wipe ephemeral macOS signing keychain/material: ${detail}`);
    }
    console.error(`Failed to wipe ephemeral macOS signing keychain/material: ${detail}`);
  }
  if (hasBodyError) throw bodyError;
  return result;
}

/**
 * Resolves `APPLE_API_KEY` into a readable `.p8` file path. If the value already points to an
 * existing file on disk, returns it directly; otherwise materializes PEM or base64-encoded PEM
 * content into a `0o600` temp file under an isolated OS `tmpdir()` directory (caller MUST call
 * `securelyWipeAndRemovePath(tempDir)` in `finally`).
 */
export function materializeAppleApiKeyFile(
  rawKey: string,
  _ignoredScratchDir?: string
): { keyPath: string; tempDir: string | null } {
  const trimmed = rawKey.trim();
  if (existsSync(trimmed)) {
    return { keyPath: trimmed, tempDir: null };
  }
  const unescaped =
    trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
  let pemContent = unescaped;
  if (!PEM_HEADER_RE.test(unescaped)) {
    const decoded = Buffer.from(trimmed.replace(/\s+/g, ""), "base64").toString("utf8");
    if (PEM_HEADER_RE.test(decoded)) {
      pemContent = decoded;
    }
  }
  const tempDir = createEphemeralSigningDir("veloom-sign-");
  const keyPath = join(tempDir, "AuthKey.p8");
  writeFileSync(keyPath, pemContent.endsWith("\n") ? pemContent : `${pemContent}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return { keyPath, tempDir };
}

export async function notarizeMacosBundle(appBundle: string, _ignoredOutDir?: string): Promise<boolean> {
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

  const tempWorkDir = createEphemeralSigningDir("veloom-sign-");
  const zipPath = join(tempWorkDir, "Veloom-notarize-upload.zip");
  let tempKeyDir: string | null = null;
  let bodyError: unknown = null;
  let hasBodyError = false;
  const cleanupErrors: unknown[] = [];
  try {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", appBundle, zipPath], { stdio: "pipe" });
    const submitArgs = ["notarytool", "submit", zipPath, "--wait"];
    if (hasApiKey) {
      const materialized = materializeAppleApiKeyFile(process.env.APPLE_API_KEY!.trim());
      tempKeyDir = materialized.tempDir;
      submitArgs.push(
        "--key",
        materialized.keyPath,
        "--key-id",
        process.env.APPLE_API_KEY_ID!.trim(),
        "--issuer",
        process.env.APPLE_API_ISSUER!.trim()
      );
    } else {
      // OS CLI constraint: xcrun notarytool has no env/stdin flag for Apple ID fallback;
      // prefer App Store Connect API Key (--key) in CI to avoid CLI password argv entirely.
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
  } catch (err) {
    hasBodyError = true;
    bodyError = err;
  } finally {
    if (tempKeyDir) {
      try {
        securelyWipeAndRemovePath(tempKeyDir);
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    try {
      securelyWipeAndRemovePath(tempWorkDir);
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  if (cleanupErrors.length > 0) {
    const detail = cleanupErrors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ");
    if (!hasBodyError) {
      throw new Error(`Failed to wipe ephemeral macOS notarization credentials: ${detail}`);
    }
    console.error(`Failed to wipe ephemeral macOS notarization credentials: ${detail}`);
  }
  if (hasBodyError) throw bodyError;
  return true;
}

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

function compareNumericVersionDesc(a: string, b: string): number {
  const aParts = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const bParts = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (bParts[i] ?? 0) - (aParts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/**
 * Locates `signtool.exe` from `PATH` first, then automatically probes the latest installed
 * Windows 10/11 SDK under `C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe`.
 */
export function locateWindowsSignTool(options?: {
  env?: NodeJS.ProcessEnv;
  kitsBinRoot?: string;
  existsSyncImpl?: (p: string) => boolean;
  readdirSyncImpl?: (p: string) => string[];
}): string {
  const env = options?.env ?? process.env;
  const checkExists = options?.existsSyncImpl ?? existsSync;
  const listDir = options?.readdirSyncImpl ?? ((p: string) => readdirSync(p));

  const explicit = env.WIN_SIGNTOOL_PATH?.trim();
  if (explicit && checkExists(explicit)) return explicit;

  const pathDirs = readEnvPath(env, "win32")
    .split(";")
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = `${dir.replace(/[\\/]+$/, "")}\\signtool.exe`;
    if (checkExists(candidate)) return candidate;
  }

  const progFilesX86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
  const kitsRoots = Array.from(
    new Set(
      [
        options?.kitsBinRoot,
        `${progFilesX86.replace(/[\\/]+$/, "")}\\Windows Kits\\10\\bin`,
        "C:\\Program Files (x86)\\Windows Kits\\10\\bin",
      ].filter((v): v is string => Boolean(v))
    )
  );

  for (const kitsRoot of kitsRoots) {
    if (!checkExists(kitsRoot)) continue;
    let entries: string[] = [];
    try {
      entries = listDir(kitsRoot);
    } catch {
      continue;
    }
    const versionDirs = entries
      .filter((name) => /^\d+(?:\.\d+)+$/.test(name))
      .sort(compareNumericVersionDesc);
    for (const ver of versionDirs) {
      const candidate = `${kitsRoot.replace(/[\\/]+$/, "")}\\${ver}\\x64\\signtool.exe`;
      if (checkExists(candidate)) return candidate;
    }
    const direct = `${kitsRoot.replace(/[\\/]+$/, "")}\\x64\\signtool.exe`;
    if (checkExists(direct)) return direct;
  }

  return "signtool.exe";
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
    windowsHide: true,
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
    // iron-rule-3-allow: secret-wipe
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], {
      input:
        "$ErrorActionPreference = 'SilentlyContinue'; Remove-Item -LiteralPath ('Cert:\\CurrentUser\\My\\' + $env:VELOOM_SIGN_THUMB) -Force\n",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, VELOOM_SIGN_THUMB: thumbprint },
    });
  } catch {
    // best-effort cleanup of ephemeral cert store entry
  }
}

export async function signWindowsStage(stageDir: string, strict: boolean): Promise<string> {
  const renamedExePath = join(stageDir, "Veloom.exe");
  const fallbackExePath = join(stageDir, "electron.exe");
  const exePath = existsSync(renamedExePath) ? renamedExePath : fallbackExePath;
  const pfxRaw = process.env.WIN_CSC_LINK?.trim() || process.env.CSC_LINK?.trim();
  const pw = process.env.WIN_CSC_KEY_PASSWORD?.trim() || process.env.CSC_KEY_PASSWORD?.trim();
  if (!pfxRaw || !pw) {
    if (strict) {
      throw new Error("Strict Windows signing requires WIN_CSC_LINK/CSC_LINK and password");
    }
    return "unsigned";
  }
  if (process.platform !== "win32" || !existsSync(exePath)) {
    if (strict) {
      throw new Error("Windows Authenticode signing requires running on win32 with Veloom.exe/electron.exe");
    }
    return "unsigned";
  }
  const timestampUrl = resolveWindowsTimestampUrl(process.env);
  const signTargets = collectWindowsSignTargets(stageDir);
  if (signTargets.length === 0) {
    throw new Error("No Windows binaries (.exe/.dll/.node) found to sign");
  }
  const signToolExe = locateWindowsSignTool();
  let pfxPath = pfxRaw;
  let tempSignDir: string | null = null;
  if (!existsSync(pfxPath)) {
    tempSignDir = createEphemeralSigningDir("veloom-sign-");
    pfxPath = join(tempSignDir, "signing-identity.pfx");
    writeFileSync(pfxPath, Buffer.from(pfxRaw, "base64"), { mode: 0o600 });
  }
  let thumbprint = "";
  let bodyError: unknown = null;
  let hasBodyError = false;
  let cleanupError: unknown = null;
  try {
    thumbprint = importTemporaryWindowsCert(pfxPath, pw);
    const batchSize = 32;
    for (let i = 0; i < signTargets.length; i += batchSize) {
      const batch = signTargets.slice(i, i + batchSize);
      execFileSync(signToolExe, buildWindowsSignArgs(thumbprint, timestampUrl, batch), {
        stdio: "pipe",
        windowsHide: true,
      });
    }
  } catch (err) {
    hasBodyError = true;
    bodyError = err;
  } finally {
    if (thumbprint) removeTemporaryWindowsCert(thumbprint);
    if (tempSignDir) {
      try {
        securelyWipeAndRemovePath(tempSignDir);
      } catch (err) {
        cleanupError = err;
      }
    }
  }
  if (cleanupError) {
    const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    if (!hasBodyError) {
      throw new Error(`Failed to wipe ephemeral Windows signing key: ${detail}`);
    }
    console.error(`Failed to wipe ephemeral Windows signing key: ${detail}`);
  }
  if (hasBodyError) throw bodyError;
  return "authenticode";
}

function decodeArmoredGpgPrivateKey(raw: string): string | null {
  const trimmed = raw.trim();
  const unescaped =
    trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
  if (PGP_PRIVATE_HEADER_RE.test(unescaped)) {
    return unescaped;
  }
  try {
    const decoded = Buffer.from(trimmed.replace(/\s+/g, ""), "base64").toString("utf8");
    if (PGP_PRIVATE_HEADER_RE.test(decoded)) {
      return decoded;
    }
  } catch {
    // not base64-encoded armored key material
  }
  return null;
}

export function extractGpgSecretFingerprint(colonOutput: string): string | null {
  let seenSecret = false;
  for (const line of colonOutput.split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] === "sec") {
      seenSecret = true;
      continue;
    }
    if (seenSecret && fields[0] === "fpr" && fields[9] && /^[0-9A-Fa-f]{40}$/.test(fields[9])) {
      return fields[9].toUpperCase();
    }
  }
  return null;
}

/**
 * Signs Linux SHA-256 checksums with GPG. If `GPG_SIGNING_KEY` contains ASCII-armored (or
 * base64-encoded ASCII-armored) private key material, imports it into an isolated `0o700`
 * ephemeral `GNUPGHOME` inside OS `tmpdir()`, extracts its fingerprint, signs, and securely
 * overwrites + removes the ephemeral homedir.
 */
export async function signLinuxChecksums(
  checksumFile: string,
  _ignoredScratchDir?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const gpgKey = env.GPG_SIGNING_KEY?.trim();
  if (!gpgKey) return "unsigned";
  const armoredPrivateKey = decodeArmoredGpgPrivateKey(gpgKey);
  const passphrase = env.GPG_PASSPHRASE;

  if (!armoredPrivateKey) {
    const signArgs = ["--batch", "--yes", "--armor", "--local-user", gpgKey];
    if (passphrase !== undefined) {
      signArgs.push("--pinentry-mode", "loopback", "--passphrase-fd", "0");
    }
    signArgs.push("--detach-sign", checksumFile);
    execFileSync("gpg", signArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(passphrase !== undefined ? { input: `${passphrase}\n` } : {}),
    });
    return "gpg-detached";
  }

  const ephemeralGpgHome = createEphemeralSigningDir("veloom-sign-");
  const gpgEnv: NodeJS.ProcessEnv = { ...env, GNUPGHOME: ephemeralGpgHome };
  let bodyError: unknown = null;
  let hasBodyError = false;
  let cleanupError: unknown = null;
  try {
    execFileSync("gpg", ["--batch", "--yes", "--import"], {
      input: armoredPrivateKey,
      env: gpgEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const listOut = execFileSync("gpg", ["--batch", "--with-colons", "--list-secret-keys", "--fingerprint"], {
      env: gpgEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const fingerprint = extractGpgSecretFingerprint(listOut);
    if (!fingerprint) {
      throw new Error("Failed to extract secret key fingerprint from GPG_SIGNING_KEY");
    }
    const signArgs = ["--batch", "--yes", "--armor", "--local-user", fingerprint];
    if (passphrase !== undefined) {
      signArgs.push("--pinentry-mode", "loopback", "--passphrase-fd", "0");
    }
    signArgs.push("--detach-sign", checksumFile);
    execFileSync("gpg", signArgs, {
      env: gpgEnv,
      stdio: ["pipe", "pipe", "pipe"],
      ...(passphrase !== undefined ? { input: `${passphrase}\n` } : {}),
    });
  } catch (err) {
    hasBodyError = true;
    bodyError = err;
  } finally {
    try {
      execFileSync("gpgconf", ["--kill", "gpg-agent"], { env: gpgEnv, stdio: "ignore" });
    } catch {
      // ignore if gpgconf is unavailable
    }
    try {
      securelyWipeAndRemovePath(ephemeralGpgHome);
    } catch (err) {
      cleanupError = err;
    }
  }
  if (cleanupError) {
    const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    if (!hasBodyError) {
      throw new Error(`Failed to wipe ephemeral GPG secret keyring: ${detail}`);
    }
    console.error(`Failed to wipe ephemeral GPG secret keyring: ${detail}`);
  }
  if (hasBodyError) throw bodyError;
  return "gpg-detached";
}
