import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  buildElectronLaunchArgs,
  ensureElectronBinary,
  inspectLinuxSandboxReadiness,
  resolveElectronBinaryStatus,
  shouldSuggestLinuxSandboxFix,
} from "./StartDesktop.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function withTempRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "veloom-start-desktop-"));
  try {
    await fn(dir);
  } finally {
    await moveToSystemTrash(dir);
  }
}

test("StartDesktop detects missing Electron package vs missing binary (npm 11 skipped install scripts) and auto-installs", async () => {
  await withTempRepo(async (root) => {
    const missingPkg = resolveElectronBinaryStatus(root, {}, "linux");
    assert.equal(missingPkg.status, "missing-package");

    const pkgResult = ensureElectronBinary(root, { env: {}, platform: "linux", log: () => {} });
    assert.equal(pkgResult.ok, false);
    if (!pkgResult.ok) {
      assert.equal(pkgResult.reason, "missing-package");
      assert.match(pkgResult.message, /npm install/);
    }

    const electronDir = join(root, "node_modules", "electron");
    mkdirSync(electronDir, { recursive: true });
    writeFileSync(join(electronDir, "package.json"), JSON.stringify({ name: "electron", version: "44.0.0" }));
    writeFileSync(join(electronDir, "install.js"), "// stub install script\n");

    const missingBin = resolveElectronBinaryStatus(root, {}, "linux");
    assert.equal(missingBin.status, "missing-binary");

    const disabledAuto = ensureElectronBinary(root, {
      env: { VELOOM_NO_AUTO_INSTALL_ELECTRON: "1" },
      platform: "linux",
      log: () => {},
    });
    assert.equal(disabledAuto.ok, false);
    if (!disabledAuto.ok) {
      assert.equal(disabledAuto.reason, "missing-binary");
      assert.match(disabledAuto.message, /node node_modules\/electron\/install\.js/);
      assert.match(disabledAuto.message, /allow-scripts/);
    }

    const failedInstall = ensureElectronBinary(root, {
      env: {},
      platform: "linux",
      log: () => {},
      execInstallScript: () => ({ ok: false, status: 1, error: "network failed" }),
    });
    assert.equal(failedInstall.ok, false);
    if (!failedInstall.ok) {
      assert.equal(failedInstall.reason, "install-failed");
      assert.match(failedInstall.message, /npm run electron:install/);
    }

    const logs: string[] = [];
    const autoInstalled = ensureElectronBinary(root, {
      env: {},
      platform: "linux",
      log: (line) => logs.push(line),
      execInstallScript: () => {
        const distDir = join(electronDir, "dist");
        mkdirSync(distDir, { recursive: true });
        writeFileSync(join(distDir, "electron"), "#!/bin/sh\n");
        writeFileSync(join(electronDir, "path.txt"), "electron\n");
        return { ok: true, status: 0 };
      },
    });
    assert.equal(autoInstalled.ok, true);
    if (autoInstalled.ok) {
      assert.equal(autoInstalled.autoInstalled, true);
      assert.equal(autoInstalled.binaryPath, join(electronDir, "dist", "electron"));
    }
    assert.ok(logs.some((line) => line.includes("install.js")));

    // Reject path.txt escaping electron/dist
    writeFileSync(join(electronDir, "path.txt"), "../package.json\n");
    const escaped = resolveElectronBinaryStatus(root, {}, "linux");
    assert.equal(escaped.status, "missing-binary");

    // Respect ELECTRON_OVERRIDE_DIST_PATH
    const overrideDir = join(root, "custom-electron");
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(join(electronDir, "path.txt"), "electron\n");
    writeFileSync(join(overrideDir, "electron"), "#!/bin/sh\n");
    const overridden = resolveElectronBinaryStatus(
      root,
      { ELECTRON_OVERRIDE_DIST_PATH: overrideDir },
      "linux"
    );
    assert.equal(overridden.status, "ready");
    if (overridden.status === "ready") {
      assert.equal(overridden.binaryPath, join(overrideDir, "electron"));
    }
  });
});

