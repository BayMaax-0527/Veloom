import type { BrowserBridgeControlState } from "@veloom/shared/BrowserBridgeTypes.js";
import { BrowserBridge } from "./BrowserBridge.js";
import { broadcastWorkbenchEvent, markAppWritten, sendEvent, type MainRuntime } from "./MainRuntime.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";

export function createBrowserBridge(rt: MainRuntime): BrowserBridge {
  return new BrowserBridge({
    openBrowserTab: (url: string) => {
      sendEvent(rt, { type: "browser_open_url", url });
    },
    emitState: (state: BrowserBridgeControlState) => {
      broadcastWorkbenchEvent(rt, "veloom:browserBridge:state", state);
    },
    onDownloadSaved: (absPath: string) => {
      markAppWritten(rt, absPath);
      rt.loomCore?.workspaceSaved?.(absPath);
    },
  });
}

export function registerBrowserBridgeIpc(rt: MainRuntime): void {
  const handleWb = createScopedIpcRegistrar(rt, "main-or-workbench");

  handleWb("veloom:browserBridge:getState", () => rt.browserBridge.getState());
  handleWb("veloom:browserBridge:pause", () => rt.browserBridge.pauseByUser());
  handleWb("veloom:browserBridge:resume", () => rt.browserBridge.resumeByUser());
  handleWb("veloom:browserBridge:cancel", () => rt.browserBridge.cancelControl());
}
