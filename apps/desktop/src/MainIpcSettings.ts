import { getLoomiDisplayName } from "@veloom/shared";
import { resolveLocalePreference, setActiveLocale } from "@veloom/shared/I18n.js";
import { app, dialog, nativeTheme, shell } from "electron";
import { z } from "zod";
import type { AppPreferencesPatch, PermissionPolicy, ThemePreference } from "@veloom/shared/Types.js";
import { invalidateProviderLaunchCache } from "./AcpProviderLaunchRegistry.js";
import { warmAllReadyProvidersSilently } from "./AcpProviderLaunchSync.js";
import { coreProvider } from "./CoreProvider.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  applyPreferencesSideEffects,
  closeAllLiveSessions,
  closeLiveSession,
  type MainRuntime,
  prepareGlobalShortcut,
  testNetworkProxy,
} from "./MainRuntime.js";
import { invalidateProviderMentionCache } from "./ProviderMentionContext.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

export function registerCoreSettingsIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  handle("veloom:settings:getPermissionPolicy", () => rt.configStore.getPermissionPolicy());
  handle("veloom:settings:setPermissionPolicy", async (_e, policy: Partial<PermissionPolicy>) => {
    const updated = await rt.configStore.setPermissionPolicy(policy);
    const tightenedAll =
      policy.rememberSessionApprovals === false || policy.requireConfirmForExternalWrites === true;
    const tightenedAny =
      tightenedAll ||
      policy.autoApproveProjectReads === false ||
      policy.autoApproveProjectWrites === false ||
      policy.requireConfirmForShell === true ||
      policy.autoApproveExternalMcpReads === false ||
      policy.trustedExternalReadDirs !== undefined ||
      policy.protectedFilePatterns !== undefined;
    if (tightenedAny) {
      if (tightenedAll) {
        rt.apiSessionApprovedPermissions.clear();
      } else {
        for (const approvals of rt.apiSessionApprovedPermissions.values()) {
          for (const key of approvals) {
            if (
              (policy.autoApproveProjectReads === false ||
                policy.trustedExternalReadDirs !== undefined ||
                policy.protectedFilePatterns !== undefined) &&
              (key.startsWith('["read",') || key.startsWith("read::") || key.startsWith("external_read::"))
            ) {
              approvals.delete(key);
            }
            if (
              (policy.autoApproveProjectWrites === false || policy.protectedFilePatterns !== undefined) &&
              (key.startsWith("edit::") ||
                key.startsWith("office_edit::") ||
                key.includes('"office_generate"'))
            ) {
              approvals.delete(key);
            }
            if (policy.requireConfirmForShell === true && key.startsWith("execute::")) {
              approvals.delete(key);
            }
            if (policy.autoApproveExternalMcpReads === false && key.startsWith('["mcp",')) {
              approvals.delete(key);
            }
          }
        }
      }
      for (const entry of rt.liveSessions.values()) {
        entry.approvedPermissionKeys.clear();
      }
      rt.webSearchGrants?.invalidateAll();
      rt.liveSessionRevision += 1;
    }
    if (policy.trustedExternalReadDirs !== undefined || policy.protectedFilePatterns !== undefined) {
      if (!tightenedAny) rt.liveSessionRevision += 1;
      for (const [sid, entry] of rt.liveSessions) {
        if (!entry.inTurn) {
          void closeLiveSession(rt, sid).catch(() => {});
        } else {
          entry.pendingCloseAfterTurn = true;
        }
      }
    }
    return updated;
  });
  handle("veloom:settings:clearSessionApprovals", () => {
    let cleared = 0;
    for (const entry of rt.liveSessions.values()) {
      if (entry.approvedPermissionKeys.size > 0) {
        entry.approvedPermissionKeys.clear();
        cleared += 1;
      }
    }
    cleared += rt.apiSessionApprovedPermissions.size;
    rt.apiSessionApprovedPermissions.clear();
    rt.webSearchGrants?.invalidateAll();
    rt.liveSessionRevision += 1;
    return { ok: true, clearedSessions: cleared };
  });
  handle("veloom:settings:getPreferences", () => rt.configStore.getAppPreferences());
  handle("veloom:settings:setPreferences", async (_e, patch: AppPreferencesPatch) => {
    const prevOverrides = JSON.stringify(rt.cachedPreferences.cliOverrides);
    const prevRuntimeEnv = JSON.stringify(rt.cachedPreferences.runtimeEnv);
    const prevInstallDir = rt.cachedPreferences.cliInstallDir ?? "";
    const prevProxy = JSON.stringify(rt.cachedPreferences.networkProxy);
    const updated = await rt.configStore.setAppPreferences(
      patch,
      patch.globalShortcut === undefined ? undefined : (prefs) => prepareGlobalShortcut(prefs.globalShortcut)
    );
    const previous = rt.cachedPreferences;
    rt.cachedPreferences = updated;
    await applyPreferencesSideEffects(updated, false);
    if (getLoomiDisplayName(previous.loomiAppearance) !== getLoomiDisplayName(updated.loomiAppearance)) {
      rt.refreshTray?.();
    }
    if (previous.locale !== updated.locale || "locale" in patch) {
      const preference = updated.locale ?? "system";
      const resolved = resolveLocalePreference(preference, app.getLocale());
      setActiveLocale(resolved);
      rt.refreshTray?.();
      sendTypedRendererEvent(rt.mainWindow, "veloom:settings:localeChanged", { preference, resolved });
      sendTypedRendererEvent(rt.loomiPopup, "veloom:settings:localeChanged", { preference, resolved });
    }
    if (previous.loomiImportExternalSelection && !updated.loomiImportExternalSelection) {
      rt.clearLoomiExternalSelection?.();
    }
    const cliEnvChanged =
      JSON.stringify(updated.cliOverrides) !== prevOverrides ||
      JSON.stringify(updated.runtimeEnv) !== prevRuntimeEnv ||
      (updated.cliInstallDir ?? "") !== prevInstallDir;
    const proxyChanged = JSON.stringify(updated.networkProxy) !== prevProxy;
    if (cliEnvChanged) {
      rt.providerConfigCache.clear();
      invalidateProviderLaunchCache();
      invalidateProviderMentionCache();
      await closeAllLiveSessions(rt);
      warmAllReadyProvidersSilently(rt);
    }
    if (cliEnvChanged || proxyChanged || "loomEnabled" in patch) {
      await rt.loomCore?.settingsChanged?.();
    } else if (
      [
        "loomBackgroundDeferred",
        "loomBackgroundProviderId",
        "loomBackgroundModelId",
        "loomBackgroundThoughtLevel",
        "loomLightProviderId",
        "loomLightModelId",
        "loomLightThoughtLevel",
        "defaultProviderId",
        "defaultModelId",
        "defaultThoughtLevel",
      ].some((k) => k in patch)
    ) {
      const [profiles, acpProviders] = await Promise.all([
        rt.configStore.listApiProfiles().catch(() => null),
        detectDesktopAcpProviders(rt).catch(() => []),
      ]);
      if (
        !profiles ||
        coreProvider(previous, profiles, acpProviders).engine !==
          coreProvider(updated, profiles, acpProviders).engine
      ) {
        await rt.loomCore.settingsChanged();
      }
    }
    return updated;
  });
  handle("veloom:settings:pickCliExecutable", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择本机 CLI 可执行文件",
      properties: ["openFile", "showHiddenFiles"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
  handle(
    "veloom:settings:setThemeSource",
    (_e, theme: ThemePreference) => {
      const normalized: ThemePreference =
        theme === "dark" || theme === "light" || theme === "system" ? theme : "system";
      nativeTheme.themeSource = normalized;
      return { ok: true, resolvedTheme: nativeTheme.shouldUseDarkColors ? "dark" : "light" };
    },
    { argsSchema: z.tuple([z.enum(["dark", "light", "system"])]) }
  );
  handle("veloom:settings:openDataDir", async () => {
    await shell.openPath(rt.dataDir);
    return { ok: true, path: rt.dataDir };
  });
  handle("veloom:settings:testProxy", async (_e, proxyUrl: string) => testNetworkProxy(proxyUrl), {
    argsSchema: z.tuple([z.string()]),
  });
}
