import { z } from "zod";
import type { PortableRuntimeProgress, PortableRuntimeSource } from "@veloom/shared/Types.js";
import { electronFetch, type MainRuntime } from "./MainRuntime.js";
import { PortableRuntimeService } from "./PortableRuntimeService.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

export function createPortableRuntimeService(rt: MainRuntime): PortableRuntimeService {
  return new PortableRuntimeService({
    dataDir: rt.dataDir,
    fetchImpl: electronFetch,
    emitInstallProgress: (progress: PortableRuntimeProgress) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:runtime:installProgress", progress);
    },
  });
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
