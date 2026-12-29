import { lstat } from "node:fs/promises";
import { canonicalPathsEqualSync, toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import type { MainRuntime } from "./MainRuntime.js";
import { assertInsideProject, registeredRoot } from "./MainRuntimeWorkspace.js";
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
        dockMode: request.dockMode,
        targetSessionId: request.targetSessionId,
        allowProjectSwitch: request.allowProjectSwitch,
        spaceFilePath: request.spaceFilePath,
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
    "veloom:workbench:openFileInDetachedWindow",
    async (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        return {
          ok: false,
          errorCode: "invalid_request",
          error: "Unauthorized window cannot open files in a detached workbench window",
        };
      }
      if (isDetachedWorkbenchWindowId(senderWindowId)) {
        const senderRoot = hub.getState(senderWindowId).group.projectRoot;
        if (!senderRoot || !canonicalPathsEqualSync(senderRoot, request.projectRoot)) {
          return {
            ok: false,
            errorCode: "invalid_request",
            error: "Detached window cannot open files belonging to another project",
          };
        }
      }
      if (request.entry.isDirectory) {
        return {
          ok: false,
          errorCode: "directory_not_supported",
          error: "Directories cannot be opened in a detached workbench window",
        };
      }
      let normalizedRequest = request;
      if (typeof rt.db?.listProjects === "function") {
        let safeRoot: string;
        let safeFile: string;
        try {
          safeRoot = registeredRoot(rt, request.projectRoot);
          safeFile = await assertInsideProject(rt, request.entry.path, safeRoot, false);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            errorCode: message.includes("尚未在 Veloom 中打开为项目")
              ? "project_not_found"
              : "invalid_request",
            error: message,
          };
        }
        const info = await lstat(safeFile).catch(() => null);
        if (!info || info.isDirectory() || info.isSymbolicLink()) {
          return {
            ok: false,
            errorCode: info?.isDirectory() ? "directory_not_supported" : "invalid_request",
            error: info?.isDirectory()
              ? "Directories cannot be opened in a detached workbench window"
              : "Target file does not exist or is a symbolic link",
          };
        }
        const relPosix = toProjectRelativePosixPath(safeRoot, safeFile) ?? request.entry.relativePath;
        normalizedRequest = {
          ...request,
          projectRoot: safeRoot,
          entry: {
            ...request.entry,
            path: safeFile,
            relativePath: relPosix,
            isDirectory: false,
            size: info.size,
            mtimeMs: info.mtimeMs,
          },
        };
      }
      return hub.openFileInDetachedWindow(normalizedRequest, senderWindowId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:findDetachedFile",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId) {
        return { found: false };
      }
      if (isDetachedWorkbenchWindowId(senderWindowId)) {
        const senderGroup = hub.getState(senderWindowId).group;
        if (!senderGroup.projectRoot) {
          return { found: false };
        }
        if (request.projectRoot && !canonicalPathsEqualSync(senderGroup.projectRoot, request.projectRoot)) {
          return { found: false };
        }
        return hub.findDetachedFile({
          ...request,
          projectId: senderGroup.projectId,
          projectRoot: senderGroup.projectRoot,
        });
      }
      return hub.findDetachedFile(request);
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
      return hub.consumeTransferSnapshot(tabId, senderWindowId);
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
      const senderGroup = hub.getState(senderWindowId).group;
      return hub.forwardToMainChat({
        ...payload,
        sourceWindowId: senderWindowId,
        projectId: senderGroup.projectId,
        projectRoot: senderGroup.projectRoot,
        projectName: senderGroup.projectName ?? payload.projectName,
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
    "veloom:workbench:toggleMaximizeWindow",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || senderWindowId === "main" || request.windowId !== senderWindowId) {
        return { ok: false, maximized: false };
      }
      return hub.toggleMaximizeWindow(senderWindowId);
    },
    { scope: "workbench-only" }
  );

  registerTypedIpc(
    rt,
    "veloom:workbench:requestCloseWindow",
    (event, request) => {
      const senderWindowId = resolveIpcSenderWindowId(rt, event);
      if (!senderWindowId || senderWindowId === "main" || request.windowId !== senderWindowId) {
        return { ok: false };
      }
      return hub.requestCloseWindow(senderWindowId);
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
