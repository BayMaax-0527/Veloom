import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createPlatformAdapter } from "../apps/desktop/src/PlatformAdapter.js";
import {
  CircuitOpenError,
  EndpointCircuitBreaker,
  extractStructuredJson,
  fetchWithResilience,
} from "../packages/acp-gateway/src/LlmResilience.js";
import {
  estimateModelCostUsd,
  findModelSpec,
  MODEL_REGISTRY,
  normalizeModelKey,
  resolveModelContextWindow,
  resolveModelThoughtLevels,
} from "../packages/shared/src/ModelRegistry.js";
import { checkRegexBaseline, MAX_CJK_REGEX_BASELINE } from "./CheckRegexBaseline.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function trashTempPath(targetPath: string): Promise<void> {
  if (!existsSync(targetPath)) return;
  await moveToSystemTrash(targetPath);
}

test("ModelRegistry resolves canonical IDs, aliases, provider prefixes, context windows, and USD cost", () => {
  assert.ok(MODEL_REGISTRY.length >= 15);
  assert.equal(normalizeModelKey("openai/gpt-4.1-20250414"), "gpt-4.1");
  assert.equal(normalizeModelKey("models/gemini-2.5-pro-latest"), "gemini-2.5-pro");

  const gpt41 = findModelSpec("openai/gpt-4.1-20250414");
  assert.equal(gpt41?.id, "gpt-4.1");
  assert.equal(gpt41?.contextWindow, 1_047_576);

  const gemini = findModelSpec("models/gemini-2.5-pro-latest");
  assert.equal(gemini?.id, "gemini-2.5-pro");
  assert.equal(resolveModelContextWindow("models/gemini-2.5-pro-latest"), 1_048_576);
  assert.equal(resolveModelContextWindow("unknown-custom-model", 64_000), 64_000);

  assert.equal(findModelSpec("claude-sonnet-4-5-20250929"), null);
  assert.deepEqual(resolveModelThoughtLevels("gemini-2.5-flash"), ["off", "low", "medium", "high"]);
  assert.deepEqual(resolveModelThoughtLevels("custom-model", "gemini"), ["off", "low", "medium", "high"]);
  assert.deepEqual(resolveModelThoughtLevels("custom-model", "openai-compatible"), []);

  // gpt-5: input $1.25/M, cachedInput $0.125/M, output $10.00/M
  const cost = estimateModelCostUsd("gpt-5", {
    inputTokens: 1_000_000,
    cachedTokens: 500_000,
    outputTokens: 100_000,
  });
  // uncached 500k * 1.25 + cached 500k * 0.125 + output 100k * 10 = 0.625 + 0.0625 + 1.0 = 1.6875
  assert.equal(cost, 1.6875);
  assert.equal(estimateModelCostUsd("unknown-model", { inputTokens: 1000, outputTokens: 500 }), null);
});

test("EndpointCircuitBreaker transitions closed -> open -> half_open -> closed/open accurately", () => {
  let now = 1_000;
  const breaker = new EndpointCircuitBreaker({
    failureThreshold: 2,
    cooldownMs: 5_000,
    now: () => now,
  });
  const url = "https://api.example.test/v1/chat/completions";

  assert.equal(breaker.getState(url).status, "closed");
  breaker.recordFailure(url);
  assert.equal(breaker.getState(url).status, "closed");
  breaker.recordFailure(url);
  assert.equal(breaker.getState(url).status, "open");

  assert.throws(() => breaker.beforeRequest(url), CircuitOpenError);

  now += 5_000;
  assert.equal(breaker.getState(url).status, "half_open");
  // First probe allowed
  breaker.beforeRequest(url);
  // Concurrent second probe blocked while first half-open probe is in flight
  assert.throws(() => breaker.beforeRequest(url), CircuitOpenError);

  // Failure during half-open immediately re-opens circuit
  breaker.recordFailure(url);
  assert.equal(breaker.getState(url).status, "open");

  // Cooldown again, then success closes circuit
  now += 5_000;
  breaker.beforeRequest(url);
  breaker.recordSuccess(url);
  assert.equal(breaker.getState(url).status, "closed");
  assert.equal(breaker.getState(url).consecutiveFailures, 0);
});

