import type { BrowserBridgeControlState } from "@veloom/shared/BrowserBridgeTypes.js";
import { BrowserBridge } from "./BrowserBridge.js";
import { broadcastWorkbenchEvent, markAppWritten, sendEvent, type MainRuntime } from "./MainRuntime.js";
import { resolveScopedWorkbenchTargetIds } from "./MainRuntimeWorkspace.js";
import {
  assertDetachedWindowSessionScope,
  createScopedIpcRegistrar,
  resolveIpcSenderWindowId,
} from "./SecureIpc.js";

function idleBrowserBridgeState(): BrowserBridgeControlState {
  return {
    phase: "idle",
    sessionId: null,
    tabWebContentsId: null,
    url: "",
    title: "",
    activeAction: null,
    reason: null,
    lastDownloadRelativePath: null,
    updatedAt: Date.now(),
  };
}

export function createBrowserBridge(rt: MainRuntime): BrowserBridge {
  return new BrowserBridge({
    openBrowserTab: (url: string) => {
      sendEvent(rt, { type: "browser_open_url", url });
    },
    emitState: (state: BrowserBridgeControlState) => {
      const targets = resolveScopedWorkbenchTargetIds(rt, { sessionId: state.sessionId });
      broadcastWorkbenchEvent(rt, "veloom:browserBridge:state", state, undefined, targets);
    },
    onDownloadSaved: (absPath: string) => {
      markAppWritten(rt, absPath);
      rt.loomCore?.workspaceSaved?.(absPath);
    },
  });
}

export function registerBrowserBridgeIpc(rt: MainRuntime): void {
  const handleWb = createScopedIpcRegistrar(rt, "main-or-workbench");

  handleWb("veloom:browserBridge:getState", (e) => {
    const state = rt.browserBridge.getState();
    const senderWindowId = resolveIpcSenderWindowId(rt, e);
    if (senderWindowId === "main") return state;
    if (!senderWindowId || !state.sessionId) return idleBrowserBridgeState();
    try {
      assertDetachedWindowSessionScope(rt, e, state.sessionId);
      return state;
    } catch {
      return idleBrowserBridgeState();
    }
  });
  const guardActiveBridgeControl = (e: Electron.IpcMainInvokeEvent): BrowserBridgeControlState | null => {
    const state = rt.browserBridge.getState();
    const senderWindowId = resolveIpcSenderWindowId(rt, e);
    if (senderWindowId === "main") return null;
    if (!senderWindowId) throw new Error("未授权窗口无权控制浏览器自动化会话");
    if (!state.sessionId) return idleBrowserBridgeState();
    assertDetachedWindowSessionScope(rt, e, state.sessionId);
    return null;
  };
  handleWb(
    "veloom:browserBridge:pause",
    (e) => guardActiveBridgeControl(e) ?? rt.browserBridge.pauseByUser()
  );
  handleWb(
    "veloom:browserBridge:resume",
    (e) => guardActiveBridgeControl(e) ?? rt.browserBridge.resumeByUser()
  );
  handleWb(
    "veloom:browserBridge:cancel",
    (e) => guardActiveBridgeControl(e) ?? rt.browserBridge.cancelControl()
  );
}
