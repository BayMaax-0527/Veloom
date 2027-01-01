import type { IpcMainInvokeEvent } from "electron";
import type { LoomCoreBridge } from "@veloom/shared/LoomCoreTypes.js";
import type { TaskOperation } from "@veloom/context-loom/core/TaskContract.js";
import { listAttachableWorkspaceFiles } from "./CoreDeliveryAttachables.js";
import type { MainRuntime } from "./MainRuntime.js";
import { isTrustedIpcEvent, registerSecureIpc } from "./SecureIpc.js";

export function ownsLoomFrame(rt: MainRuntime, event: IpcMainInvokeEvent) {
  return isTrustedIpcEvent(rt, event, "main-only");
}

/** Foreground methods are explicitly registered. A signed delivery is reconstructed and confirmed in the host. */
export function registerCoreLoomIpc(rt: MainRuntime) {
  const core = rt.loomCore;
  function handle<K extends keyof LoomCoreBridge>(name: K, fn: LoomCoreBridge[K]) {
    registerSecureIpc(
      rt,
      "veloom:core:" + name,
      (_event, ...args: unknown[]) => Reflect.apply(fn, core, args),
      { scope: "main-only", denyMessage: "该窗口不能访问脉络" }
    );
  }
  registerSecureIpc(rt, "veloom:core:overview", () => core.overview(), {
    scope: "main-or-workbench",
    denyMessage: "该窗口不能访问脉络",
  });
  handle("lite", core.lite);
  handle("setEnabled", core.setEnabled);
  handle("configure", core.configure);
  handle("run", core.run);
  handle("retry", core.retry);
  handle("inspectConnector", core.inspectConnector);
  handle("clearSource", core.clearSource);
  handle("resetSourceClear", core.resetSourceClear);
  handle("deliveryIssue", core.deliveryIssue);
  handle("deliveryBatch", core.deliveryBatch);
  handle("deliveryList", core.deliveryList);
  handle("deliveryVerify", core.deliveryVerify);
  handle("deliveryRevoke", core.deliveryRevoke);
  handle("deliveryReview", core.deliveryReview);
  handle("cancel", core.cancel);
  handle("controlBackground", core.controlBackground);
  handle("saveQuote", core.saveQuote);
  handle("previewBriefExport", core.previewBriefExport);
  handle("exportBrief", core.exportBrief);
  registerSecureIpc(
    rt,
    "veloom:core:manual",
    (event, command: TaskOperation) => {
      if (!ownsLoomFrame(rt, event) && command.op !== "create") {
        throw new Error("独立工作台窗口仅允许新建待办");
      }
      return core.update(command);
    },
    {
      scope: "main-or-workbench",
      denyMessage: "该窗口不能访问脉络",
    }
  );
  registerSecureIpc(
    rt,
    "veloom:core:listAttachableFiles",
    (_event, domain?: "work" | "personal") => listAttachableWorkspaceFiles(rt, domain),
    { scope: "main-only", denyMessage: "该窗口不能访问脉络" }
  );
}
