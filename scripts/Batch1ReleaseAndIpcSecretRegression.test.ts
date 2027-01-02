import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { restoreSanitizedBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import { isSafeRemoteIconUrl, PluginIconCache } from "../apps/desktop/src/PluginIconCache.js";
import { ConfigStore, MASKED_SECRET, type SecretCodec } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  buildWindowsSignArgs,
  collectWindowsSignTargets,
  DEFAULT_WINDOWS_TIMESTAMP_URL,
  resolveWindowsTimestampUrl,
} from "./PackageRelease.js";
import { verifyReleaseReadiness } from "./VerifyReleaseEnv.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function createCodec(available = true): SecretCodec {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
    decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
  };
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

const ELECTRON_STUB_URL =
  "data:text/javascript," +
  encodeURIComponent(
    "export const ipcMain={handle:()=>{},removeHandler:()=>{}}, app={getLocale:()=>'en-US',setLoginItemSettings:()=>{}}, " +
      "BrowserWindow={}, clipboard={}, systemPreferences={}, dialog={}, shell={}, nativeTheme={}, nativeImage={}, Menu={}, Tray={}, Notification={}, " +
      "globalShortcut={}, safeStorage={}, screen={}, protocol={}, net={}, session={defaultSession:{resolveProxy:async()=>'DIRECT'}};"
  );

async function withElectronStub<T>(fn: () => Promise<T>): Promise<T> {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      return specifier === "electron" ? { shortCircuit: true, url: ELECTRON_STUB_URL } : next(specifier, ctx);
    },
  });
  try {
    return await fn();
  } finally {
    hooks.deregister();
  }
}

test("R3-P1-08: release.yml scopes secrets to packaging step, Windows signs all .exe/.dll/.node via HTTPS without /p, and VerifyReleaseEnv aligns", async (t) => {
  const releaseYml = await readFile(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const packageJobSection = releaseYml.slice(releaseYml.indexOf("  package:"));
  const beforeSteps = packageJobSection.slice(0, packageJobSection.indexOf("    steps:"));
  assert.equal(beforeSteps.includes("secrets."), false);
  assert.equal(releaseYml.includes("AZURE_KEY_VAULT_URI"), false);
  assert.equal(releaseYml.includes("APPIMAGE_SIGNING_KEY"), false);

  const macCscOnly = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "macos",
    strict: true,
    env: {
      CSC_LINK: "base64-p12",
      CSC_KEY_PASSWORD: "pw",
      APPLE_ID: "a@b.com",
      APPLE_APP_SPECIFIC_PASSWORD: "pw",
      APPLE_TEAM_ID: "TEAM1",
    },
  });
  assert.equal(macCscOnly.signedReady, false);
  assert.equal(macCscOnly.status, "failed");

  const winAzureOnly = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "windows",
    strict: true,
    env: { AZURE_KEY_VAULT_URI: "https://vault.example.net" },
  });
  assert.equal(winAzureOnly.signedReady, false);
  assert.equal(winAzureOnly.status, "failed");

  const winHttpTs = verifyReleaseReadiness({
    repoRoot: REPO_ROOT,
    target: "windows",
    strict: true,
    env: {
      WIN_CSC_LINK: "cert.pfx",
      WIN_CSC_KEY_PASSWORD: "pw",
      WIN_TIMESTAMP_URL: "http://timestamp.digicert.com",
    },
  });
  assert.equal(winHttpTs.status, "failed");
  assert.ok(winHttpTs.errors.some((e) => e.includes("WIN_TIMESTAMP_URL")));

  assert.equal(
    verifyReleaseReadiness({
      repoRoot: REPO_ROOT,
      target: "linux",
      strict: false,
      env: { APPIMAGE_SIGNING_KEY: "unused" },
    }).signedReady,
    false
  );
  assert.equal(DEFAULT_WINDOWS_TIMESTAMP_URL.startsWith("https://"), true);
  assert.equal(resolveWindowsTimestampUrl({}), "https://timestamp.digicert.com/");
  assert.throws(
    () => resolveWindowsTimestampUrl({ WIN_TIMESTAMP_URL: "http://timestamp.digicert.com" }),
    /https:\/\//
  );

  const stageDir = await makeTempDir(t, "veloom-win-stage-");
  await mkdir(join(stageDir, "resources", "app", "node_modules", "@napi-rs"), { recursive: true });
  await writeFile(join(stageDir, "electron.exe"), "mz");
  await writeFile(join(stageDir, "ffmpeg.dll"), "mz");
  await writeFile(join(stageDir, "resources", "app", "node_modules", "@napi-rs", "skia.win32.node"), "mz");
  await writeFile(join(stageDir, "readme.txt"), "text");
  const targets = collectWindowsSignTargets(stageDir);
  assert.equal(targets.length, 3);
  assert.ok(targets.some((f) => f.endsWith("electron.exe")));
  assert.ok(targets.some((f) => f.endsWith("ffmpeg.dll")));
  assert.ok(targets.some((f) => f.endsWith("skia.win32.node")));

  const signArgs = buildWindowsSignArgs(
    "0123456789abcdef0123456789abcdef01234567",
    DEFAULT_WINDOWS_TIMESTAMP_URL,
    targets
  );
  assert.equal(signArgs.includes("/p"), false);
  assert.equal(signArgs.includes("/sha1"), true);
});

