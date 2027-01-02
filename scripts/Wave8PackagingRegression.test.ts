import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  AppAutoUpdater,
  readPackagedUpdateConfig,
  verifyManifestSignature,
} from "../apps/desktop/src/AppAutoUpdater.js";
import {
  applyElectronFusesToFile,
  buildReleaseFuseConfig,
  ELECTRON_FUSE_INDICES,
  ELECTRON_FUSE_SENTINEL,
  ELECTRON_FUSE_VERSION,
  patchElectronFusesInBuffer,
  readElectronFusesFromBuffer,
} from "./ElectronFuses.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { buildPosixCodexAcpShim, packageRelease } from "./PackageRelease.js";
import { materializeAppleApiKeyFile, securelyWipeAndRemovePath } from "./PackageSigningHelpers.js";
import { verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

function makeFakeElectronBinary(wire = "101100011"): Buffer {
  const header = Buffer.from([ELECTRON_FUSE_VERSION, wire.length]);
  return Buffer.concat([
    Buffer.from("PREAMBLE-BYTES-0123456789"),
    ELECTRON_FUSE_SENTINEL,
    header,
    Buffer.from(wire, "ascii"),
    Buffer.from("TRAILER-BYTES"),
  ]);
}

test("P2-R2-F-P0-1: Electron fuse reader/patcher validates wire layout and flips exact v1 bits", (t) => {
  const fake = makeFakeElectronBinary("101100011");
  const initial = readElectronFusesFromBuffer(fake);
  assert.equal(initial.version, ELECTRON_FUSE_VERSION);
  assert.equal(initial.length, 9);
  assert.equal(initial.wire, "101100011");

  // macOS enables EmbeddedAsarIntegrityValidation [4] = '1'
  const macRes = patchElectronFusesInBuffer(fake, buildReleaseFuseConfig("macos"));
  assert.equal(macRes.before, "101100011");
  assert.equal(macRes.after, "110011011");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.RunAsNode], "1");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.EnableCookieEncryption], "1");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.EnableNodeOptionsEnvironmentVariable], "0");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.EnableNodeCliInspectArguments], "0");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.EnableEmbeddedAsarIntegrityValidation], "1");
  assert.equal(macRes.after[ELECTRON_FUSE_INDICES.OnlyLoadAppFromAsar], "1");
  // Higher fuses [6..8] preserved verbatim
  assert.equal(macRes.after.slice(6), "011");

  // Windows & Linux keep EmbeddedAsarIntegrityValidation [4] = '0' while hardening all other fuses
  const winRes = patchElectronFusesInBuffer(fake, buildReleaseFuseConfig("windows"));
  assert.equal(winRes.after, "110001011");
  const linuxRes = patchElectronFusesInBuffer(fake, buildReleaseFuseConfig("linux"));
  assert.equal(linuxRes.after, "110001011");

  // Original buffer must remain untouched
  assert.equal(readElectronFusesFromBuffer(fake).wire, "101100011");

  // File round-trip verification
  const dir = isolatedRoot(t);
  const binPath = join(dir, "fake-electron");
  writeFileSync(binPath, fake, { mode: 0o755 });
  const fileRes = applyElectronFusesToFile(binPath, buildReleaseFuseConfig("macos"));
  assert.equal(fileRes.after, "110011011");
  assert.equal(readElectronFusesFromBuffer(readFileSync(binPath)).wire, "110011011");

  // Reject missing sentinel, duplicate sentinel, and unsupported version
  assert.throws(() => readElectronFusesFromBuffer(Buffer.from("no-sentinel-here")), /not found/);
  assert.throws(
    () => readElectronFusesFromBuffer(Buffer.concat([fake, fake])),
    /Multiple Electron fuse sentinels/
  );
  const badVer = Buffer.from(fake);
  badVer[initial.offset + ELECTRON_FUSE_SENTINEL.length] = 2;
  assert.throws(() => readElectronFusesFromBuffer(badVer), /Unsupported Electron fuse wire version/);
});

