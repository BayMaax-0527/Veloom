import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CURATED_CLI_RECIPES,
  buildCuratedWithRegistryEnrichment,
  detectProviders,
  fetchDynamicAcpRegistry,
  isSafeExternalAuthUrl,
  parseAuthSignals,
  probeCliAuthStatus,
  type AcpRegistryAgentRaw,
} from "../packages/acp-gateway/src/Index.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";

async function makeMockExecutable(dir: string, name: string, scriptBody: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

test("ACP catalog deduplicates flagship vendors and enriches curated binary installs", () => {
  const sampleRegistry: AcpRegistryAgentRaw[] = [
    {
      id: "antigravity-acp",
      name: "Antigravity",
      version: "1.0.0",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://example.com/agy-darwin-arm64.tar.gz",
            cmd: "./agy",
            args: ["acp"],
            sha256: "abc1230000000000000000000000000000000000000000000000000000000000",
          },
        },
      },
    },
    {
      id: "codex-acp",
      name: "Codex CLI",
      version: "0.9.0",
      distribution: {
        npx: { package: "@agentclientprotocol/codex-acp@0.9.0" },
      },
    },
    {
      id: "qwen-code",
      name: "Qwen Code",
      version: "0.14.0",
      distribution: {
        npx: { package: "@qwen-code/qwen-code@0.14.0", args: ["--acp"] },
      },
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      version: "0.72.0",
      distribution: {
        npx: { package: "@google/gemini-cli@0.72.0", args: ["--acp"] },
      },
    },
    {
      id: "cline",
      name: "Cline",
      version: "2.3.0",
      description: "Autonomous coding agent",
      authors: ["Cline Bot Inc."],
      website: "https://cline.bot",
      distribution: {
        npx: { package: "cline@2.3.0", args: ["--acp"] },
      },
    },
    {
      id: "goose",
      name: "Goose",
      version: "1.2.0",
      description: "Open-source developer agent",
      authors: ["Block"],
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive: "https://example.com/goose-darwin-arm64.zip",
            cmd: "./goose",
            args: ["acp"],
          },
        },
      },
    },
    {
      id: "mistral-vibe",
      name: "Mistral Vibe",
      version: "0.4.0",
      authors: ["Mistral AI"],
      distribution: {
        uvx: { package: "mistral-vibe", args: ["acp"] },
      },
    },
  ];

  const { curatedInstallExtras, dynamicRecipes } = buildCuratedWithRegistryEnrichment(
    sampleRegistry,
    "darwin-aarch64"
  );

  assert.equal(CURATED_CLI_RECIPES.length, 6);
  assert.equal(
    CURATED_CLI_RECIPES.some((r) => r.id === "gemini" || r.id === "claude"),
    false
  );
  const agyExtras = curatedInstallExtras.get("antigravity") ?? [];
  assert.equal(agyExtras.length, 1);
  assert.equal(agyExtras[0].kind, "binary_archive");
  assert.equal(agyExtras[0].binarySha256, "abc1230000000000000000000000000000000000000000000000000000000000");

  const dynamicIds = dynamicRecipes.map((r) => r.id);
  assert.deepEqual(dynamicIds, ["cline", "goose", "mistral-vibe"]);
  assert.equal(dynamicIds.includes("gemini"), false);
  assert.equal(dynamicRecipes[0].installOptions[0].packageName, "cline@2.3.0");
  assert.equal(dynamicRecipes[0].launchArgs[0], "--acp");
  assert.equal(dynamicRecipes[1].installOptions[0].kind, "binary_archive");
  assert.equal(dynamicRecipes[2].installOptions[0].kind, "uvx");
});

