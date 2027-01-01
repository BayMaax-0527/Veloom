import { existsSync } from "node:fs";
import { join } from "node:path";
import { type DetectProvidersOptions, detectProviders } from "@veloom/acp-gateway";
import { maskAppPreferencesForIpc } from "@veloom/config-store";
import type { CliInstallRequest, ProviderInfo } from "@veloom/shared";
import { t } from "@veloom/shared/I18nRuntime.js";
import { dialog } from "electron";
import { z } from "zod";
import type { MainRuntime } from "./MainRuntime.js";
import { buildCliSpawnEnv } from "./MainRuntimeEnv.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sanitizeRuntimeEnvVars } from "./SecurityRules.js";

export const CODEX_ISOLATED_CLI_VERSION_RE = /(?:^|\s)v?0\.172\.0(?:\s|$)/;

export async function detectDesktopAcpProviders(
  rt: MainRuntime,
  options: Omit<DetectProvidersOptions, "extraSearchDirs" | "hiddenProviderIds" | "dynamicRecipes"> = {}
): Promise<ProviderInfo[]> {
  const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
  const extraSearchDirs = [
    ...rt.cliAgentInstaller.getSearchDirs(),
    ...(rt.cachedPreferences.runtimeEnv?.extraPathDirs ?? []),
  ];
  const customVars = sanitizeRuntimeEnvVars(rt.cachedPreferences.runtimeEnv?.customVars);
  const baseEnv = Object.keys(customVars).length > 0 ? { ...process.env, ...customVars } : process.env;
  const providers = await detectProviders(rt.appRoot, rt.cachedPreferences.cliOverrides, {
    ...options,
    extraSearchDirs,
    hiddenProviderIds: rt.cachedPreferences.hiddenCliProviders,
    dynamicRecipes,
    extraEnv: options.extraEnv ?? buildCliSpawnEnv(null, extraSearchDirs, undefined, { baseEnv }),
  });
  return providers.map((p) => isolateCodex(p, rt.appRoot, rt.cachedPreferences.codexSessionIsolation, true));
}

export function isolateCodex(
  p: ProviderInfo,
  root: string,
  enabled = true,
  requireAdapterExists = false
): ProviderInfo {
  if (!enabled || p.id !== "codex" || !p.cliPath) return p;
  if (!CODEX_ISOLATED_CLI_VERSION_RE.test(p.cliVersion ?? ""))
    return {
      ...p,
      ready: false,
      launchCommand: null,
      launchArgs: [],
      label: p.label + t("rt.codex.isolatedVersionNote"),
    };
  const ephemeralPath = join(root, "dist/desktop/CodexEphemeral.mjs");
  if (requireAdapterExists && !existsSync(ephemeralPath)) {
    return {
      ...p,
      ready: false,
      adapterAvailable: false,
      launchCommand: null,
      launchArgs: [],
    };
  }
  return {
    ...p,
    ready: p.authStatus !== "needs_login",
    adapterAvailable: true,
    launchCommand: process.execPath,
    launchArgs: [ephemeralPath],
  };
}

export function registerCliAgentIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const singleStringArg = z.tuple([z.string().min(1)]);

  handle("veloom:providers:getCliCatalog", (_e, forceRefresh?: boolean) =>
    rt.cliAgentInstaller.getCatalog(Boolean(forceRefresh))
  );

  handle("veloom:providers:installCli", async (_e, req: CliInstallRequest) => {
    const res = await rt.cliAgentInstaller.installCli(req);
    await rt.loomCore?.settingsChanged?.();
    return res;
  });

  handle(
    "veloom:providers:cancelCliInstall",
    (_e, providerId: string) => rt.cliAgentInstaller.cancelInstall(providerId),
    { argsSchema: singleStringArg }
  );

  handle(
    "veloom:providers:installCliAdapter",
    async (_e, providerId: string) => {
      const res = await rt.cliAgentInstaller.installAdapter(providerId);
      await rt.loomCore?.settingsChanged?.();
      return res;
    },
    { argsSchema: singleStringArg }
  );

  handle("veloom:providers:startCliAuth", (_e, providerId: string) => rt.cliAgentAuth.startAuth(providerId), {
    argsSchema: singleStringArg,
  });

  handle(
    "veloom:providers:sendCliAuthInput",
    (_e, sessionId: string, input: string, raw?: boolean) =>
      rt.cliAgentAuth.sendInput(sessionId, input, Boolean(raw)),
    { argsSchema: z.tuple([z.string().min(1), z.string(), z.boolean().optional()]) }
  );

  handle(
    "veloom:providers:resizeCliAuth",
    (_e, sessionId: string, cols: number, rows: number) =>
      rt.cliAgentAuth.resizeTerminal(sessionId, cols, rows),
    {
      argsSchema: z.tuple([
        z.string().min(1),
        z.number().int().min(20).max(400),
        z.number().int().min(5).max(200),
      ]),
    }
  );

  handle("veloom:providers:cancelCliAuth", (_e, sessionId: string) => rt.cliAgentAuth.cancelAuth(sessionId), {
    argsSchema: singleStringArg,
  });

  handle(
    "veloom:providers:checkCliAuth",
    async (_e, providerId: string) => {
      const res = await rt.cliAgentAuth.checkAuth(providerId);
      await rt.loomCore?.settingsChanged?.();
      return res;
    },
    { argsSchema: singleStringArg }
  );

  handle(
    "veloom:providers:setCliHidden",
    async (_e, providerId: string, hidden: boolean) => {
      const updated = await rt.configStore.setHiddenCliProvider(providerId, hidden);
      rt.cachedPreferences = updated;
      await rt.loomCore?.settingsChanged?.();
      return maskAppPreferencesForIpc(updated);
    },
    { argsSchema: z.tuple([z.string().min(1), z.boolean()]) }
  );

  handle("veloom:providers:pickCliInstallDir", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择 CLI Agent 安装目录",
      defaultPath: rt.cachedPreferences.cliInstallDir || rt.cliAgentInstaller.getDefaultCustomInstallDir(),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
}