test("fetchWithResilience opens circuit on retryable upstream faults without blaming AbortError", async () => {
  let now = 10_000;
  const breaker = new EndpointCircuitBreaker({
    failureThreshold: 2,
    cooldownMs: 3_000,
    now: () => now,
  });
  const url = "https://llm.example.test/v1/messages";

  let callCount = 0;
  const failingFetch: typeof fetch = async () => {
    callCount += 1;
    return new Response("upstream unavailable", { status: 503 });
  };

  // Two turns with maxRetries: 0 should trip the breaker
  const r1 = await fetchWithResilience({
    url,
    init: {},
    providerName: "MockLLM",
    fetchImpl: failingFetch,
    maxRetries: 0,
    breaker,
  });
  assert.equal(r1.status, 503);
  const r2 = await fetchWithResilience({
    url,
    init: {},
    providerName: "MockLLM",
    fetchImpl: failingFetch,
    maxRetries: 0,
    breaker,
  });
  assert.equal(r2.status, 503);
  assert.equal(breaker.getState(url).status, "open");

  // Third call fails fast without invoking fetchImpl
  await assert.rejects(
    () =>
      fetchWithResilience({
        url,
        init: {},
        providerName: "MockLLM",
        fetchImpl: failingFetch,
        maxRetries: 0,
        breaker,
      }),
    CircuitOpenError
  );
  assert.equal(callCount, 2);

  // Advance to half-open, simulate local user abort -> must NOT count as upstream failure
  now += 3_000;
  const abortController = new AbortController();
  const abortError = new Error("aborted");
  abortError.name = "AbortError";
  abortController.abort(abortError);
  const abortingFetch: typeof fetch = async () => {
    throw abortError;
  };
  await assert.rejects(
    () =>
      fetchWithResilience({
        url,
        init: {},
        providerName: "MockLLM",
        signal: abortController.signal,
        fetchImpl: abortingFetch,
        maxRetries: 0,
        breaker,
      }),
    (err: unknown) => err instanceof Error && err.name === "AbortError"
  );
  assert.equal(breaker.getState(url).status, "half_open");
  assert.equal(breaker.getState(url).consecutiveFailures, 2);
});

test("extractStructuredJson repairs fenced/prose-wrapped JSON, trailing commas, and validates Zod schemas", () => {
  const schema = z.object({
    title: z.string(),
    tags: z.array(z.string()),
    note: z.string(),
  });

  // Clean JSON
  const clean = extractStructuredJson('{"title":"ok","tags":["a"],"note":"hi"}', { schema });
  assert.equal(clean.ok, true);
  if (clean.ok) {
    assert.equal(clean.repaired, false);
    assert.equal(clean.value.title, "ok");
  }

  // BOM + conversational prose + fenced JSON + trailing commas + tricky commas/braces inside strings
  const messy = `\uFEFFSure, here is the structured output:\n\`\`\`json\n{\n  "title": "Plan {v1}, ready",\n  "tags": ["alpha", "beta",],\n  "note": "keep, trailing, inside, string,]",\n}\n\`\`\`\nHope this helps!`;
  const repaired = extractStructuredJson(messy, { schema });
  assert.equal(repaired.ok, true);
  if (repaired.ok) {
    assert.equal(repaired.repaired, true);
    assert.equal(repaired.value.title, "Plan {v1}, ready");
    assert.deepEqual(repaired.value.tags, ["alpha", "beta"]);
    assert.equal(repaired.value.note, "keep, trailing, inside, string,]");
  }

  // Schema mismatch fails cleanly
  const bad = extractStructuredJson('{"title": 123}', { schema });
  assert.equal(bad.ok, false);
});

test("CheckRegexBaseline enforces the frozen CJK regex burn-down ceiling", () => {
  const live = checkRegexBaseline(REPO_ROOT, MAX_CJK_REGEX_BASELINE);
  assert.equal(
    live.exceeded,
    false,
    `Expected <= ${MAX_CJK_REGEX_BASELINE} CJK regexes, got ${live.totalCjkRegexes}`
  );
  assert.ok(live.scannedFiles > 400);
  assert.ok(live.topFiles.length > 0);

  // Confirm guard triggers if ceiling is artificially lowered
  const tight = checkRegexBaseline(REPO_ROOT, Math.max(0, live.totalCjkRegexes - 1));
  assert.equal(tight.exceeded, true);
});

test("PlatformAdapter normalizes darwin, win32, and linux behaviors deterministically", () => {
  const mac = createPlatformAdapter("darwin", { SHELL: "/bin/zsh" }, "/Users/tester");
  assert.equal(mac.isMac, true);
  assert.equal(mac.pathDelimiter, ":");
  assert.equal(mac.whichCommand, "/usr/bin/which");
  assert.equal(mac.supportsTrafficLights, true);
  assert.equal(mac.supportsLoginItemSettings, true);
  assert.equal(mac.titleBarStyle, "hiddenInset");
  assert.deepEqual(mac.trafficLightPosition, { x: 16, y: 14 });
  assert.equal(mac.needsWindowIcon, false);
  assert.ok(mac.extraSystemBinDirs().includes("/opt/homebrew/bin"));
  assert.equal(mac.formatShortcutDisplay("CommandOrControl+Shift+L"), "⌘+⇧+L");

  const win = createPlatformAdapter(
    "win32",
    {
      LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local",
      APPDATA: "C:\\Users\\t\\AppData\\Roaming",
      COMSPEC: "cmd.exe",
    },
    "C:\\Users\\t"
  );
  assert.equal(win.isWindows, true);
  assert.equal(win.pathDelimiter, ";");
  assert.equal(win.whichCommand, "where");
  assert.equal(win.supportsTrafficLights, false);
  assert.equal(win.supportsLoginItemSettings, true);
  assert.equal(win.titleBarStyle, "default");
  assert.equal(win.needsWindowIcon, true);
  assert.deepEqual(win.executableCandidates("codex"), ["codex", "codex.exe", "codex.cmd", "codex.bat"]);
  assert.deepEqual(win.executableCandidates("codex.EXE"), ["codex.EXE"]);
  assert.equal(win.normalizePathForCompare("C:/Repo/File.TS"), "c:\\repo\\file.ts");
  assert.equal(win.formatShortcutDisplay("CmdOrCtrl+Option+K"), "Ctrl+Alt+K");
  assert.equal(win.defaultShell(), "cmd.exe");

  const linux = createPlatformAdapter("linux", {}, "/home/tester");
  assert.equal(linux.isLinux, true);
  assert.equal(linux.whichCommand, "which");
  assert.equal(linux.supportsLoginItemSettings, false);
  assert.equal(
    linux.supportsSecureKeyring({
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "basic_text",
    }),
    false
  );
  assert.equal(
    linux.supportsSecureKeyring({
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
    }),
    true
  );
  assert.equal(linux.defaultShell(), "/bin/bash");
});

