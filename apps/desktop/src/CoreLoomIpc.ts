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

/** No generic callable method, exchange of model results, raw input import or execution transport. */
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
