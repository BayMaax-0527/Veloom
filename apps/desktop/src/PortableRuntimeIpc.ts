import type { PortableRuntimeProgress, PortableRuntimeSource } from "@veloom/shared/Types.js";
import { session } from "electron";
import { z } from "zod";
import { hasPendingGoalRun } from "./GoalDriverHelpers.js";
import { isLoomiReplication, readLoomiGoal } from "./LoomiReplication.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { systemCliProxy } from "./MarketplaceActions.js";
import { PortableRuntimeService } from "./PortableRuntimeService.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

async function resolveSystemProxyEnvForUrl(targetUrl: string): Promise<Record<string, string>> {
  const alreadySet = PROXY_ENV_KEYS.some((key) => Boolean(process.env[key]?.trim()));
  if (alreadySet) return {};
  const pac = await session.defaultSession.resolveProxy(targetUrl).catch(() => "");
  const proxyUrl = systemCliProxy(pac);
  if (!proxyUrl) return {};
  const env: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) env[key] = proxyUrl;
  return env;
}

export function createPortableRuntimeService(
  rt: MainRuntime,
  loomReady?: Promise<unknown>
): PortableRuntimeService {
  const service = new PortableRuntimeService({
    dataDir: rt.dataDir,
    fetchImpl: electronFetch,
    resolveProxyEnv: resolveSystemProxyEnvForUrl,
    emitInstallProgress: (progress: PortableRuntimeProgress) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:runtime:installProgress", progress);
    },
  });
  // Startup is concurrent. The chat database cannot answer for a Loomi session.
  void Promise.resolve(loomReady)
    .then(() =>
      service.scratch.collectExpired((sessionId, runId) => {
        if (sessionId === `schedule:${runId}`) {
          const run = rt.db?.getTaskRun(runId);
          return Boolean(run?.replication && (run.status === "partial" || run.status === "running"));
        }
        if (isLoomiReplication(sessionId)) {
          const db = rt.loomCore?.loomDb;
          return !db?.isOpen || hasPendingGoalRun(readLoomiGoal(db, sessionId), runId);
        }
        const goal = rt.db?.getSessionActiveGoal?.(sessionId);
        return hasPendingGoalRun(goal, runId);
      })
    )
    .catch(() => {});
  return service;
}

export function registerPortableRuntimeIpc(rt: MainRuntime): void {
  const handleMain = createScopedIpcRegistrar(rt, "main-only");

  handleMain("veloom:runtime:getStatus", () => rt.portableRuntimeService.getStatus());

  handleMain(
    "veloom:runtime:install",
    (_e, source?: PortableRuntimeSource) => rt.portableRuntimeService.install(source ?? "auto"),
    { argsSchema: z.tuple([z.enum(["auto", "official", "mirror"]).nullish()]) }
  );

  handleMain("veloom:runtime:cancelInstall", () => {
    rt.portableRuntimeService.cancelInstall();
    return { ok: true };
  });

  handleMain("veloom:runtime:uninstall", () => rt.portableRuntimeService.uninstall());
}
