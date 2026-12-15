import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { outputPath, runtimeManifest } from "./PackageDesktop.js";
import {
  allowedDependency,
  bundledPlugins,
  checkContent,
  desktopEntries,
  requireFile,
  uiFiles,
} from "./PackageDesktopAssets.js";
import { developmentName, prepareDevelopmentSession, profilePath } from "./PackageDesktopProfile.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));

test("development packaging accepts only explicit new direct output locations", () => {
  const base = join(root, "成果输出");
  const child = join(base, "验收 A");
  assert.equal(outputPath(["--output", child], base), child);
  for (const args of [
    [],
    ["--output"],
    ["--output", base],
    ["--output", child, "--force"],
    ["--output", child + "/.."],
    ["--output", join(child, "nested")],
    ["--output", join(base, ".hidden")],
    ["--output", "relative"],
    ["--output", base + "other/child"],
    ["--output", join(base, "bad\nname")],
  ])
    assert.throws(() => outputPath(args, base));
  const manifest = runtimeManifest("0.1.0-alpha.1");
  assert.equal(manifest.main, "DevStart.js");
  assert.notEqual(manifest.name, "veloom");
  assert.match(manifest.productName, /开发.*未公证/);
  assert.equal("scripts" in manifest, false);
  assert.throws(() => runtimeManifest("0.1.0\nnot-version"));
});

test("development package traces referenced Vite workers and lazy chunks without directory copies", () => {
  const source = new Map([
    ["dist/ui/index.html", '<script src="./assets/index-abc12345.js"></script>'],
    ["dist/ui/assets/index-abc12345.js", 'import("./editor-abc12_-5.js");'],
    [
      "dist/ui/assets/editor-abc12_-5.js",
      'let worker = \x60./pdf.worker.min-45_-7890.mjs\x60;import("./index-abc12345.js");',
    ],
    ["dist/ui/assets/pdf.worker.min-45_-7890.mjs", "postMessage(1)"],
    ["dist/ui/assets/unreferenced-00000000.js", "private"],
    ["dist/ui/assets/server.env", "private"],
  ]);
  const files = uiFiles((path) => {
    assert.ok(source.has(path));
    return source.get(path)!;
  });
  assert.equal(files.length, 6);
  assert.ok(files.includes("dist/ui/assets/pdf.worker.min-45_-7890.mjs"));
  assert.ok(files.every((file) => !/unreferenced|server\.env/.test(file)));
  assert.throws(() => uiFiles(() => "<html></html>"));
});

test("packaged roots cover Office, MCP, bundled connectors and their skills", () => {
  assert.ok(desktopEntries.includes("dist/desktop/CoreOfficeWorker.js"));
  assert.ok(desktopEntries.includes("dist/workspace-mcp/relay.js"));
  assert.equal(bundledPlugins.filter((file) => file.endsWith("/plugin.json")).length, 6);
  assert.equal(bundledPlugins.filter((file) => file.endsWith("/SKILL.md")).length, 4);
  for (const file of bundledPlugins) assert.ok(existsSync(requireFile(root, file)));
  for (const file of ["../package.json", "/etc/hosts", ".git/config", "plugins", "dist/../package.json"]) {
    assert.throws(() => requireFile(root, file));
  }
  if (process.platform === "darwin") {
    assert.throws(() =>
      requireFile(root, "node_modules/electron/dist/Electron.app/Contents/Frameworks/Mantle.framework/Mantle")
    );
  }
});

