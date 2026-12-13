import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { LoomCoreBridge } from "../../../packages/shared/src/LoomCoreTypes.js";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { TaskOperation } from "../../../packages/context-loom/src/core/Tasks.js";
import type { MainRuntime } from "./MainRuntime.js";

export function ownsLoomFrame(rt: MainRuntime,event: IpcMainInvokeEvent) {
  const owner = rt.mainWindow;
  return !!owner && !owner.isDestroyed() && event.sender === owner.webContents &&
    event.senderFrame === owner.webContents.mainFrame;
}

/** Foreground methods are explicitly registered. A signed delivery is reconstructed and confirmed in the host. */
export function registerCoreLoomIpc(rt: MainRuntime) {
  const guard = (event: IpcMainInvokeEvent) => {
    check(ownsLoomFrame(rt,event), "该窗口不能访问脉络");
  };
  const core = rt.loomCore;
  function handle<K extends keyof LoomCoreBridge>(name: K, fn: LoomCoreBridge[K]) {
    ipcMain.handle("veloom:core:" + name, (event, ...args: unknown[]) => {
      guard(event);
      return Reflect.apply(fn, core, args);
    });
  }
  handle("overview", core.overview);
  handle("configure", core.configure);
  handle("run", core.run);
  handle("retry", core.retry);
  handle("recheck", core.recheck);
  handle("inspectConnector", core.inspectConnector);
  handle("remember", core.remember);
  handle("planWork", core.planWork);
  handle("exportDocuments", core.exportDocuments);
  handle("arrange", core.arrange);
  handle("clearSource", core.clearSource);
  handle("deliveryIssue", core.deliveryIssue);
  handle("deliveryBatch", core.deliveryBatch);
  handle("deliveryList", core.deliveryList);
  handle("deliveryVerify", core.deliveryVerify);
  handle("deliveryRevoke", core.deliveryRevoke);
  handle("deliveryReview", core.deliveryReview);
  handle("cancel", core.cancel);
  handle("history", core.history);
  handle("inspect", core.inspect);
  handle("edit", core.edit);
  handle("decide", core.decide);
  handle("editPreview", core.editPreview);
  handle("checkPreview", core.checkPreview);
  ipcMain.handle("veloom:core:manual", (event, command: TaskOperation) => {
    guard(event);
    return core.update(command);
  });
}
