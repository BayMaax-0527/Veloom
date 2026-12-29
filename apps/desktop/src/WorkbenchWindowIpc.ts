import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import type { MainRuntime } from "./MainRuntime.js";
import { registerTypedIpc, resolveIpcSenderWindowId } from "./SecureIpc.js";
import { WorkbenchWindowHub } from "./WorkbenchWindowHub.js";

function ensureHub(rt: MainRuntime): WorkbenchWindowHub {
  if (!rt.workbenchHub) {
    rt.workbenchHub = new WorkbenchWindowHub(rt);
  }
  return rt.workbenchHub;
}

export function registerWorkbenchWindowIpc(rt: MainRuntime): void {
  const hub = ensureHub(rt);

  registerTypedIpc(
    rt,
    "veloom:workbench:getState",
    (event, requestedWindowId) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        throw new Error("未授权窗口禁止读取工作台状态");
      }
      const targetWindowId = requestedWindowId ?? senderWindowId;
      if (senderWindowId !== "main" && targetWindowId !== senderWindowId) {
        throw new Error("独立工作台窗口仅可读取自身状态");
      }
      return hub.getState(targetWindowId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:syncMainGroup",
    (event, snapshot) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        throw new Error("未授权窗口禁止同步工作台状态");
      }
      if (isDetachedWorkbenchWindowId(senderWindowId)) {
        return hub.syncDetachedGroup(senderWindowId, snapshot);
      }
      return hub.syncMainGroup(snapshot);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:detachTabs",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || (senderWindowId !== "main" && request.sourceWindowId !== senderWindowId)) {
        return {
          ok: false,
          errorCode: "invalid_request",
          error: "Detached window cannot detach tabs from another window",
        };
      }
      return hub.detachTabs(request);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:mergeTabs",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || (senderWindowId !== "main" && request.sourceWindowId !== senderWindowId)) {
        return {
          ok: false,
          errorCode: "invalid_request",
          error: "Detached window may only merge tabs from itself",
        };
      }
      return hub.mergeTabs(request);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:dockWindow",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || senderWindowId === "main" || request.windowId !== senderWindowId) {
        return { ok: false, error: "Detached window may only dock itself" };
      }
      return hub.dockWindowToMain(senderWindowId, {
        insertIndex: request.insertIndex,
        transferSnapshots: request.transferSnapshots,
      });
    },
    { scope: "workbench-only" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:closeEmptyWindow",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || (senderWindowId !== "main" && request.windowId !== senderWindowId)) {
        return { ok: false, closed: false };
      }
      return hub.closeEmptyWindow(request, {
        allowSenderSelfEmpty: Boolean(
          isDetachedWorkbenchWindowId(senderWindowId) && request.windowId === senderWindowId
        ),
      });
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:consumeTransfer",
    (event, tabId) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        return { ok: false, snapshot: null };
      }
      return hub.consumeTransferSnapshot(tabId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:forwardToMainChat",
    (event, payload) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || senderWindowId === "main") {
        return { ok: false, error: "Forwarding is only allowed from detached workbench windows" };
      }
      return hub.forwardToMainChat({
        ...payload,
        sourceWindowId: senderWindowId,
      });
    },
    { scope: "workbench-only" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:reportDropZones",
    (event, payload) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || payload.windowId !== senderWindowId) {
        return { ok: false };
      }
      return hub.reportDropZones(payload);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:dragStart",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || request.sourceWindowId !== senderWindowId) {
        return { ok: false, error: "Drag source mismatch" };
      }
      return hub.dragStart(request);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:dragMove",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || request.sourceWindowId !== senderWindowId) {
        return { ok: false, dropTarget: null };
      }
      return hub.dragMove(request);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:dragEnd",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || request.sourceWindowId !== senderWindowId) {
        return { ok: false, action: "noop", errorCode: "invalid_request", error: "Drag source mismatch" };
      }
      return hub.dragEnd(request);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:moveWindow",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || senderWindowId === "main" || request.windowId !== senderWindowId) {
        return { ok: false };
      }
      return hub.moveWindow(request);
    },
    { scope: "workbench-only" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:restoreLayout",
    (event, layout) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (senderWindowId !== "main") {
        return {
          ok: false,
          restoredWindowIds: [],
          skippedCount: 0,
          error: "Only main window may restore layout",
        };
      }
      return hub.restoreLayout(layout);
    },
    { scope: "main-only" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:listWindows",
    (event) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        throw new Error("未授权窗口禁止查询工作台窗口列表");
      }
      return hub.listWindows();
    },
    { scope: "main-or-workbench" }
  );
}
