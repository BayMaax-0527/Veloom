import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

test("Legacy 0.2.0 DingTalk connector plugin in user dir backfills template 0.3.0 metadata and passes prepareCli", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-dws-upgrade-"));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const bundledPluginsDir = resolve(process.cwd(), "plugins");
  const fakeBinDir = join(root, "bin");
  await mkdir(fakeBinDir, { recursive: true });
  const fakeDwsPath = join(fakeBinDir, process.platform === "win32" ? "dws.cmd" : "dws");
  await writeFile(
    fakeDwsPath,
    process.platform === "win32"
      ? "@echo off\r\necho 0.3.0\r\n"
      : "#!/usr/bin/env node\nconsole.log('0.3.0');\n",
    "utf8"
  );
  if (process.platform !== "win32") await chmod(fakeDwsPath, 0o755);
  const userDingtalkDir = join(root, "plugins", "veloom.connector.dingtalk");
  await mkdir(userDingtalkDir, { recursive: true });
  await writeFile(
    join(userDingtalkDir, "plugin.json"),
    JSON.stringify(
      {
        id: "veloom.connector.dingtalk",
        name: "钉钉连接器（dws）",
        version: "0.2.0",
        description: "legacy 0.2.0 manifest without authProbe or senseSources",
        category: "connector",
        defaultEnabled: false,
        settings: { cliCommand: fakeDwsPath },
        cli: { command: "dws", versionArgs: ["--version"] },
        skills: [],
        mcpServers: [],
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    join(root, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: { "veloom.connector.dingtalk": { cliCommand: fakeDwsPath } },
    }),
    "utf8"
  );

  const store = new ConfigStore(root, bundledPluginsDir);
  const plugins = await store.listPlugins();
  const dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.ok(dingtalk, "Expected DingTalk plugin to be loaded");
  assert.equal(dingtalk.version, "0.3.0", "Legacy 0.2.0 copy must inherit template version 0.3.0");
  assert.ok(dingtalk.cli?.authProbe?.authenticatedPath, "authProbe must be backfilled from template");
  assert.ok((dingtalk.senseSources?.length ?? 0) > 0, "senseSources must be backfilled from template");

  const prepared = await prepareCli(
    {
      bundledPluginsDir,
      dataDir: root,
      configStore: store as never,
      extensionConnections: undefined as never,
    },
    { instance: "cli:veloom.connector.dingtalk", label: dingtalk.name, kind: "cli" },
    dingtalk
  );
  assert.equal(prepared.pluginId, "veloom.connector.dingtalk");
  assert.ok(prepared.specs.length > 0, "prepareCli must verify template senseSources cleanly");
});
