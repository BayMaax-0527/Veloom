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

  ipcMain.handle("veloom:providers:installCli", (_e, req: CliInstallRequest) =>
    rt.cliAgentInstaller.installCli(req)
  );

  ipcMain.handle("veloom:providers:cancelCliInstall", (_e, providerId: string) =>
    rt.cliAgentInstaller.cancelInstall(providerId)
  );

  ipcMain.handle("veloom:providers:installCliAdapter", (_e, providerId: string) =>
    rt.cliAgentInstaller.installAdapter(providerId)
  );

  ipcMain.handle("veloom:providers:startCliAuth", (_e, providerId: string) =>
    rt.cliAgentAuth.startAuth(providerId)
  );

  ipcMain.handle("veloom:providers:sendCliAuthInput", (_e, sessionId: string, input: string) =>
    rt.cliAgentAuth.sendInput(sessionId, input)
  );

  ipcMain.handle("veloom:providers:cancelCliAuth", (_e, sessionId: string) =>
    rt.cliAgentAuth.cancelAuth(sessionId)
  );

  ipcMain.handle("veloom:providers:checkCliAuth", (_e, providerId: string) =>
    rt.cliAgentAuth.checkAuth(providerId)
  );

  ipcMain.handle("veloom:providers:setCliHidden", async (_e, providerId: string, hidden: boolean) => {
    const current = new Set(rt.cachedPreferences.hiddenCliProviders);
    if (hidden) current.add(providerId);
    else current.delete(providerId);
    const updated = await rt.configStore.setAppPreferences({
      hiddenCliProviders: Array.from(current),
    });
    rt.cachedPreferences = updated;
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
