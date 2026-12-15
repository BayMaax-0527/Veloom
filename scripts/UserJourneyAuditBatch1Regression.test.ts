import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { coreProvider } from "../apps/desktop/src/CoreProvider.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import {
  detectProviders,
  invalidateCliAuthCache,
  markCliAuthNeedsLogin,
  probeCliAuthStatus,
} from "../packages/acp-gateway/src/Index.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

test("Batch 1 (P0-6 + P1-14): IpcSchemas accepts QuickInbox local file/image payloads and real spreadsheet/search/preferences patches", () => {
  const quickSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:quickInbox:submit"];
  assert.ok(quickSchema);
  assert.equal(
    quickSchema.safeParse([
      {
        projectId: "p1",
        domainScope: "work",
        text: "速记带本地文件",
        images: [{ fileName: "shot.png", mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }],
        files: [{ path: "/tmp/contract.pdf", copyToProject: true }],
      },
    ]).success,
    true
  );
  assert.equal(quickSchema.safeParse([{ files: [{ path: "" }] }]).success, false);

  const sheetSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:files:readSpreadsheet"];
  assert.ok(sheetSchema);
  assert.equal(
    sheetSchema.safeParse([
      "/tmp/proj/data.xlsx",
      "/tmp/proj",
      { kind: "spreadsheet", sheet: "预算", row: 3, column: 2 },
    ]).success,
    true
  );

  const searchSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:files:searchContent"];
  assert.ok(searchSchema);
  assert.equal(
    searchSchema.safeParse([
      "/tmp/proj",
      "医院",
      { caseSensitive: true, regex: false, glob: "*.md,*.ts", maxMatches: 120 },
    ]).success,
    true
  );

  const prefsSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:settings:setPreferences"];
  assert.ok(prefsSchema);
  assert.equal(
    prefsSchema.safeParse([
      {
        onboardingCompleted: true,
        speech: { engine: "local_sensevoice", injectLoomGlossary: true },
        autoBackup: { enabled: true, intervalDays: 7, maxCopies: 5 },
        budget: { dailyLimitUsd: 10, monthlyLimitUsd: 100, pauseBackgroundOnLimit: true },
      },
    ]).success,
    true
  );
});

test("Batch 1 (P1-15): Unauthenticated CLI providers report ready=false with needs_login, and runtime auth failure marks needs_login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-batch1-cli-"));
  try {
    invalidateCliAuthCache();
    const isWin = process.platform === "win32";
    const fakeCodex = join(dir, isWin ? "codex.cmd" : "codex");
    if (isWin) {
      writeFileSync(
        fakeCodex,
        [
          "@echo off",
          'if "%~1"=="--version" (',
          "  echo codex 0.99.0",
          "  exit /b 0",
          ")",
          'if "%~1"=="login" if "%~2"=="status" (',
          "  echo Not logged in. Run codex login",
          "  exit /b 1",
          ")",
          "exit /b 0",
          "",
        ].join("\r\n"),
        "utf8"
      );
    } else {
      writeFileSync(
        fakeCodex,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "codex 0.99.0"
  exit 0
fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "Not logged in. Run codex login"
  exit 1
fi
exit 0
`,
        "utf8"
      );
      chmodSync(fakeCodex, 0o755);
    }

    const detected = await detectProviders(
      dir,
      {
        codex: {
          cliPath: fakeCodex,
          launchCommand: fakeCodex,
          protocol: "acp-native",
          addedByUser: true,
        },
      },
      { onlyInstalledOrAdded: true, includeAuthStatus: true }
    );
    const codex = detected.find((p) => p.id === "codex");
    assert.ok(codex);
    assert.equal(codex.cliInstalled, true);
    assert.equal(codex.authStatus, "needs_login");
    assert.equal(codex.ready, false);

    // CoreProvider also describes needs_login accurately instead of treating it as ready
    const plan = coreProvider(
      {
        defaultProviderId: "codex",
        defaultModelId: null,
        defaultThoughtLevel: null,
        loomBackgroundProviderId: null,
        loomBackgroundModelId: null,
      },
      [],
      [codex]
    );
    assert.match(plan.unavailable ?? "", /尚未登录授权/);

    // Runtime auth failure forces needs_login cache hit until invalidated
    invalidateCliAuthCache("opencode");
    markCliAuthNeedsLogin("opencode", "Authentication required");
    const forced = await probeCliAuthStatus({
      id: "opencode",
      cliInstalled: true,
      cliPath: fakeCodex,
    });
    assert.equal(forced.authStatus, "needs_login");
    assert.match(forced.detail ?? "", /Authentication required/);
  } finally {
    invalidateCliAuthCache();
    await moveToSystemTrash(dir).catch(() => {});
  }
});
