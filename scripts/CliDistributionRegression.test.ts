import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  buildCuratedWithRegistryEnrichment,
  getProviderDefinitions,
  parseUvToolPackage,
  type AcpRegistryAgentRaw,
} from "../packages/acp-gateway/src/Index.js";
import { sanitizeCliOverrideEntry } from "../packages/config-store/src/StoreHelpers.js";
import type { CliOverrideConfig } from "../packages/shared/src/Types.js";

const registry: AcpRegistryAgentRaw[] = [
  { id: "dirac", name: "Dirac", distribution: { npx: { package: "dirac-cli@0.6.8", args: ["--acp"] } } },
  {
    id: "sigit",
    name: "siGit",
    distribution: {
      npx: { package: "@smbcloud/sigit@1.7.12" },
      binary: { "linux-x86_64": { archive: "https://example.com/sigit.tar.gz", cmd: "./sigit-linux-amd64" } },
    },
  },
  { id: "kilo", name: "Kilo", distribution: { npx: { package: "@kilocode/cli@7.11.2", args: ["acp"] } } },
  {
    id: "fast-agent",
    name: "Fast Agent",
    distribution: { uvx: { package: "fast-agent-acp==0.10.66", args: ["-x"] } },
  },
  {
    id: "minion-code",
    name: "Minion",
    distribution: { uvx: { package: "minion-code@0.1.44", args: ["acp"] } },
  },
];

const { dynamicRecipes: recipes } = buildCuratedWithRegistryEnrichment(registry, "linux-x86_64");
const sigit = recipes.find((r) => r.id === "sigit")!;

test("curated archive label and command preview share one version prefix", () => {
  const target = { archive: "https://example.com/agy.zip", cmd: "./agy" };
  for (const version of ["1.6.1", "v1.6.1", " V1.6.1 ", " ", undefined]) {
    const { curatedInstallExtras } = buildCuratedWithRegistryEnrichment(
      [
        {
          id: "antigravity-acp",
          name: "Antigravity",
          version,
          distribution: { binary: { "darwin-aarch64": target } },
        },
      ],
      "darwin-aarch64"
    );
    const option = curatedInstallExtras.get("antigravity")![0];
    assert.ok(option.label.endsWith(version?.trim() ? "(v1.6.1 · darwin-aarch64)" : "(darwin-aarch64)"));
    assert.ok(option.commandPreview.endsWith(version?.trim() ? "(agy v1.6.1)" : "(agy)"));
  }
});

test("registry packages, executable names and ACP arguments remain separate across installation methods", () => {
  assert.deepEqual(
    recipes.map((r) => [
      r.id,
      r.installOptions[0].packageName,
      r.probeCommand,
      r.launchCommand,
      r.launchArgs,
    ]),
    [
      ["dirac", "dirac-cli@0.6.8", "dirac", "dirac", ["--acp"]],
      ["sigit", "@smbcloud/sigit@1.7.12", "sigit", "sigit", ["--acp"]],
      ["kilo", "@kilocode/cli@7.11.2", "kilo", "kilo", ["acp"]],
      ["fast-agent", "fast-agent-acp==0.10.66", "fast-agent-acp", "fast-agent-acp", ["-x"]],
      ["minion-code", "minion-code@0.1.44", "minion-code", "minion-code", ["acp"]],
    ]
  );
  assert.equal(sigit.installOptions[1].binaryCmd, "./sigit-linux-amd64");
  assert.deepEqual(sigit.installOptions[1].binaryArgs, ["--acp"]);
  const updated = buildCuratedWithRegistryEnrichment([
    {
      id: "sigit",
      name: "siGit",
      distribution: { npx: { package: "@smbcloud/sigit", args: ["--acp", "--verbose"] } },
    },
  ]);
  assert.deepEqual(updated.dynamicRecipes[0].launchArgs, ["--acp", "--verbose"]);
});

test("cached and offline registry installs recover missing siGit args without overwriting custom commands", () => {
  for (const dynamic of [recipes, undefined]) {
    const stored: CliOverrideConfig = {
      catalogSource: "acp_registry",
      addedByUser: true,
      launchArgs: [],
      binaryCmd: "sigit-linux-amd64",
    };
    const find = (ov: CliOverrideConfig) =>
      getProviderDefinitions(undefined, { sigit: ov }, dynamic).find((d) => d.id === "sigit")!;
    const current = find(stored);
    assert.equal(current.command, "sigit-linux-amd64");
    assert.equal(current.probeCommand, "sigit-linux-amd64");
    assert.deepEqual(current.args, ["--acp"]);
    const custom = find({ ...stored, launchCommand: "custom", launchArgs: ["custom-arg"] });
    assert.equal(custom.command, "custom");
    assert.deepEqual(custom.args, ["custom-arg"]);
  }
});