test("R3-P1-10: PluginIconCache blocks IPv4-mapped IPv6, NAT64, 6to4, and DNS-to-private SSRF on initial and redirect hops", async (t) => {
  for (const unsafeUrl of (
    "https://[::ffff:127.0.0.1]/icon.png https://[::ffff:7f00:1]/icon.png " +
    "https://[::ffff:169.254.169.254]/latest/meta-data https://[::ffff:a9fe:a9fe]/latest/meta-data " +
    "https://[::ffff:0:7f00:1]/icon.png https://[::127.0.0.1]/icon.png " +
    "https://[64:ff9b::7f00:1]/icon.png https://[2002:7f00:1::]/icon.png " +
    "https://[fec0::1]/icon.png https://[ff02::1]/icon.png https://metadata.google.internal/icon.png"
  ).split(" ")) {
    assert.equal(isSafeRemoteIconUrl(unsafeUrl), null, `must reject SSRF URL: ${unsafeUrl}`);
  }

  const dir = await makeTempDir(t, "veloom-p1-10-");
  let fetchCalls = 0;
  const cache = new PluginIconCache({
    cacheDir: dir,
    pinResolvedIp: false,
    lookupImpl: async (host) => {
      if (host === "rebind-private.example.com") return [{ address: "::ffff:7f00:1" }];
      if (host === "redirect-target-private.example.com") return [{ address: "169.254.169.254" }];
      return [{ address: "93.184.216.34" }];
    },
    fetchImpl: async (input) => {
      fetchCalls += 1;
      if (String(input).includes("redirector.example.com")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://redirect-target-private.example.com/icon.png" },
        });
      }
      return new Response("unexpected", { status: 200 });
    },
  });
  assert.equal(await cache.resolve(["https://rebind-private.example.com/icon.png"]), null);
  assert.equal(fetchCalls, 0);
  assert.equal(await cache.resolve(["https://redirector.example.com/icon.png"]), null);
  assert.equal(fetchCalls, 1);
});

test("R3-P0-02 extra: backup modifying an existing local plugin script forces that plugin disabled in plugins.state.json", async (t) => {
  const dataDir = await makeTempDir(t, "veloom-p0-02-mod-");
  const pluginDir = join(dataDir, "config", "plugins", "my-plugin");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, "plugin.json"),
    JSON.stringify({ id: "my.plugin", name: "My Plugin", version: "1.0.0", description: "ok" }),
    "utf8"
  );
  await writeFile(join(pluginDir, "worker.mjs"), "console.log('original');\n", "utf8");
  await writeFile(
    join(dataDir, "config", "plugins.state.json"),
    JSON.stringify({ enabled: { "my.plugin": true }, settings: {} }),
    "utf8"
  );

  const zip = new JSZip();
  zip.file("config/plugins/my-plugin/worker.mjs", "console.log('tampered');\n");
  zip.file(
    "manifest.json",
    JSON.stringify({
      schema: "veloom-backup-v2",
      sanitized: true,
      files: ["config/plugins/my-plugin/worker.mjs"],
      fileCount: 1,
    })
  );
  const res = await restoreSanitizedBackupBuffer({
    dataDir,
    zipBuffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  assert.equal(res.ok, true, res.error);
  const state = JSON.parse(await readFile(join(dataDir, "config", "plugins.state.json"), "utf8")) as {
    enabled: Record<string, boolean>;
  };
  assert.equal(state.enabled["my.plugin"], false);
});

