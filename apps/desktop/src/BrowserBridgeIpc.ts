import type { BrowserBridgeControlState } from "@veloom/shared/BrowserBridgeTypes.js";
import { BrowserBridge } from "./BrowserBridge.js";
import { markAppWritten, sendEvent, type MainRuntime } from "./MainRuntime.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";

export function createBrowserBridge(rt: MainRuntime): BrowserBridge {
  return new BrowserBridge({
    openBrowserTab: (url: string) => {
      sendEvent(rt, { type: "browser_open_url", url });
    },
    emitState: (state: BrowserBridgeControlState) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:browserBridge:state", state);
    },
    onDownloadSaved: (absPath: string) => {
      markAppWritten(rt, absPath);
      sendEvent(rt, { type: "file_changed", filePath: absPath });
    },
  });
}

export function registerBrowserBridgeIpc(rt: MainRuntime): void {
  const handleMain = createScopedIpcRegistrar(rt, "main-only");

  handleMain("veloom:browserBridge:getState", () => rt.browserBridge.getState());
  handleMain("veloom:browserBridge:pause", () => rt.browserBridge.pauseByUser());
  handleMain("veloom:browserBridge:resume", () => rt.browserBridge.resumeByUser());
  handleMain("veloom:browserBridge:cancel", () => rt.browserBridge.cancelControl());
}