test("StartDesktop Linux chrome-sandbox preflight catches Ubuntu AppArmor/userns restrictions without silently disabling sandbox", () => {
  const electronBin = "/repo/node_modules/electron/dist/electron";
  const sandboxPath = "/repo/node_modules/electron/dist/chrome-sandbox";

  // Non-Linux skips Linux sandbox check
  assert.equal(
    inspectLinuxSandboxReadiness(electronBin, [], { platform: "darwin", env: {} }).status,
    "ready"
  );
  assert.equal(inspectLinuxSandboxReadiness(electronBin, [], { platform: "win32", env: {} }).status, "ready");

  // Explicit --no-sandbox or env opt-out is honored
  const explicitNoSandbox = inspectLinuxSandboxReadiness(electronBin, ["--no-sandbox"], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: () => "1",
  });
  assert.equal(explicitNoSandbox.status, "ready");
  assert.equal(explicitNoSandbox.reason, "sandbox-disabled-by-user");

  // Explicit preflight skip escape hatch
  const skipped = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: { VELOOM_SKIP_SANDBOX_PREFLIGHT: "1" },
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: () => "1",
  });
  assert.equal(skipped.status, "ready");
  assert.equal(skipped.reason, "sandbox-preflight-skipped");

  // Properly configured root + 4755 SUID helper passes even under Ubuntu 24.04 AppArmor restriction
  const validSuid = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 0, gid: 0, mode: 0o104755 }),
    readSysctl: () => "1",
  });
  assert.equal(validSuid.status, "ready");
  assert.equal(validSuid.reason, "suid-configured");

  // Ubuntu 24.04 AppArmor restriction + non-SUID chrome-sandbox blocks with exact commands
  const apparmorBlocked = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: (p) => (p.endsWith("apparmor_restrict_unprivileged_userns") ? "1" : null),
  });
  assert.equal(apparmorBlocked.status, "blocked");
  if (apparmorBlocked.status === "blocked") {
    assert.equal(apparmorBlocked.reason, "apparmor-restrict-userns");
    assert.equal(apparmorBlocked.actualModeOctal, "0755");
    assert.ok(apparmorBlocked.message.includes(`sudo chown root:root "${sandboxPath}"`));
    assert.ok(apparmorBlocked.message.includes(`sudo chmod 4755 "${sandboxPath}"`));
    assert.ok(apparmorBlocked.message.includes("npm start -- --no-sandbox"));
  }

  // Kernel unprivileged_userns_clone=0 blocks
  const cloneDisabled = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: (p) => (p.endsWith("unprivileged_userns_clone") ? "0" : null),
  });
  assert.equal(cloneDisabled.status, "blocked");
  if (cloneDisabled.status === "blocked") {
    assert.equal(cloneDisabled.reason, "unprivileged-userns-disabled");
  }

  // userns probe blocked (e.g. restricted container) blocks
  const probeBlocked = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: () => null,
    probeUserns: () => "blocked",
  });
  assert.equal(probeBlocked.status, "blocked");
  if (probeBlocked.status === "blocked") {
    assert.equal(probeBlocked.reason, "userns-probe-blocked");
  }

  // Healthy Linux host with working userns passes even without setuid chrome-sandbox
  const healthyUserns = inspectLinuxSandboxReadiness(electronBin, [], {
    platform: "linux",
    env: {},
    statSandbox: () => ({ uid: 1000, gid: 1000, mode: 0o100755 }),
    readSysctl: () => null,
    probeUserns: () => "available",
  });
  assert.equal(healthyUserns.status, "ready");
  if (healthyUserns.status === "ready") {
    assert.equal(healthyUserns.reason, "userns-available");
    assert.equal(healthyUserns.suidConfigured, false);
  }
});

test("StartDesktop argument ordering and runtime SIGTRAP fallback hint", () => {
  assert.deepEqual(buildElectronLaunchArgs("/repo", []), ["/repo"]);
  assert.deepEqual(buildElectronLaunchArgs("/repo", ["--no-sandbox", "--no-sandbox"]), [
    "--no-sandbox",
    "/repo",
  ]);
  assert.deepEqual(buildElectronLaunchArgs("/repo", ["--no-sandbox", "--user-data-dir", "/tmp/veloom"]), [
    "--no-sandbox",
    "/repo",
    "--user-data-dir",
    "/tmp/veloom",
  ]);
  assert.deepEqual(buildElectronLaunchArgs("/repo", ["--inspect=9229", "--no-sandbox"]), [
    "--inspect=9229",
    "--no-sandbox",
    "/repo",
  ]);

  const unverifiedLinux = {
    status: "ready" as const,
    reason: "userns-unverified" as const,
    sandboxPath: "/repo/node_modules/electron/dist/chrome-sandbox",
    suidConfigured: false,
  };
  assert.equal(
    shouldSuggestLinuxSandboxFix({
      platform: "linux",
      sandboxReadiness: unverifiedLinux,
      exitCode: null,
      signal: "SIGTRAP",
      elapsedMs: 900,
    }),
    true
  );
  assert.equal(
    shouldSuggestLinuxSandboxFix({
      platform: "linux",
      sandboxReadiness: unverifiedLinux,
      exitCode: 0,
      signal: null,
      elapsedMs: 900,
    }),
    false
  );
  assert.equal(
    shouldSuggestLinuxSandboxFix({
      platform: "darwin",
      sandboxReadiness: unverifiedLinux,
      exitCode: null,
      signal: "SIGTRAP",
      elapsedMs: 900,
    }),
    false
  );
});

test("package.json and bilingual READMEs document Electron install script and Linux chrome-sandbox setup", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts["electron:install"], "node node_modules/electron/install.js");
  assert.equal(pkg.scripts.start, "npm run build && node --import tsx scripts/StartDesktop.ts");

  for (const docName of ["README.md", "README_EN.md"]) {
    const content = readFileSync(join(REPO_ROOT, docName), "utf8");
    assert.ok(
      content.includes("node node_modules/electron/install.js"),
      `${docName} missing electron install command`
    );
    assert.ok(content.includes("allow-scripts"), `${docName} missing allow-scripts guidance`);
    assert.ok(content.includes("chrome-sandbox"), `${docName} missing Linux chrome-sandbox guidance`);
    assert.ok(content.includes("chmod 4755"), `${docName} missing setuid 4755 guidance`);
    assert.ok(content.includes("npm start -- --no-sandbox"), `${docName} missing dev --no-sandbox option`);
  }
});