test("packaging permits only selected runtime modules and rejects credentials without echoing them", () => {
  for (const file of ["lib/reader.mjs", "index.js", "index.cjs", "refs/data.json", "LICENSE.txt"]) {
    assert.equal(allowedDependency("node_modules/module/" + file), true);
  }
  for (const file of [
    "test/a.js",
    "fixtures/item.json",
    "user.key",
    "data.sqlite",
    ".env",
    ".bin/tool",
    "__tests__/foo.cjs",
    "examples/demo.mjs",
    "reader.test.js",
    "x.map",
    "key.pem",
    "secrets.log",
    "../info.json",
    "evil.node",
    "\\other.js",
  ]) {
    assert.equal(allowedDependency("node_modules/module/" + file), false, file);
  }
  assert.equal(allowedDependency("dist/main.js"), false);
  const fake = "sk-" + "0".repeat(32);
  assert.throws(
    () => checkContent("input.js", fake),
    (e: Error) => !e.message.includes(fake) && e.message.includes("input.js")
  );
  assert.throws(() => checkContent("input.js", "-----BEGIN " + "PRIVATE KEY-----"));
});

test("normal launches and service restarts use a development profile, smoke demands temporary storage", () => {
  assert.equal(
    profilePath(false, "", root, tmpdir()),
    join(root, "Library", "Application Support", developmentName)
  );
  assert.throws(() => profilePath(false, root, root, tmpdir()));
  assert.throws(() => profilePath(true, "", root, tmpdir()));
  assert.throws(() => profilePath(true, "relative", root, tmpdir()));
  if (process.platform === "darwin") {
    const temp = realpathSync(tmpdir());
    assert.throws(() => profilePath(true, temp, root, temp));
    assert.throws(() => profilePath(true, "/Applications", root, temp));
    assert.equal(
      profilePath(true, join(temp, "VeloomDevTestProfile"), root, temp),
      join(temp, "VeloomDevTestProfile")
    );
  }
});

test("interactive package tests require a verified temporary profile and an explicit mock keychain", (t) => {
  if (process.platform !== "darwin") return;
  const location = join(isolatedRoot(t), "Profile");
  const profile = "--user-data-dir=" + location,
    mock = "--use-mock-keychain";
  const original = { argv: process.argv, env: process.env };
  function prepare(args: string[], smoke = "1", interactive = "1", chromiumMock = true) {
    const paths = new Map<string, string>();
    process.argv = ["VeloomLoomDev", ...args];
    process.env = {
      TMPDIR: original.env.TMPDIR,
      VELOOM_SMOKE_TEST: smoke,
      VELOOM_INTERACTIVE_SMOKE: interactive,
      VELOOM_DEV_URL: "http://localhost:8080",
      CODEX_HOME: root,
      PROVIDER_API_KEY: "test",
    };
    try {
      prepareDevelopmentSession({
        setPath: (name, path) => {
          paths.set(name, path);
        },
        commandLine: {
          getSwitchValue: () => location,
          hasSwitch: (key) => chromiumMock && args.includes("--" + key),
          appendArgument() {
            assert.fail();
          },
          appendSwitch() {
            assert.fail();
          },
          removeSwitch() {
            assert.fail();
          },
        },
      });
      assert.equal(paths.get("userData"), location);
      assert.equal(paths.get("sessionData"), location);
      assert.equal(process.env.HOME, join(location, "DevHome"));
      assert.equal(process.env.VELOOM_DEV_URL, undefined);
      assert.equal(process.env.CODEX_HOME, undefined);
      assert.equal(process.env.PROVIDER_API_KEY, undefined);
      return process.env.VELOOM_INTERACTIVE_SMOKE;
    } finally {
      process.argv = original.argv;
      process.env = original.env;
    }
  }
  assert.throws(() => prepare([profile, mock], "0"), /只在烟测/);
  assert.throws(() => prepare([mock]), /独立的临时/);
  for (const args of [
    [profile],
    [profile, "--", mock],
    [profile, mock + "=0"],
    [profile, mock, profile],
    [profile, mock, mock + "=false"],
    [profile + "other", mock],
    ["--user-data-dir", location, mock],
  ]) {
    assert.equal(prepare(args), undefined);
  }
  assert.equal(prepare([profile, mock], "1", "0"), undefined);
  assert.equal(prepare([profile, mock], "1", "true"), undefined);
  assert.equal(prepare([profile, mock], "1", "1", false), undefined);
  assert.equal(prepare([mock, profile]), "1");
});
