import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { MarketplaceInstallSpec, PluginManifest } from "../../../packages/shared/src/Types.js";
import { CURATED_OPEN_MCP_CATALOG } from "./PluginMarketplaceCuratedData.js";
import { CURATED_DOMESTIC_OFFICIAL_CATALOG } from "./PluginMarketplaceDomesticData.js";

const execute = promisify(execFile);
const npmConnectors = [...CURATED_DOMESTIC_OFFICIAL_CATALOG, ...CURATED_OPEN_MCP_CATALOG]
  .map((card) => card.installSpec)
  .filter(
    (spec): spec is Extract<MarketplaceInstallSpec, { kind: "cli_connector" }> =>
      spec.kind === "cli_connector" && Boolean(spec.npmPackage)
  );
const pendingInstalls = new Map<string, Promise<void>>();

function packagePrefix(dataDir: string, template: string): string {
  return join(dataDir, "plugin-cli-runtime", "packages", template);
}

export function managedConnectorSearchDirs(dataDir: string): string[] {
  return [
    ...npmConnectors.map((spec) => packagePrefix(dataDir, spec.templateName)),
    join(dataDir, "plugin-cli-runtime"),
  ];
}

/** Use the same executable selection in ACP and API. Only published connectors add a PATH entry. */
export function managedCliBinDirs(dataDir: string, plugins: readonly PluginManifest[]): string[] {
  const dirs = new Set<string>();
  for (const spec of npmConnectors) {
    if (!plugins.some((p) => p.enabled && p.id === spec.pluginId && p.cli?.command === spec.command))
      continue;
    const path = managedBinary(dataDir, spec);
    if (path) dirs.add(dirname(path));
  }
  return [...dirs];
}

function managedBinary(dataDir: string, spec: (typeof npmConnectors)[number]) {
  const binary = process.platform === "win32" ? spec.command + ".cmd" : spec.command;
  return [packagePrefix(dataDir, spec.templateName), join(dataDir, "plugin-cli-runtime")]
    .map((root) => join(root, "node_modules", ".bin", binary))
    .find((file) => existsSync(file));
}

export function installManagedConnectorCli(
  npmPackage: string,
  dataDir: string,
  npm: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const spec = npmConnectors.find((item) => item.npmPackage === npmPackage);
  if (!spec) return Promise.reject(new Error("未登记该官方 CLI 包"));
  const prefix = packagePrefix(dataDir, spec.templateName);
  const active = pendingInstalls.get(prefix);
  if (active) return active;
  const install = (async () => {
    await mkdir(prefix, { recursive: true });
    await execute(npm, ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--no-save", npmPackage], {
      env,
      timeout: 240_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  })().finally(() => pendingInstalls.delete(prefix));
  pendingInstalls.set(prefix, install);
  return install;
}

export function withTerminalLoginCommand(plugin: PluginManifest, dataDir: string): PluginManifest {
  const cli = plugin.cli;
  const spec = npmConnectors.find((item) => item.pluginId === plugin.id);
  if (!cli?.loginCommand || !spec) return plugin;
  const executable = isAbsolute(cli.command)
    ? cli.command
    : cli.command === spec.command
      ? managedBinary(dataDir, spec)
      : undefined;
  if (!executable) return plugin;
  const quoted =
    process.platform === "win32"
      ? "& '" + executable.replaceAll("'", "''") + "'"
      : "'" + executable.replaceAll("'", "'\\''") + "'";
  const loginCommand = cli.loginCommand
    .split(" && ")
    .map((part) =>
      part === spec.command || part.startsWith(spec.command + " ")
        ? quoted + part.slice(spec.command.length)
        : part
    )
    .join(" && ");
  return { ...plugin, cli: { ...cli, loginCommand } };
}