test("VerifyReleaseEnv validates semver, strict signing credentials, HTTPS feed URLs, and tag parity", async () => {
  // Dev non-strict check against live repo succeeds with warnings when unsigned
  const devReport = verifyReleaseReadiness({ repoRoot: REPO_ROOT, target: "macos", strict: false, env: {} });
  assert.equal(devReport.status, "ok");
  assert.equal(devReport.signedReady, false);
  assert.ok(devReport.warnings.length > 0);

  // Strict macOS fails without signing/notarization env vars
  const strictMacFail = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: true,
    env: {},
  });
  assert.equal(strictMacFail.status, "failed");
  assert.ok(strictMacFail.errors.length >= 2);

  // Strict macOS passes with valid credentials + HTTPS update feed + matching tag
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
  const strictMacOk = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: true,
    expectedTag: `v${pkg.version}`,
    env: {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Veloom (TEAM12345)",
      APPLE_ID: "dev@example.com",
      APPLE_APP_SPECIFIC_PASSWORD: "app-pw",
      APPLE_TEAM_ID: "TEAM12345",
      VELOOM_UPDATE_FEED_URL: "https://updates.veloom.dev/stable",
    },
  });
  assert.equal(strictMacOk.status, "ok");
  assert.equal(strictMacOk.signedReady, true);
  assert.equal(strictMacOk.notarizationReady, true);

  // Non-HTTPS update feed and tag mismatch must fail
  const badFeedAndTag = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "windows",
    strict: false,
    expectedTag: "v99.0.0",
    env: {
      VELOOM_UPDATE_FEED_URL: "http://insecure.example.com/feed",
    },
  });
  assert.equal(badFeedAndTag.status, "failed");
  assert.ok(badFeedAndTag.errors.some((e) => e.includes("https://")));
  assert.ok(badFeedAndTag.errors.some((e) => e.includes("v99.0.0")));

  // Invalid semver in temp repo fails cleanly (and temp dir is trashed)
  const tempDir = mkdtempSync(join(tmpdir(), "veloom-release-preflight-"));
  try {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "bad", version: "not-semver" }));
    const invalidPkg = verifyReleaseReadiness({ repoRoot: tempDir, target: "linux", strict: false, env: {} });
    assert.equal(invalidPkg.status, "failed");
    assert.ok(invalidPkg.errors.some((e) => e.includes("Invalid semver")));
  } finally {
    await trashTempPath(tempDir);
  }
});

test("Wave 4 structural budgets: MainRuntime, UseAppState, and UI index chunk stay within bounds", () => {
  const mainRuntimeLines = readFileSync(join(REPO_ROOT, "apps/desktop/src/MainRuntime.ts"), "utf8").split(
    "\n"
  ).length;
  const useAppStateLines = readFileSync(join(REPO_ROOT, "packages/ui/src/app/UseAppState.ts"), "utf8").split(
    "\n"
  ).length;

  assert.ok(mainRuntimeLines < 600, `MainRuntime.ts should stay < 600 lines (got ${mainRuntimeLines})`);
  assert.ok(useAppStateLines < 650, `UseAppState.ts should stay < 650 lines (got ${useAppStateLines})`);

  const assetsDir = join(REPO_ROOT, "dist/ui/assets");
  if (existsSync(assetsDir)) {
    const indexJs = readdirSync(assetsDir).find((name) => /^index-.*\.js$/.test(name));
    assert.ok(indexJs, "Expected built dist/ui/assets/index-*.js chunk");
    const sizeKb = statSync(join(assetsDir, indexJs)).size / 1024;
    assert.ok(sizeKb < 900, `Expected UI entry chunk < 900 kB, got ${sizeKb.toFixed(1)} kB`);
  }
});
