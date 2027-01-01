import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  type AcpRegistryAgentRaw,
  buildCuratedWithRegistryEnrichment,
  CURATED_CLI_RECIPES,
  compareSemverish,
  type DynamicCliAgentRecipe,
  detectProviders,
  isLegacyOrArchivedRegistryAgent,
  probeCliAuthStatus,
} from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  cliOutputAnnouncedBrowser,
  diagnoseCliAuthExit,
  spawnCliAuthProcess,
} from "../apps/desktop/src/CliAuthPty.js";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir);
  });
  return dir;
}

async function makeExecutable(dir: string, name: string, script: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, name);
  await writeFile(filePath, script, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

test("ACP catalog folds legacy/archived entries, promotes OpenCode v2 verified binary, and protects curated extras", () => {
  const registry: AcpRegistryAgentRaw[] = [
    {
      id: "opencode",
      name: "OpenCode",
      version: "2.5.1",
      description: "The open source coding agent",
      website: "https://opencode.ai",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive:
              "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-darwin-arm64.zip",
            cmd: "./opencode",
            args: ["acp"],
            sha256: "f24bb17c00000000000000000000000000000000000000000000000000000000",
          },
        },
      },
    },
    {
      id: "opencode-v2",
      name: "OpenCode (legacy ID)",
      version: "2.5.1",
      description:
        "Compatibility entry for existing opencode-v2 installations. Select OpenCode (opencode) for new installations.",
      website: "https://opencode.ai",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive:
              "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-darwin-arm64.zip",
            cmd: "./opencode",
            args: ["acp"],
            sha256: "f24bb17c00000000000000000000000000000000000000000000000000000000",
          },
        },
      },
    },
    {
      id: "kimi",
      name: "Kimi CLI (Legacy)",
      version: "1.52.0",
      description: "Archived by Moonshot AI. Use Kimi Code instead",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://example.test/kimi-legacy-1.52.0.tar.gz",
            cmd: "./kimi",
            args: ["acp"],
          },
        },
      },
    },
    {
      id: "kimi-code",
      name: "Kimi Code",
      version: "2.10.0",
      description: "Active Kimi Code agent",
      distribution: {
        npx: { package: "@moonshot-ai/kimi-code@2.10.0" },
      },
    },
    {
      id: "foo-legacy",
      name: "Foo Agent (Legacy)",
      version: "0.1.0",
      description: "Deprecated entry",
      distribution: { npx: { package: "foo-legacy@0.1.0" } },
    },
  ];

  assert.equal(isLegacyOrArchivedRegistryAgent(registry[0]), false);
  assert.equal(isLegacyOrArchivedRegistryAgent(registry[1]), true);
  assert.equal(isLegacyOrArchivedRegistryAgent(registry[2]), true);

  const { curatedInstallExtras, dynamicRecipes } = buildCuratedWithRegistryEnrichment(
    registry,
    "darwin-aarch64"
  );

  // opencode-v2 and foo-legacy must not leak into dynamicRecipes for fresh users
  assert.deepEqual(dynamicRecipes, []);

  // OpenCode gets verified v2.5.1 binary promoted as defaultSelected with custom-dir support
  const opencodeExtras = curatedInstallExtras.get("opencode") ?? [];
  assert.equal(opencodeExtras.length, 1);
  assert.equal(opencodeExtras[0].kind, "binary_archive");
  assert.equal(opencodeExtras[0].defaultSelected, true);
  assert.equal(opencodeExtras[0].supportsCustomDir, true);
  assert.match(opencodeExtras[0].label, /v2\.5\.1/);

  // Curated OpenCode recipe no longer defaults to stale v1 npm opencode-ai
  const opencodeCurated = CURATED_CLI_RECIPES.find((r) => r.id === "opencode");
  assert.ok(opencodeCurated);
  assert.equal(
    opencodeCurated.installOptions.some((o) => o.packageName === "opencode-ai"),
    false
  );
  assert.equal(opencodeCurated.preferRegistryDistribution, true);

  // Archived kimi legacy binary must NOT pollute curated kimi install extras
  assert.equal((curatedInstallExtras.get("kimi") ?? []).length, 0);

  // Preserved legacy IDs remain visible for existing users who explicitly configured them
  const preserved = buildCuratedWithRegistryEnrichment(registry, "darwin-aarch64", new Set(["foo-legacy"]));
  assert.deepEqual(
    preserved.dynamicRecipes.map((r) => r.id),
    ["foo-legacy"]
  );
});

test("compareSemverish and detectProviders pick the highest SemVer candidate and deduplicate identical canonical binaries", {
  skip: process.platform === "win32",
}, async (t) => {
  assert.equal(compareSemverish("opencode v2.5.1", "1.19.6"), 1);
  assert.equal(compareSemverish("1.19.6", "opencode v2.5.1"), -1);
  assert.equal(compareSemverish("2.5.1", "v2.5.1"), 0);
  assert.equal(compareSemverish("2026.12.10", "1.5.29"), 1);

  const dir = await makeTempDir(t, "veloom-cli-semver-");
  const oldBinDir = join(dir, "old-bin");
  const newBinDir = join(dir, "new-bin");
  const aliasDir = join(dir, "alias-bin");

  await makeExecutable(oldBinDir, "qwen", '#!/bin/sh\necho "qwen-code 0.9.0"\n');
  const newerBin = await makeExecutable(newBinDir, "qwen", '#!/bin/sh\necho "qwen-code 0.30.1"\n');
  await mkdir(aliasDir, { recursive: true });
  await symlink(newerBin, join(aliasDir, "qwen-compat"));

  const duplicateDyn: DynamicCliAgentRecipe = {
    id: "qwen-compat-alias",
    label: "Qwen Alias",
    vendor: "Test",
    description: "Alias pointing to same canonical binary",
    version: "0.30.1",
    website: null,
    iconUrl: null,
    repository: null,
    protocol: "acp-native",
    probeCommand: "qwen-compat",
    launchCommand: "qwen-compat",
    launchArgs: ["--acp"],
    installOptions: [],
  };

  const detected = await detectProviders(dir, undefined, {
    extraSearchDirs: [oldBinDir, newBinDir, aliasDir],
    dynamicRecipes: [duplicateDyn],
    onlyInstalledOrAdded: true,
    extraEnv: { PATH: `${oldBinDir}:${newBinDir}:${aliasDir}` },
  });

  const qwen = detected.find((p) => p.id === "qwen");
  assert.ok(qwen, "qwen must be detected");
  assert.equal(
    qwen.cliVersion,
    "qwen-code 0.30.1",
    "must prefer higher SemVer binary over earlier older PATH entry"
  );
  assert.equal(qwen.cliPath, newerBin);
  assert.equal(qwen.launchCommand, newerBin, "acp-native launchCommand must match the winning SemVer binary");
  assert.equal(
    detected.some((p) => p.id === "qwen-compat-alias"),
    false,
    "duplicate dynamic provider resolving to the same canonical binary realpath must be deduplicated"
  );
});