test("P2-R2-F-P0-1: entitlements.mac.helper.plist is valid least-privilege plist with zero TCC entitlements", () => {
  const helperPlistPath = join(REPO_ROOT, "apps/desktop/build/entitlements.mac.helper.plist");
  assert.equal(existsSync(helperPlistPath), true);
  const content = readFileSync(helperPlistPath, "utf8");
  assert.match(content, /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
  assert.match(content, /<key>com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<false\/>/);
  assert.match(content, /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<false\/>/);
  assert.equal(content.includes("audio-input"), false);
  assert.equal(content.includes("personal-information.calendars"), false);
  assert.equal(content.includes("calendars"), false);
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/plutil", ["-lint", helperPlistPath], { stdio: "pipe" });
  }
});

test("P2-R2-F-P0-2: ephemeral signing keys materialize strictly inside OS tmpdir() and wipe cleanly", (t) => {
  const fakeOutDir = isolatedRoot(t);
  const materialized = materializeAppleApiKeyFile(
    "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
    fakeOutDir
  );
  assert.ok(materialized.tempDir);
  const normTemp = realpathSync(materialized.tempDir);
  const normTmpRoot = realpathSync(tmpdir());
  const normOut = realpathSync(fakeOutDir);
  assert.equal(normTemp.startsWith(normTmpRoot), true, "Key must materialize inside OS tmpdir()");
  assert.equal(normTemp.startsWith(normOut), false, "Key must never materialize inside outDir");
  assert.equal(existsSync(materialized.keyPath), true);

  securelyWipeAndRemovePath(materialized.tempDir);
  assert.equal(existsSync(materialized.tempDir), false);
});

test("P2-R2-F-P1-1: AppAutoUpdater reads packaged update config and enforces Ed25519 manifest signatures", async (t) => {
  const dir = isolatedRoot(t);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "veloom",
      version: "0.2.0",
      veloomUpdateFeedUrl: "https://updates.example.invalid/feed.json",
      veloomUpdatePublicKey: "MCowBQYDK2VwAyEAexample==",
    })
  );
  const cfg = readPackagedUpdateConfig(dir);
  assert.equal(cfg.feedUrl, "https://updates.example.invalid/feed.json");
  assert.equal(cfg.publicKey, "MCowBQYDK2VwAyEAexample==");

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { publicKey: otherPublicKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const otherPubPem = otherPublicKey.export({ type: "spki", format: "pem" }).toString();

  const payload = Buffer.from("signed-veloom-release-binary");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const manifestText = JSON.stringify({
    version: "0.9.9",
    releaseDate: "2027-01-01",
    platforms: {
      "darwin-arm64": {
        url: "https://updates.example.invalid/veloom.zip",
        sha256,
        size: payload.length,
      },
    },
  });
  const sigB64 = cryptoSign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64");

  assert.equal(verifyManifestSignature(manifestText, sigB64, pubPem), true);
  assert.equal(verifyManifestSignature(`${manifestText} `, sigB64, pubPem), false);
  assert.equal(verifyManifestSignature(manifestText, sigB64, otherPubPem), false);
  assert.equal(verifyManifestSignature(manifestText, "", pubPem), false);

  const dataDir = join(dir, "updater-data");
  mkdirSync(dataDir, { recursive: true });
  t.after(async () => {
    await moveToSystemTrash(dataDir).catch(() => {});
  });

  // 1. Valid x-veloom-signature header accepted
  const headerOk = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: pubPem,
    platformKey: "darwin-arm64",
    fetchImpl: async () =>
      new Response(manifestText, {
        status: 200,
        headers: { "content-type": "application/json", "x-veloom-signature": sigB64 },
      }),
  });
  assert.equal((await headerOk.checkForUpdates()).state, "available");

  // 2. Valid detached .sig file accepted
  const sigFileOk = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: pubPem,
    platformKey: "darwin-arm64",
    fetchImpl: async (url) => {
      if (String(url).endsWith(".sig")) return new Response(sigB64, { status: 200 });
      return new Response(manifestText, { status: 200 });
    },
  });
  assert.equal((await sigFileOk.checkForUpdates()).state, "available");

  // 3. Missing signature fails closed when public key is pinned
  const missingSig = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: pubPem,
    platformKey: "darwin-arm64",
    fetchImpl: async (url) => {
      if (String(url).endsWith(".sig")) return new Response("not found", { status: 404 });
      return new Response(manifestText, { status: 200 });
    },
  });
  const missingRes = await missingSig.checkForUpdates();
  assert.equal(missingRes.state, "error");
  assert.match(missingRes.error ?? "", /signature/i);

  // 4. Tampered manifest fails closed when public key is pinned
  const tampered = new AppAutoUpdater({
    currentVersion: "0.2.0",
    dataDir,
    feedUrl: "https://updates.example.invalid/latest.json",
    publicKey: pubPem,
    platformKey: "darwin-arm64",
    fetchImpl: async () =>
      new Response(manifestText.replace("0.9.9", "9.9.9"), {
        status: 200,
        headers: { "content-type": "application/json", "x-veloom-signature": sigB64 },
      }),
  });
  const tamperedRes = await tampered.checkForUpdates();
  assert.equal(tamperedRes.state, "error");
  assert.match(tamperedRes.error ?? "", /signature/i);
});