test("fetchDynamicAcpRegistry caches live responses and falls back gracefully offline", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-acp-reg-"));
  const cachePath = join(workDir, "acp-registry-cache.json");
  try {
    let callCount = 0;
    const mockFetch: typeof fetch = (async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          version: "1.0.0",
          agents: [
            {
              id: "cline",
              name: "Cline",
              version: "2.3.0",
              distribution: { npx: { package: "cline@2.3.0", args: ["--acp"] } },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const live = await fetchDynamicAcpRegistry({ cachePath, fetchImpl: mockFetch });
    assert.equal(live.status, "live");
    assert.equal(live.agents.length, 1);
    assert.equal(callCount, 1);

    // Within TTL should serve from local cache without hitting network
    const cached = await fetchDynamicAcpRegistry({ cachePath, fetchImpl: mockFetch });
    assert.equal(cached.status, "cache");
    assert.equal(cached.agents.length, 1);
    assert.equal(callCount, 1);

    // Offline forceRefresh falls back to stale cache cleanly
    const failingFetch: typeof fetch = (async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch;
    const fallback = await fetchDynamicAcpRegistry({
      cachePath,
      forceRefresh: true,
      fetchImpl: failingFetch,
    });
    assert.equal(fallback.status, "cache");
    assert.equal(fallback.agents.length, 1);
    assert.match(fallback.error ?? "", /ENOTFOUND/);

    // Offline without cache returns offline status
    const coldOffline = await fetchDynamicAcpRegistry({
      cachePath: join(workDir, "missing.json"),
      fetchImpl: failingFetch,
    });
    assert.equal(coldOffline.status, "offline");
    assert.equal(coldOffline.agents.length, 0);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("detectProviders resolves custom install directories, omits uninstalled CLIs when filtered, and honors hidden flags", {
  skip: process.platform === "win32",
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-cli-detect-"));
  const customDir = join(workDir, "custom-cli-root");
  const npmBinDir = join(customDir, "node_modules", ".bin");
  try {
    await makeMockExecutable(npmBinDir, "qwen", 'echo "qwen-code 0.14.1"');
    await makeMockExecutable(npmBinDir, "cline", 'echo "cline 2.3.0"');

    const { dynamicRecipes } = buildCuratedWithRegistryEnrichment([
      {
        id: "cline",
        name: "Cline",
        version: "2.3.0",
        distribution: { npx: { package: "cline@2.3.0", args: ["--acp"] } },
      },
    ]);

    const detected = await detectProviders(
      workDir,
      {
        gemini: {
          addedByUser: true,
          label: "Gemini CLI",
          launchArgs: ["--acp"],
        },
        cline: {
          installDir: customDir,
          addedByUser: true,
          label: "Cline",
          vendor: "Cline Bot",
          launchArgs: ["--acp"],
        },
      },
      {
        extraSearchDirs: [customDir],
        hiddenProviderIds: ["qwen"],
        dynamicRecipes,
        onlyInstalledOrAdded: true,
      }
    );

    const qwen = detected.find((p) => p.id === "qwen");
    const cline = detected.find((p) => p.id === "cline");
    assert.ok(qwen, "qwen installed in custom dir must be detected");
    assert.equal(qwen.cliInstalled, true);
    assert.equal(qwen.ready, true);
    assert.equal(qwen.hidden, true);
    assert.equal(qwen.cliVersion, "qwen-code 0.14.1");

    assert.ok(cline, "dynamic registry agent installed in custom dir must be detected");
    assert.equal(cline.cliInstalled, true);
    assert.equal(cline.ready, true);
    assert.equal(cline.hidden, false);
    assert.deepEqual(cline.launchArgs, ["--acp"]);
    assert.equal(
      detected.some((p) => p.id === "gemini"),
      false,
      "retired gemini CLI must never resurface"
    );

    // Verify every entry returned with onlyInstalledOrAdded is installed or explicitly added
    for (const p of detected) {
      assert.equal(p.cliInstalled || p.managedByVeloom, true);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("ConfigStore persists hiddenCliProviders, cliInstallDir, and extended cliOverrides cleanly", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-cli-prefs-"));
  const configDir = join(workDir, "config");
  const pluginsDir = join(workDir, "plugins");
  await mkdir(pluginsDir, { recursive: true });
  try {
    const store = new ConfigStore(configDir, pluginsDir);
    const updated = await store.setAppPreferences({
      cliInstallDir: "/Users/example/my-cli-tools",
      hiddenCliProviders: ["codex", "qwen", "codex"],
      cliOverrides: {
        cline: {
          installDir: "/Users/example/my-cli-tools",
          addedByUser: true,
          label: "Cline",
          vendor: "Cline Bot",
          launchArgs: ["--acp"],
        },
      },
    });

    assert.equal(updated.cliInstallDir, "/Users/example/my-cli-tools");
    assert.deepEqual(updated.hiddenCliProviders, ["codex", "qwen"]);
    assert.equal(updated.cliOverrides.cline?.addedByUser, true);
    assert.deepEqual(updated.cliOverrides.cline?.launchArgs, ["--acp"]);

    // Updating cliPath preserves installDir / addedByUser metadata
    const patched = await store.setAppPreferences({
      cliOverrides: {
        cline: { cliPath: "/Users/example/my-cli-tools/bin/cline" },
      },
    });
    assert.equal(patched.cliOverrides.cline?.cliPath, "/Users/example/my-cli-tools/bin/cline");
    assert.equal(patched.cliOverrides.cline?.installDir, "/Users/example/my-cli-tools");
    assert.equal(patched.cliOverrides.cline?.addedByUser, true);

    // Reload from disk with fresh ConfigStore
    const reloaded = await new ConfigStore(configDir, pluginsDir).getAppPreferences();
    assert.equal(reloaded.cliInstallDir, "/Users/example/my-cli-tools");
    assert.deepEqual(reloaded.hiddenCliProviders, ["codex", "qwen"]);
    assert.equal(reloaded.cliOverrides.cline?.label, "Cline");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("parseAuthSignals strips ANSI/OSC escapes, captures official OAuth URL & device code, and enforces URL safety", () => {
  const ansiOutput =
    "\x1b[32mOpen this URL in your browser:\x1b[0m \x1b]8;;https://github.com/login/device\x07https://github.com/login/device.\x1b]8;;\x07\n" +
    "Enter one-time code: \x1b[1mWXYZ-9876\x1b[0m\n";
  const parsed = parseAuthSignals(ansiOutput);
  assert.equal(parsed.authUrl, "https://github.com/login/device");
  assert.equal(parsed.deviceCode, "WXYZ-9876");

  // Standalone device code line without false-matching dates
  const standalone = parseAuthSignals("Date: 2026-12-07\nAB12-CD34\n");
  assert.equal(standalone.deviceCode, "AB12-CD34");

  // Strict external URL validation
  assert.equal(isSafeExternalAuthUrl("https://auth.openai.com/authorize?client=1"), true);
  assert.equal(isSafeExternalAuthUrl("http://127.0.0.1:1455/callback"), true);
  assert.equal(isSafeExternalAuthUrl("http://localhost:8080/auth"), true);
  assert.equal(isSafeExternalAuthUrl("http://insecure.example.com/login"), false);
  assert.equal(isSafeExternalAuthUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalAuthUrl("file:///etc/passwd"), false);
});

test("probeCliAuthStatus classifies official codex login status and blocks claude by policy", {
  skip: process.platform === "win32",
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-cli-auth-probe-"));
  try {
    const codexLoggedIn = await makeMockExecutable(workDir, "codex-ok", 'echo "Logged in using ChatGPT"');
    const codexLoggedOut = await makeMockExecutable(workDir, "codex-no", 'echo "Not logged in" >&2; exit 1');
    const claudeLoggedOut = await makeMockExecutable(workDir, "claude-no", "echo '{\"loggedIn\": false}'");

    const resOk = await probeCliAuthStatus({
      id: "codex",
      cliInstalled: true,
      cliPath: codexLoggedIn,
    });
    assert.equal(resOk.authStatus, "authenticated");
    assert.match(resOk.detail ?? "", /ChatGPT/);

    const resNo = await probeCliAuthStatus({
      id: "codex",
      cliInstalled: true,
      cliPath: codexLoggedOut,
    });
    assert.equal(resNo.authStatus, "needs_login");

    const claudeBlocked = await probeCliAuthStatus({
      id: "claude",
      cliInstalled: true,
      cliPath: claudeLoggedOut,
    });
    assert.equal(claudeBlocked.authStatus, "unknown");
    assert.match(claudeBlocked.detail ?? "", /已禁用/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