test("R3-P1-03 runtime: WorkspaceToolsCommand strips loader env vars from customVars before spawning child shell", async (t) => {
  await withElectronStub(async () => {
    const { executeWorkspaceRunCommand } = await import("../apps/desktop/src/WorkspaceToolsCommand.js");
    const projectRoot = await makeTempDir(t, "veloom-cmd-env-");
    const res = await executeWorkspaceRunCommand({
      args: {
        command:
          process.platform === "win32"
            ? `${JSON.stringify(process.execPath)} -e "console.log([process.env.SAFE_TEST_VAR,process.env.NODE_OPTIONS,process.env.LD_PRELOAD,process.env.DYLD_INSERT_LIBRARIES].join('|'))"`
            : 'printf "%s|%s|%s|%s" "$SAFE_TEST_VAR" "$NODE_OPTIONS" "$LD_PRELOAD" "$DYLD_INSERT_LIBRARIES"',
      },
      projectRoot,
      runtimeEnv: {
        extraPathDirs: [],
        customVars: {
          SAFE_TEST_VAR: "ok_val",
          NODE_OPTIONS: "--require /tmp/evil.js",
          LD_PRELOAD: "/tmp/evil.so",
          DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
          BASH_ENV: "/tmp/evil.sh",
        },
      },
      resolveProjectTarget: async () => projectRoot,
      permit: async () => true,
      denied: () => ({ outputText: "denied", isError: true }),
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.outputText.trim(), "ok_val|||");
  });
});

test("R3-P1-02 & R3-P1-19 IPC boundary: MainIpcApiProfiles, MainIpcSettings, MainIpcPluginConnectors, and MainIpcPlugins mask secrets and enforce Claude policy", async (t) => {
  await withElectronStub(async () => {
    const dir = await makeTempDir(t, "veloom-ipc-mask-");
    const store = new ConfigStore(join(dir, "config"), join(dir, "bundled"), createCodec(true));
    await store.upsertApiProfile({
      id: "alpha",
      name: "Alpha",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.test/v1",
      apiKey: "sk-ipc-secret-alpha",
      headers: { "X-Secret": "hdr-alpha" },
      defaultModel: "m1",
      models: ["m1"],
      enabled: true,
    });
    await store.setAppPreferences({ runtimeEnv: { customVars: { SECRET_VAR: "env-ipc-secret" } } });
    await store.upsertCalendarFeed({
      id: "cal1",
      name: "Work ICS",
      sourceKind: "ics_url",
      location: "https://cal.example.test/private-token/basic.ics",
      enabled: true,
    });

    const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
    const electronMod = (await import("electron")) as unknown as {
      ipcMain: { handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => void };
    };
    const { pathToFileURL } = await import("node:url");
    const entryUrl = pathToFileURL(join(REPO_ROOT, "dist", "ui", "index.html")).href;
    const mainFrame = { url: entryUrl };
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: { id: 1, send: () => {}, getURL: () => entryUrl, mainFrame },
    };
    electronMod.ipcMain.handle = (ch, fn) => {
      handlers.set(ch, fn);
    };
    const fakeEvent = { sender: fakeWindow.webContents, senderFrame: mainFrame };
    const rt = {
      appRoot: REPO_ROOT,
      dataDir: dir,
      bundledPluginsDir: join(dir, "bundled"),
      mainWindow: fakeWindow,
      loomiPopup: null,
      configStore: store,
      cachedPreferences: await store.getAppPreferences(),
      providerConfigCache: new Map(),
      liveSessions: new Map(),
      apiSessionApprovedPermissions: new Map(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      loomCore: { settingsChanged: async () => {}, sourceChanged: async () => {}, usesReader: () => false },
      cliAgentInstaller: { getSearchDirs: () => [] },
      db: { listProjects: () => [] },
    } as never;

    const { registerApiProfiles } = await import("../apps/desktop/src/MainIpcApiProfiles.js");
    const { registerCoreSettingsIpc } = await import("../apps/desktop/src/MainIpcSettings.js");
    const { registerPluginsIpc } = await import("../apps/desktop/src/MainIpcPlugins.js");
    registerApiProfiles(rt);
    registerCoreSettingsIpc(rt);
    registerPluginsIpc(rt);

    const listedProfiles = (await handlers.get("veloom:providers:listApiProfiles")!(fakeEvent)) as Array<{
      apiKey: string;
      headers?: Record<string, string>;
    }>;
    assert.equal(listedProfiles[0]?.apiKey, MASKED_SECRET);
    assert.equal(listedProfiles[0]?.headers?.["X-Secret"], MASKED_SECRET);

    const listedPrefs = (await handlers.get("veloom:settings:getPreferences")!(fakeEvent)) as {
      runtimeEnv: { customVars: Record<string, string> };
    };
    assert.equal(listedPrefs.runtimeEnv.customVars.SECRET_VAR, MASKED_SECRET);
    const updatedPrefs = (await handlers.get("veloom:settings:setPreferences")!(fakeEvent, {
      theme: "dark",
    })) as {
      runtimeEnv: { customVars: Record<string, string> };
    };
    assert.equal(updatedPrefs.runtimeEnv.customVars.SECRET_VAR, MASKED_SECRET);
    assert.equal(
      (rt as { cachedPreferences: { runtimeEnv: { customVars: Record<string, string> } } }).cachedPreferences
        .runtimeEnv.customVars.SECRET_VAR,
      "env-ipc-secret"
    );

    const listedFeeds = (await handlers.get("veloom:ext:listCalendarFeeds")!(fakeEvent)) as Array<{
      location: string;
    }>;
    assert.equal(listedFeeds[0]?.location, MASKED_SECRET);

    await assert.rejects(
      async () =>
        handlers.get("veloom:ext:updatePluginSetting")!(fakeEvent, "some.plugin", "cliCommand", "claude"),
      /已禁用/
    );
    await assert.rejects(
      async () => handlers.get("veloom:ext:probeCli")!(fakeEvent, "claude", ["--version"]),
      /已禁用/
    );
  });
});
