import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { MarketplaceInstallSpec, PluginManifest } from "@veloom/shared";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { mergeProcessEnv, renameWithWinRetry, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { CURATED_OPEN_MCP_CATALOG } from "./PluginMarketplaceCuratedData.js";
import { CURATED_DOMESTIC_OFFICIAL_CATALOG } from "./PluginMarketplaceDomesticData.js";
import { assertSafeArchiveDownloadUrl } from "./SafeArchiveExtract.js";

const execute = promisify(execFile);
const SAFE_NPM_PACKAGE_SPEC_RE =
  /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}(?:@[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)?$/;

/**
 * Audited version pins replacing floating dist-tags (such as `@latest`) for curated
 * managed CLI connectors. Always installed with `--ignore-scripts` to prevent build-time RCE.
 */
export const MANAGED_CONNECTOR_PINNED_SPECS: Readonly<Record<string, string>> = {
  "@deepseek-ai/dsh@latest": "@deepseek-ai/dsh@0.3.0-rc.4",
};

export function resolveManagedConnectorInstallSpec(npmPackage: string): string {
  const trimmed = npmPackage.trim();
  const resolved = MANAGED_CONNECTOR_PINNED_SPECS[trimmed] ?? trimmed;
  if (!SAFE_NPM_PACKAGE_SPEC_RE.test(resolved)) {
    throw new Error(`安全拦截：非法的托管 CLI 包规范（${resolved}）`);
  }
  return resolved;
}

export function buildManagedConnectorInstallArgs(prefix: string, npmPackage: string): string[] {
  const resolvedSpec = resolveManagedConnectorInstallSpec(npmPackage);
  return [
    "install",
    "--prefix",
    prefix,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-save",
    resolvedSpec,
  ];
}

function assertSafeNpmRegistryEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "npm_config_registry" && value?.trim()) {
      assertSafeArchiveDownloadUrl(value.trim());
    }
  }
}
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

function resolveWindowsNpmLaunch(
  npm: string,
  args: string[],
  env: NodeJS.ProcessEnv
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const normalizedEnv = mergeProcessEnv(env, {});
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(npm.trim())) {
    const npmDir = dirname(npm);
    const npmCliCandidates = [
      join(npmDir, "node_modules", "npm", "bin", "npm-cli.js"),
      join(npmDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      join(npmDir, "npm-cli.js"),
    ];
    const npmCliJs = npmCliCandidates.find((candidate) => existsSync(candidate));
    if (npmCliJs) {
      const siblingNode = join(npmDir, "node.exe");
      if (existsSync(siblingNode)) {
        return { command: siblingNode, args: [npmCliJs, ...args], env: normalizedEnv };
      }
      return {
        command: process.execPath,
        args: [npmCliJs, ...args],
        env: mergeProcessEnv(normalizedEnv, { ELECTRON_RUN_AS_NODE: "1" }),
      };
    }
  }
  const safe = resolveSafeSpawnCommand(npm, args, normalizedEnv);
  return { command: safe.command, args: safe.args, env: normalizedEnv };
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
  try {
    assertSafeNpmRegistryEnv(env);
    resolveManagedConnectorInstallSpec(npmPackage);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  const active = pendingInstalls.get(prefix);
  if (active) return active;
  const install = (async () => {
    const parentDir = dirname(prefix);
    await mkdir(parentDir, { recursive: true });
    const stageId = randomUUID().slice(0, 8);
    const stagingDir = join(parentDir, `.staging-${spec.templateName}-${stageId}`);
    const backupDir = join(parentDir, `.backup-${spec.templateName}-${stageId}`);
    await mkdir(stagingDir, { recursive: true });
    let swapped = false;
    let backedUp = false;
    try {
      const stageArgs = buildManagedConnectorInstallArgs(stagingDir, npmPackage);
      const launch = resolveWindowsNpmLaunch(npm, stageArgs, env);
      await execute(launch.command, launch.args, {
        env: launch.env,
        timeout: 240_000,
        maxBuffer: 8 * 1024 * 1024,
        shell: false,
        windowsHide: true,
      });
      if (existsSync(prefix)) {
        await renameWithWinRetry(prefix, backupDir);
        backedUp = true;
      }
      await renameWithWinRetry(stagingDir, prefix);
      swapped = true;
      if (backedUp) {
        await moveToSystemTrash(backupDir).catch(() => {});
      }
    } catch (err) {
      if (!swapped && backedUp && !existsSync(prefix) && existsSync(backupDir)) {
        await renameWithWinRetry(backupDir, prefix).catch(() => {});
      }
      if (existsSync(stagingDir)) {
        await moveToSystemTrash(stagingDir).catch(() => {});
      }
      throw err;
    }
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