test("P2-R2-F-P1-3: VerifyReleaseEnv enforces macOS CSC_LINK pairing, CI CSC requirement, and strict Linux GPG_SIGNING_KEY", () => {
  // CSC_LINK without CSC_KEY_PASSWORD fails immediately
  const unpaired = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: false,
    env: {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Veloom (TEAM1)",
      CSC_LINK: "base64-p12",
    },
  });
  assert.equal(unpaired.status, "failed");
  assert.ok(unpaired.errors.some((e) => e.includes("CSC_KEY_PASSWORD")));

  // Strict macOS CI requires CSC_LINK + CSC_KEY_PASSWORD
  const strictMacCiMissing = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: true,
    env: {
      CI: "true",
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Veloom (TEAM1)",
      APPLE_API_KEY: "key",
      APPLE_API_KEY_ID: "id",
      APPLE_API_ISSUER: "issuer",
    },
  });
  assert.equal(strictMacCiMissing.status, "failed");
  assert.ok(strictMacCiMissing.errors.some((e) => e.includes("CSC_LINK")));

  // Strict Linux requires GPG_SIGNING_KEY
  const strictLinuxMissing = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "linux",
    strict: true,
    env: {},
  });
  assert.equal(strictLinuxMissing.status, "failed");
  assert.ok(strictLinuxMissing.errors.some((e) => e.includes("GPG_SIGNING_KEY")));

  const strictLinuxOk = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "linux",
    strict: true,
    env: { GPG_SIGNING_KEY: "AABBCCDD" },
  });
  assert.equal(strictLinuxOk.status, "ok");
  assert.equal(strictLinuxOk.signedReady, true);
});

test("P2-R2-F-P1-3 & P2-2: packageRelease rejects cross-arch staging and POSIX codex-acp shim avoids global node", async (t) => {
  const wrongArch = process.arch === "arm64" ? "x64" : "arm64";
  const hostTarget =
    process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  await assert.rejects(
    () =>
      packageRelease({
        target: hostTarget,
        arch: wrongArch,
        outDir: join(isolatedRoot(t), "wrong-arch-out"),
        strict: false,
        dryRun: false,
      }),
    /Cross-arch packaging is not supported/
  );

  const shim = buildPosixCodexAcpShim();
  assert.match(shim, /^#!\/bin\/sh\n/);
  assert.match(shim, /ELECTRON_RUN_AS_NODE=1/);
  assert.match(shim, /Veloom/);
  assert.equal(
    shim.includes("$SCRIPT_DIR/../../@agentclientprotocol"),
    false,
    "Must not traverse 2 levels up out of node_modules"
  );
  assert.match(shim, /\$SCRIPT_DIR\/\.\.\/@agentclientprotocol\/codex-acp\/dist\/index\.js/);
  assert.match(
    shim,
    /\$SCRIPT_DIR\/\.\.\/\.\.\/\.\.\/app\.asar\/node_modules\/@agentclientprotocol\/codex-acp\/dist\/index\.js/
  );
  assert.equal(/\bnode\b/.test(shim), false, "POSIX shim must not invoke global node");
});
