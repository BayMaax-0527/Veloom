import { createHash } from "node:crypto";
import type { MainRuntime } from "./MainRuntime.js";
import { assertDetachedWindowSessionScope, isTrustedIpcEvent, registerTypedIpc } from "./SecureIpc.js";
import { prepareSurfaceApp } from "./SurfaceSandbox.js";

export function registerSurfaceIpc(rt: MainRuntime) {
  const popupReply = new WeakMap<Electron.WebContents, string>();
  registerTypedIpc(
    rt,
    "veloom:surface:app",
    (event, html, options) => prepareSurfaceApp(event.sender.id, html, options),
    { scope: "all-windows" }
  );
  registerTypedIpc(
    rt,
    "veloom:surface:state",
    async (event, request) => {
      const owner = request.owner;
      const isMain = isTrustedIpcEvent(rt, event, "main-only");
      const isWorkbenchChat = owner.kind === "chat" && isTrustedIpcEvent(rt, event, "workbench-only");
      const isPopupOwnReply =
        owner.kind === "loomi" &&
        isTrustedIpcEvent(rt, event, "loomi-only") &&
        popupReply.get(event.sender) === owner.turnId;
      if (!isMain && !isWorkbenchChat && !isPopupOwnReply) {
        throw Error("仅可访问本窗口当前回复");
      }
      if (isWorkbenchChat && owner.kind === "chat") {
        assertDetachedWindowSessionScope(rt, event, owner.sessionId);
      }
      return owner.kind === "chat" ? rt.db.surface(request) : rt.loomCore.surface(request);
    },
    { scope: "all-windows" }
  );

  // Project tabs can request a manual task, but must never receive the private agent journal.
  registerTypedIpc(
    rt,
    "veloom:surface:promote",
    async (event, input) => {
      const { title, domain, ...source } = input;
      if (source.owner.kind !== "chat") throw Error("回复已失效");
      assertDetachedWindowSessionScope(rt, event, source.owner.sessionId);
      if (!rt.db.surface(source).canShare) throw Error("回复已失效");
      const requestId = "surface:" + createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const result = await rt.loomCore.lite({ op: "create", title, domain, requestId });
      return "workId" in result && typeof result.workId === "string";
    },
    { scope: "main-or-workbench" }
  );
  return (sender: Electron.WebContents, id: string) => {
    popupReply.set(sender, id);
  };
}
