import { createHash } from "node:crypto";
import type { MainRuntime } from "./MainRuntime.js";
import { isTrustedIpcEvent, registerTypedIpc } from "./SecureIpc.js";
import { prepareSurfaceApp } from "./SurfaceSandbox.js";

export function registerSurfaceIpc(rt: MainRuntime) {
  const popupReply = new WeakMap<Electron.WebContents, string>();
  registerTypedIpc(
    rt,
    "veloom:surface:app",
    (event, html, options) => prepareSurfaceApp(event.sender.id, html, options),
    { scope: "main-or-loomi" }
  );
  registerTypedIpc(
    rt,
    "veloom:surface:state",
    async (event, request) => {
      const owner = request.owner;
      if (
        !isTrustedIpcEvent(rt, event, "main-only") &&
        (owner.kind !== "loomi" || popupReply.get(event.sender) !== owner.turnId)
      )
        throw Error("仅可访问本窗口当前回复");
      return owner.kind === "chat" ? rt.db.surface(request) : rt.loomCore.surface(request);
    },
    { scope: "main-or-loomi" }
  );

  // Project tabs can request a manual task, but must never receive the private agent journal.
  registerTypedIpc(rt, "veloom:surface:promote", async (_event, input) => {
    const { title, domain, ...source } = input;
    if (source.owner.kind !== "chat" || !rt.db.surface(source).canShare) throw Error("回复已失效");
    const requestId = "surface:" + createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const result = await rt.loomCore.lite({ op: "create", title, domain, requestId });
    return "workId" in result && typeof result.workId === "string";
  });
  return (sender: Electron.WebContents, id: string) => {
    popupReply.set(sender, id);
  };
}