test("probeCliAuthStatus accurately detects OpenCode stored auth, missing auth, and v1/v2 DB schema conflict", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = await makeTempDir(t, "veloom-opencode-auth-probe-");

  const storedBin = await makeExecutable(
    dir,
    "opencode-stored",
    '#!/bin/sh\necho "OpenCode  Default                     stored"\n'
  );
  const resStored = await probeCliAuthStatus(
    { id: "opencode", cliInstalled: true, cliPath: storedBin },
    undefined,
    true
  );
  assert.equal(resStored.authStatus, "authenticated");
  assert.match(resStored.detail ?? "", /已登录 OpenCode/);

  const emptyBin = await makeExecutable(dir, "opencode-empty", "#!/bin/sh\nexit 0\n");
  const resEmpty = await probeCliAuthStatus(
    { id: "opencode", cliInstalled: true, cliPath: emptyBin },
    undefined,
    true
  );
  assert.equal(resEmpty.authStatus, "needs_login");

  const conflictBin = await makeExecutable(
    dir,
    "opencode-conflict",
    '#!/bin/sh\necho "Error: Unexpected error" >&2\necho "Database is not empty and has no session table" >&2\nexit 1\n'
  );
  const resConflict = await probeCliAuthStatus(
    { id: "opencode", cliInstalled: true, cliPath: conflictBin },
    undefined,
    true
  );
  assert.equal(resConflict.authStatus, "unknown");
  assert.match(resConflict.detail ?? "", /数据库版本冲突/);
});

test("spawnCliAuthProcess runs interactive CLI in a real PTY with raw keystrokes and exact exit code, and diagnoseCliAuthExit gives accurate diagnostics", async (t) => {
  const dir = await makeTempDir(t, "veloom-cli-pty-");
  const interactiveScript = await makeExecutable(
    dir,
    "mock-tui.mjs",
    `#!/usr/bin/env node
process.stdout.write("TTY=" + String(Boolean(process.stdout.isTTY)) + "\\n");
process.stdout.write("PROMPT_READY\\n");
process.stdin.setEncoding("utf8");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("go")) {
    process.stdout.write("ACCEPTED:" + buf.trim() + "\\n");
    process.exit(0);
  }
});
setTimeout(() => process.exit(42), 5000);
`
  );

  const handle = spawnCliAuthProcess({
    cliPath: interactiveScript,
    args: [],
    env: process.env,
    preferPty: true,
    cols: 90,
    rows: 24,
  });
  t.after(() => handle.kill());

  let output = "";
  let stderr = "";
  let sent = false;
  const exitCode = await new Promise<number | null>((resolve) => {
    handle.child.stderr?.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf8");
    });
    handle.child.stdout?.on("data", (buf: Buffer) => {
      output += buf.toString("utf8");
      if (!sent && output.includes("PROMPT_READY")) {
        sent = true;
        handle.resize(100, 30);
        handle.writeInput("go\r", true);
      }
    });
    handle.child.once("close", (code) => resolve(code));
  });

  assert.equal(exitCode, 0, `expected exit 0, got ${exitCode}; output=${output}; stderr=${stderr}`);
  assert.ok(output.includes("ACCEPTED:go"), `expected interactive raw keystroke echo; output=${output}`);
  if (handle.usePty) {
    assert.ok(output.includes("TTY=true"), `expected real PTY; output=${output}`);
  }

  // Diagnostic checks
  assert.equal(cliOutputAnnouncedBrowser("Opening browser: https://example.test"), true);
  assert.equal(cliOutputAnnouncedBrowser("Error: Unexpected error"), false);

  const dbDiag = diagnoseCliAuthExit({
    code: 1,
    signal: null,
    tailOutput: "Error: Unexpected error\n\nDatabase is not empty and has no session table\n",
    openedBrowser: false,
  });
  assert.match(dbDiag, /数据库版本冲突/);
  assert.ok(!dbDiag.includes("如已在浏览器完成授权"));

  const genericCrashDiag = diagnoseCliAuthExit({
    code: 1,
    signal: null,
    tailOutput: "Error: invalid API endpoint\n",
    openedBrowser: false,
  });
  assert.match(genericCrashDiag, /invalid API endpoint/);
  assert.ok(!genericCrashDiag.includes("如已在浏览器完成授权"));

  const browserDiag = diagnoseCliAuthExit({
    code: 1,
    signal: null,
    tailOutput: "waiting for callback",
    openedBrowser: true,
  });
  assert.match(browserDiag, /如已在浏览器完成授权/);
});
