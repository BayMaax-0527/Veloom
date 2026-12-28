import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { readEnvPath } from "../packages/shared/src/WinFsHelpers.js";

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
  scratchDir: string,
  fn: (keychainPath?: string) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env
): Promise<T> {
  const cscLink = env.CSC_LINK?.trim();
  if (process.platform !== "darwin" || !cscLink) {
    return fn(undefined);
  }
  const cscPassword = env.CSC_KEY_PASSWORD ?? "";
  const tempDir = join(scratchDir, `.veloom-mac-keychain-${process.pid}-${randomUUID().slice(0, 8)}`);
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const keychainPath = join(tempDir, "veloom-signing.keychain-db");
  const keychainPassword = randomBytes(24).toString("hex");
  const previousKeychains = listUserMacosKeychains();
  let keychainCreated = false;
  let searchListUpdated = false;

  try {
    let p12Path = cscLink;
    if (!existsSync(p12Path)) {
      p12Path = join(tempDir, "signing-identity.p12");
      writeFileSync(p12Path, Buffer.from(cscLink, "base64"), { mode: 0o600 });
    }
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
    return await fn(keychainPath);
  } finally {
    if (searchListUpdated && previousKeychains.length > 0) {
      try {
        execFileSync("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...previousKeychains], {
          stdio: "pipe",
        });
      } catch {
        // best-effort keychain search list restoration
      }
    }
    if (keychainCreated) {
      try {
        execFileSync("/usr/bin/security", ["delete-keychain", keychainPath], { stdio: "pipe" });
      } catch {
        // best-effort keychain removal
      }
    }
    if (existsSync(tempDir)) {
      await moveToSystemTrash(tempDir).catch(() => {});
    }
  }
}

/**
 * Resolves `APPLE_API_KEY` into a readable `.p8` file path. If the value already points to an
 * existing file on disk, returns it directly; otherwise materializes PEM or base64-encoded PEM
 * content into a `0o600` temp file under `scratchDir` (caller cleans up `tempDir` in `finally`).
 */
export function materializeAppleApiKeyFile(
  rawKey: string,
  scratchDir: string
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
  const tempDir = join(scratchDir, `.veloom-apple-key-${process.pid}-${randomUUID().slice(0, 8)}`);
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const keyPath = join(tempDir, "AuthKey.p8");
  writeFileSync(keyPath, pemContent.endsWith("\n") ? pemContent : `${pemContent}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return { keyPath, tempDir };
}

export async function notarizeMacosBundle(appBundle: string, outDir: string): Promise<boolean> {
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
  let tempKeyDir: string | null = null;
  try {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", appBundle, zipPath], { stdio: "pipe" });
    const submitArgs = ["notarytool", "submit", zipPath, "--wait"];
    if (hasApiKey) {
      const materialized = materializeAppleApiKeyFile(process.env.APPLE_API_KEY!.trim(), outDir);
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
    if (tempKeyDir && existsSync(tempKeyDir)) {
      await moveToSystemTrash(tempKeyDir).catch(() => {});
    }
    if (existsSync(zipPath)) await moveToSystemTrash(zipPath).catch(() => {});
  }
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
  const signToolExe = locateWindowsSignTool();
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
      execFileSync(signToolExe, buildWindowsSignArgs(thumbprint, timestampUrl, batch), {
        stdio: "pipe",
        windowsHide: true,
      });
    }
    return "authenticode";
  } finally {
    if (thumbprint) removeTemporaryWindowsCert(thumbprint);
    if (tempPfxPath && existsSync(tempPfxPath)) {
      await moveToSystemTrash(tempPfxPath).catch(() => {});
    }
  }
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
 * ephemeral `GNUPGHOME`, extracts its fingerprint, signs, and trashes the ephemeral homedir.
 */
export async function signLinuxChecksums(
  checksumFile: string,
  scratchDir?: string,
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

  const ephemeralGpgHome = join(
    scratchDir ?? dirname(checksumFile),
    `.veloom-gpg-${process.pid}-${randomUUID().slice(0, 8)}`
  );
  mkdirSync(ephemeralGpgHome, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(ephemeralGpgHome, 0o700);
  }
  const gpgEnv: NodeJS.ProcessEnv = { ...env, GNUPGHOME: ephemeralGpgHome };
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
    return "gpg-detached";
  } finally {
    try {
      execFileSync("gpgconf", ["--kill", "gpg-agent"], { env: gpgEnv, stdio: "ignore" });
    } catch {
      // ignore if gpgconf is unavailable
    }
    if (existsSync(ephemeralGpgHome)) {
      await moveToSystemTrash(ephemeralGpgHome).catch(() => {});
    }
  }
}