test("uv accepts only simple names and exact versions in both the catalog and installer", async () => {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const stub: Record<string, string> = {
        electron: "export const shell={};",
        "./MainIpcCliAgents.js": "export const isolateCodex=(p)=>p;",
        "./MainRuntimeEnv.js": "export const buildCliSpawnEnv=()=>({}),electronFetch=fetch;",
        "./AcpProviderLaunchSync.js": "export const syncProviderAfterLifecycleChange=()=>{};",
        "./ManagedConnectorCli.js": "export const managedConnectorSearchDirs=()=>[];",
        "./SafeArchiveExtract.js":
          "export const assertSafeArchiveDownloadUrl=()=>{},atomicReplaceSymlink=()=>{},safeExtractTarGzArchive=()=>{},safeExtractZipArchive=()=>{};",
      };
      if (Object.hasOwn(stub, specifier))
        return { url: "data:text/javascript," + encodeURIComponent(stub[specifier]), shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    const { assertSafeCliPackageArg, CliAgentInstaller } = await import(
      "../apps/desktop/src/CliAgentInstaller.js"
    );
    for (const spec of ["demo", "demo==1.2.3", "demo==2.0rc1", "demo@0.3.1", "demo@latest"]) {
      assert.deepEqual(parseUvToolPackage(spec), { spec, name: "demo" });
      assert.equal(assertSafeCliPackageArg(spec, "uvx"), spec);
    }
    for (const spec of [
      "../demo",
      "--help",
      "a==1 --extra",
      "demo==x",
      "demo==1;echo",
      "demo===1",
      "demo>=1",
      "demo@https://example.org",
      "demo@file:./x",
      "demo==",
      "demo@1..1",
      "claude-code==1.2.3",
    ]) {
      assert.equal(parseUvToolPackage(spec), null, spec);
      assert.throws(() => assertSafeCliPackageArg(spec, "uvx"));
      assert.equal(
        buildCuratedWithRegistryEnrichment([
          { id: "demo", name: "Demo", distribution: { uvx: { package: spec } } },
        ]).dynamicRecipes.length,
        0
      );
    }
    assert.throws(() => assertSafeCliPackageArg("demo==1.2.3", "npm"));
    assert.throws(() => assertSafeCliPackageArg("demo==1.2.3", "Homebrew"));
    assert.equal(assertSafeCliPackageArg("@smbcloud/sigit", "npm"), "@smbcloud/sigit");
    const spawned: unknown[] = [];
    const overrides: Record<string, CliOverrideConfig> = {};
    const installer = new CliAgentInstaller(
      { dataDir: "/test", cachedPreferences: { cliOverrides: overrides } } as never,
      () => {}
    );
    Object.assign(installer, {
      getCatalog: async () => ({ items: recipes.map((r) => ({ ...r, source: "acp_registry" })) }),
      runSpawned: async (_provider: string, _entry: unknown, command: string, args: string[]) =>
        spawned.push([command, ...args]),
      finalizeInstalledProvider: async (id: string, patch: CliOverrideConfig) => {
        overrides[id] = { ...overrides[id], ...patch };
        return { ok: true };
      },
      installBinaryArchive: async () => "/fixture/sigit-linux-amd64",
    });
    for (const r of recipes) {
      const result = await installer.installCli({ providerId: r.id, scope: "global" });
      assert.ok(result.ok, result.error);
      const def = getProviderDefinitions(undefined, overrides, []).find((d) => d.id === r.id)!;
      assert.equal(def.probeCommand, r.probeCommand);
      assert.deepEqual(def.args, r.launchArgs);
    }
    assert.deepEqual(spawned.slice(-2), [
      ["uv", "tool", "install", "fast-agent-acp==0.10.66"],
      ["uv", "tool", "install", "minion-code@0.1.44"],
    ]);
    assert.ok(
      (await installer.installCli({ providerId: "sigit", scope: "global", installOptionId: "sigit-binary" }))
        .ok
    );
    assert.equal(overrides.sigit.launchCommand, "/fixture/sigit-linux-amd64");
    assert.deepEqual(overrides.sigit.launchArgs, ["--acp"]);
    overrides.sigit.installDir = "/fixture";
    overrides.sigit.cliPath = overrides.sigit.launchCommand = "/fixture/sigit/sigit-linux-amd64";
    const installNpm = () =>
      installer.installCli({ providerId: "sigit", scope: "global", installOptionId: "sigit-npm" });
    assert.ok((await installNpm()).ok);
    assert.equal(overrides.sigit.cliPath, undefined);
    assert.equal(overrides.sigit.launchCommand, undefined);
    assert.equal(overrides.sigit.binaryCmd, "sigit");
    overrides.sigit.cliPath = "/custom/sigit";
    assert.ok((await installNpm()).ok);
    assert.equal(overrides.sigit.cliPath, "/custom/sigit");

    // Explicit empty launchArgs: [] must survive sanitizeCliOverrideEntry so switching away from
    // a preferred distribution with args does not silently re-apply the old args.
    const sanitizedEmpty = sanitizeCliOverrideEntry({
      addedByUser: true,
      catalogSource: "acp_registry",
      binaryCmd: "dirac",
      launchArgs: [],
    });
    assert.deepEqual(sanitizedEmpty?.launchArgs, []);
    const diracOverridden = getProviderDefinitions(undefined, { dirac: sanitizedEmpty! }, recipes).find(
      (d) => d.id === "dirac"
    );
    assert.deepEqual(diracOverridden?.args, []);
  } finally {
    hook.deregister();
  }
});
