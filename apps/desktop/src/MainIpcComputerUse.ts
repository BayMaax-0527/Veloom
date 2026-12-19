import { shell } from "electron";
import { z } from "zod";
import type { ComputerUseStatusSnapshot } from "@veloom/shared/ComputerUseTypes.js";
import { ensureComputerUseApprovalBridge, getComputerUseKillSwitch } from "./ComputerUseApprovalBridge.js";
import { launchDshNativeMacPermissionGuide } from "./ComputerUseNativeMacHelper.js";
import {
  DSH_NPM_PACKAGE,
  getComputerUseStatus,
  removeComputerUseAppRule,
  setComputerUseRoutePolicy,
  upsertComputerUseAppRule,
} from "./ComputerUseRuntime.js";
import { closeAllLiveSessions, revokeExtensionConnections, type MainRuntime } from "./MainRuntime.js";
import { installManagedNpmCliPackageForRuntime } from "./PluginRuntimePrerequisites.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

export function registerComputerUseIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle(
    "veloom:cua:getStatus",
    async (): Promise<ComputerUseStatusSnapshot> => {
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([]) }
  );

  handle(
    "veloom:cua:installRuntime",
    async (): Promise<{ ok: boolean; status: ComputerUseStatusSnapshot; error?: string }> => {
      const res = await installManagedNpmCliPackageForRuntime(rt, DSH_NPM_PACKAGE);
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
    async (_e, kind: "accessibility" | "screen"): Promise<{ ok: boolean }> => {
      if (process.platform === "darwin") {
        const status = await getComputerUseStatus(rt);
        if (status.helperAppPath) {
          const guided = await launchDshNativeMacPermissionGuide(status.helperAppPath, kind);
          if (guided.ok) return { ok: true };
        }
        const url =
          kind === "screen"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            : "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
        await shell.openExternal(url).catch(() => {});
        if (status.helperAppPath) {
          shell.showItemInFolder(status.helperAppPath);
        }
        return { ok: true };
      }
      if (process.platform === "win32") {
        await shell.openExternal("ms-settings:privacy").catch(() => {});
        return { ok: true };
      }
      return { ok: false };
    },
    { argsSchema: z.tuple([z.enum(["accessibility", "screen"])]) }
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
      const ks = getComputerUseKillSwitch(rt);
      return getComputerUseStatus(rt, Boolean(ks?.isActive()));
    },
    { argsSchema: z.tuple([z.string().trim().min(1).max(256), z.enum(["always_allow", "always_deny"])]) }
  );

  handle(
    "veloom:cua:removeAppRule",
    async (_e, appKey: string): Promise<ComputerUseStatusSnapshot> => {
      await removeComputerUseAppRule(rt.dataDir, appKey);
      // Revoke active CUA MCP connections so revoked app permissions cannot persist in an open REPL.
      await revokeExtensionConnections(rt, { preserveActiveTurns: true }).catch(() => {});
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
}
