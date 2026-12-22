import {
  type ComputerUseMonitorSnapshot,
  type ComputerUseStatusSnapshot,
  EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT,
} from "@veloom/shared/ComputerUseTypes.js";
import { clipboard, shell } from "electron";
import { z } from "zod";
import {
  clearComputerUseAppGrantState,
  ensureComputerUseApprovalBridge,
  evaluateComputerUseTargetPolicy,
  getComputerUseKillSwitch,
  getComputerUseMonitorHub,
} from "./ComputerUseApprovalBridge.js";
import { closeDshNativeMacPermissionGuide } from "./ComputerUseNativeMacHelper.js";
import {
  DSH_NPM_PACKAGE,
  getComputerUseStatus,
  invalidateComputerUseDetectionCache,
  readComputerUsePolicy,
  removeComputerUseAppRule,
  setComputerUseRoutePolicy,
  upsertComputerUseAppRule,
} from "./ComputerUseRuntime.js";
import { closeAllLiveSessions, type MainRuntime } from "./MainRuntime.js";
import { installManagedNpmCliPackageForRuntime } from "./PluginRuntimePrerequisites.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

export function registerComputerUseIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle(
    "veloom:cua:getStatus",
    async (): Promise<ComputerUseStatusSnapshot> => {
      invalidateComputerUseDetectionCache();
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:installRuntime",
    async (): Promise<{ ok: boolean; status: ComputerUseStatusSnapshot; error?: string }> => {
      const res = await installManagedNpmCliPackageForRuntime(rt, DSH_NPM_PACKAGE);
      invalidateComputerUseDetectionCache();
      getComputerUseMonitorHub(rt)?.invalidateHelperCache();
      if (res.ok) {
        await closeAllLiveSessions(rt, { preserveActiveTurns: true }).catch(() => {});
      }
      const ks = getComputerUseKillSwitch(rt);
      const status = await getComputerUseStatus(rt, Boolean(ks?.isActive()));
      return { ok: res.ok && Boolean(status.cliPath && status.versionOk), status, error: res.error };
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:openPermissionSettings",
    async (
      _e,
      kind: "accessibility" | "screen" | "calendars"
    ): Promise<{ ok: boolean; copiedPath?: string }> => {
      if (process.platform === "darwin") {
        if (kind === "calendars") {
          await shell
            .openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars")
            .catch(() => {});
          return { ok: true };
        }
        // Dismiss any previously opened upstream floating bar (incompatible with macOS 27's non-droppable list)
        // and instead stage the real LaunchServices DSH Computer Use.app, copy its exact path to clipboard,
        // and open the matching System Settings privacy pane cleanly.
        closeDshNativeMacPermissionGuide();
        const status = await getComputerUseStatus(rt);
        const copiedPath = status.helperAppPath ?? undefined;
        if (copiedPath) {
          clipboard.writeText(copiedPath);
        }
        const url =
          kind === "screen"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
        await shell.openExternal(url).catch(() => {});
        return { ok: true, copiedPath };
      }
      if (process.platform === "win32") {
        await shell.openExternal("ms-settings:privacy").catch(() => {});
        return { ok: true };
      }
      return { ok: false };
    },
    { argsSchema: z.tuple([z.enum(["accessibility", "screen", "calendars"])]) }
  );

  handle(
    "veloom:cua:revealHelper",
    async (): Promise<{ ok: boolean; path?: string }> => {
      const status = await getComputerUseStatus(rt);
      const target = status.helperAppPath || status.cliPath;
      if (!target) return { ok: false };
      shell.showItemInFolder(target);
      return { ok: true, path: target };
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:setRoutePolicy",
    async (_e, routePolicy: "auto" | "direct_only" | "force_inject"): Promise<ComputerUseStatusSnapshot> => {
      await setComputerUseRoutePolicy(rt.dataDir, routePolicy);
      await closeAllLiveSessions(rt, { preserveActiveTurns: true }).catch(() => {});
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([z.enum(["auto", "direct_only", "force_inject"])]) }
  );

  handle(
    "veloom:cua:setAppRule",
    async (
      _e,
      appName: string,
      decision: "always_allow" | "always_deny"
    ): Promise<ComputerUseStatusSnapshot> => {
      await upsertComputerUseAppRule(rt.dataDir, appName, decision);
      if (decision === "always_deny") {
        await clearComputerUseAppGrantState(rt, appName);
      }
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([z.string().trim().min(1).max(256), z.enum(["always_allow", "always_deny"])]) }
  );

  handle(
    "veloom:cua:removeAppRule",
    async (_e, appKey: string): Promise<ComputerUseStatusSnapshot> => {
      await removeComputerUseAppRule(rt.dataDir, appKey);
      // Clear in-memory approvals, top-bar grants, and active CUA MCP sessions immediately.
      await clearComputerUseAppGrantState(rt, appKey);
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([z.string().trim().min(1).max(256)]) }
  );

  handle(
    "veloom:cua:emergencyStop",
    async (): Promise<{ ok: boolean; abortedCount: number }> => {
      const host = await ensureComputerUseApprovalBridge(rt).catch(() => null);
      const abortedCount = host ? await host.killSwitch.trigger("ipc") : 0;
      return { ok: true, abortedCount };
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:getMonitorSnapshot",
    async (): Promise<ComputerUseMonitorSnapshot> => {
      const hub = getComputerUseMonitorHub(rt);
      return hub ? hub.getSnapshot() : { ...EMPTY_COMPUTER_USE_MONITOR_SNAPSHOT };
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:bringWindowToFront",
    async (
      _e,
      input: { appId?: string; appName: string; windowId?: string }
    ): Promise<{ ok: boolean; error?: string }> => {
      const policy = await readComputerUsePolicy(rt.dataDir);
      const verdict = evaluateComputerUseTargetPolicy({
        appName: input.appName,
        rawMessage: input.appId,
        selfPid: process.pid,
        selfBundleId: "com.veloom.desktop",
        appRules: policy.appRules,
      });
      if (verdict.decision === "hard_block" || verdict.decision === "deny") {
        return { ok: false, error: verdict.reason };
      }
      const host = await ensureComputerUseApprovalBridge(rt).catch(() => null);
      if (!host) return { ok: false, error: "桌面监控桥接未就绪" };
      return host.monitorHub.bringWindowToFront(input);
    },
    {
      argsSchema: z.tuple([
        z.strictObject({
          appId: z.string().max(1024).optional(),
          appName: z.string().trim().min(1).max(256),
          windowId: z.string().max(128).optional(),
        }),
      ]),
    }
  );

  handle(
    "veloom:cua:revokeSessionGrant",
    async (_e, appKey: string): Promise<{ ok: boolean }> => {
      const hub = getComputerUseMonitorHub(rt);
      if (hub) {
        await hub.revokeSessionGrant(appKey);
      } else {
        await removeComputerUseAppRule(rt.dataDir, appKey).catch(() => {});
        await clearComputerUseAppGrantState(rt, appKey);
      }
      return { ok: true };
    },
    { argsSchema: z.tuple([z.string().trim().min(1).max(256)]) }
  );

  handle(
    "veloom:cua:setOverlayVisible",
    async (_e, visible: boolean): Promise<{ ok: boolean }> => {
      const hub = getComputerUseMonitorHub(rt);
      hub?.setInAppOverlayVisible(visible);
      return { ok: true };
    },
    { argsSchema: z.tuple([z.boolean()]) }
  );

  handle(
    "veloom:cua:dismissMonitor",
    async (): Promise<{ ok: boolean }> => {
      const hub = getComputerUseMonitorHub(rt);
      hub?.dismissMonitor();
      return { ok: true };
    },
    { argsSchema: z.tuple([]) }
  );
}
