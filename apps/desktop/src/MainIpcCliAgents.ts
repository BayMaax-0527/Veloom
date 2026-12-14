import { dialog, ipcMain } from "electron";
import {
  detectProviders,
  type DetectProvidersOptions,
} from "../../../packages/acp-gateway/src/Index.js";
import type {
  CliInstallRequest,
  ProviderInfo,
} from "../../../packages/shared/src/Types.js";
import { buildCliSpawnEnv, type MainRuntime } from "./MainRuntime.js";

export async function detectDesktopAcpProviders(
  rt: MainRuntime,
  options: Omit<DetectProvidersOptions, "extraSearchDirs" | "hiddenProviderIds" | "dynamicRecipes"> = {}
): Promise<ProviderInfo[]> {
  const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
  return detectProviders(rt.appRoot, rt.cachedPreferences.cliOverrides, {
    ...options,
    extraSearchDirs: rt.cliAgentInstaller.getSearchDirs(),
    hiddenProviderIds: rt.cachedPreferences.hiddenCliProviders,
    dynamicRecipes,
    extraEnv: options.extraEnv ?? buildCliSpawnEnv(null, rt.cliAgentInstaller.getSearchDirs()),
  });
}

export function registerCliAgentIpc(rt: MainRuntime): void {
  ipcMain.handle("veloom:providers:getCliCatalog", (_e, forceRefresh?: boolean) =>
    rt.cliAgentInstaller.getCatalog(Boolean(forceRefresh))
  );

  ipcMain.handle("veloom:providers:installCli", async (_e, req: CliInstallRequest) => {
    const res = await rt.cliAgentInstaller.installCli(req);
    await rt.loomCore?.settingsChanged?.();
    return res;
  });

  ipcMain.handle("veloom:providers:cancelCliInstall", (_e, providerId: string) =>
    rt.cliAgentInstaller.cancelInstall(providerId)
  );

  ipcMain.handle("veloom:providers:installCliAdapter", async (_e, providerId: string) => {
    const res = await rt.cliAgentInstaller.installAdapter(providerId);
    await rt.loomCore?.settingsChanged?.();
    return res;
  });

  ipcMain.handle("veloom:providers:startCliAuth", (_e, providerId: string) =>
    rt.cliAgentAuth.startAuth(providerId)
  );

  ipcMain.handle("veloom:providers:sendCliAuthInput", (_e, sessionId: string, input: string) =>
    rt.cliAgentAuth.sendInput(sessionId, input)
  );

  ipcMain.handle("veloom:providers:cancelCliAuth", (_e, sessionId: string) =>
    rt.cliAgentAuth.cancelAuth(sessionId)
  );

  ipcMain.handle("veloom:providers:checkCliAuth", async (_e, providerId: string) => {
    const res = await rt.cliAgentAuth.checkAuth(providerId);
    await rt.loomCore?.settingsChanged?.();
    return res;
  });

  ipcMain.handle("veloom:providers:setCliHidden", async (_e, providerId: string, hidden: boolean) => {
    const updated = await rt.configStore.setHiddenCliProvider(providerId, hidden);
    rt.cachedPreferences = updated;
    await rt.loomCore?.settingsChanged?.();
    return updated;
  });

  ipcMain.handle("veloom:providers:pickCliInstallDir", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择 CLI Agent 安装目录",
      defaultPath: rt.cachedPreferences.cliInstallDir || rt.cliAgentInstaller.getDefaultCustomInstallDir(),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
}
