import { maskAppPreferencesForIpc } from "@veloom/config-store";
import { getLoomiDisplayName } from "@veloom/shared";
import { resolveLocalePreference, setActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import type { AppPreferencesPatch, PermissionPolicy, ThemePreference } from "@veloom/shared/Types.js";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import { app, dialog, nativeTheme, shell } from "electron";
import { z } from "zod";
import { invalidateProviderLaunchCache } from "./AcpProviderLaunchRegistry.js";
import { warmAllReadyProvidersSilently } from "./AcpProviderLaunchSync.js";
import { resetComputerUseProxies } from "./ComputerUseApprovalBridge.js";
import { coreProvider } from "./CoreProvider.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  applyPreferencesSideEffects,
  broadcastWorkbenchEvent,
  closeAllLiveSessions,
  closeLiveSession,
  invalidateTaskApprovals,
  type MainRuntime,
  prepareGlobalShortcut,
  sendEvent,
} from "./MainRuntime.js";
import { invalidateProviderMentionCache } from "./ProviderMentionContext.js";
import { createScopedIpcRegistrar, resolveIpcSenderWindowId } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

export function registerCoreSettingsIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  handle("veloom:settings:getPermissionPolicy", () => rt.configStore.getPermissionPolicy());
  handle("veloom:settings:setPermissionPolicy", async (_e, policy: Partial<PermissionPolicy>) => {
    const updated = await rt.configStore.setPermissionPolicy(policy);
    invalidateTaskApprovals(rt);
    if (policy.trustedExternalReadDirs !== undefined || policy.protectedFilePatterns !== undefined) {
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
    invalidateTaskApprovals(rt);
    resetComputerUseProxies(rt, "clear_session_approvals");
    sendEvent(rt, { type: "approvals_cleared" });
    return { ok: true, clearedSessions: cleared };
  });
  handle(
    "veloom:settings:getPreferences",
    async (event) => {
      const prefs = await rt.configStore.getAppPreferencesPublic();
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (senderWindowId && isDetachedWorkbenchWindowId(senderWindowId)) {
        return {
          theme: prefs.theme,
          contentFontSize: prefs.contentFontSize,
          codeFontSize: prefs.codeFontSize,
          enterKeyMode: prefs.enterKeyMode,
          locale: prefs.locale,
          loomEnabled: prefs.loomEnabled,
        } as typeof prefs;
      }
      return prefs;
    },
    { scope: "main-or-workbench" }
  );
  let preferencesChain: Promise<unknown> = Promise.resolve();
  const applySetPreferences = async (patch: AppPreferencesPatch) => {
    const { networkProxy: _ignoredProxy, ...effectivePatch } = patch;
    const prevOverrides = JSON.stringify(rt.cachedPreferences.cliOverrides);
    const prevRuntimeEnv = JSON.stringify(rt.cachedPreferences.runtimeEnv);
    const prevInstallDir = rt.cachedPreferences.cliInstallDir ?? "";
    const prevCustomInstructions = (rt.cachedPreferences.agent?.customInstructions ?? "").trim();
    const updated = await rt.configStore.setAppPreferences(
      effectivePatch,
      effectivePatch.globalShortcut === undefined
        ? undefined
        : (prefs) => prepareGlobalShortcut(prefs.globalShortcut)
    );
    const previous = rt.cachedPreferences;
    rt.cachedPreferences = updated;
    await applyPreferencesSideEffects(updated, false);
    if (getLoomiDisplayName(previous.loomiAppearance) !== getLoomiDisplayName(updated.loomiAppearance)) {
      rt.refreshTray?.();
    }
    if (previous.locale !== updated.locale || "locale" in effectivePatch) {
      const preference = updated.locale ?? "system";
      const resolved = resolveLocalePreference(preference, app.getLocale());
      setActiveLocale(resolved);
      rt.refreshTray?.();
      broadcastWorkbenchEvent(rt, "veloom:settings:localeChanged", { preference, resolved });
      sendTypedRendererEvent(rt.loomiPopup, "veloom:settings:localeChanged", { preference, resolved });
    }
    if (
      previous.theme !== updated.theme ||
      previous.contentFontSize !== updated.contentFontSize ||
      previous.codeFontSize !== updated.codeFontSize ||
      previous.enterKeyMode !== updated.enterKeyMode ||
      previous.loomEnabled !== updated.loomEnabled
    ) {
      sendEvent(rt, {
        type: "workbench_preferences_changed",
        theme: updated.theme,
        contentFontSize: updated.contentFontSize,
        codeFontSize: updated.codeFontSize,
        enterKeyMode: updated.enterKeyMode,
        loomEnabled: updated.loomEnabled,
      });
    }
    if (previous.loomiImportExternalSelection && !updated.loomiImportExternalSelection) {
      rt.clearLoomiExternalSelection?.();
    }
    const cliEnvChanged =
      previous.codexSessionIsolation !== updated.codexSessionIsolation ||
      JSON.stringify(updated.cliOverrides) !== prevOverrides ||
      JSON.stringify(updated.runtimeEnv) !== prevRuntimeEnv ||
      (updated.cliInstallDir ?? "") !== prevInstallDir;
    if (cliEnvChanged) {
      rt.providerConfigCache.clear();
      invalidateProviderLaunchCache();
      invalidateProviderMentionCache();
      await closeAllLiveSessions(rt);
      warmAllReadyProvidersSilently(rt);
    } else if ((updated.agent?.customInstructions ?? "").trim() !== prevCustomInstructions) {
      for (const [sid, entry] of rt.liveSessions) {
        if (!entry.inTurn) {
          void closeLiveSession(rt, sid).catch(() => {});
        }
      }
    }
    if (
      cliEnvChanged ||
      "loomEnabled" in effectivePatch ||
      "budget" in effectivePatch ||
      "quietHours" in effectivePatch
    ) {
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
        "privacyModeEnabled",
        "privacyProviderId",
        "privacyModelId",
        "privacyThoughtLevel",
        "loomPrivacyProviderId",
        "loomPrivacyModelId",
        "loomPrivacyThoughtLevel",
        "defaultProviderId",
        "defaultModelId",
        "defaultThoughtLevel",
      ].some((k) => k in effectivePatch)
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
    return maskAppPreferencesForIpc(updated);
  };
  handle("veloom:settings:setPreferences", (_e, patch: AppPreferencesPatch) => {
    const run = preferencesChain.then(
      () => applySetPreferences(patch),
      () => applySetPreferences(patch)
    );
    preferencesChain = run.catch(() => {});
    return run;
  });
  handle("veloom:settings:pickCliExecutable", async () => {
    const result = await dialog.showOpenDialog({
      title: t("rt.dialog.pickCliTitle"),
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
}
