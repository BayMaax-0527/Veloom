import { randomUUID } from "node:crypto";
import { protocol, session, type WebContents } from "electron";
import { SRC_DOC_PREVIEW_CSP } from "@veloom/shared/HtmlPreviewCsp.js";

const prefix = "veloom-app://sandbox/";
const pending = new Map<string, { html: string; senderId: number }>();

// Sandboxed pages have opaque origins. A message can only propose a draft or a copy;
// the host renders a separate button and never treats the frame as a user gesture.
const bootstrap = `<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{background:var(--vl-bg);color:var(--vl-text);font-family:system-ui,sans-serif;margin:12px}canvas,svg,img{max-width:100%}button,input,select{font:inherit}</style>
<script>
(()=>{
const send=(type,text)=>parent.postMessage({type,text},"*");
window.veloomApp=Object.freeze({ask:text=>send("ask",text),copy:text=>send("copy",text),openWorkbench:()=>send("expand","")});
addEventListener("message",e=>{
  if(e.source!==parent||e.data?.type!=="theme")return;
  for(const [key,value] of Object.entries(e.data.tokens))document.documentElement.style.setProperty(key,value);
  document.documentElement.style.colorScheme=e.data.scheme;
});
addEventListener("DOMContentLoaded",()=>{
  let timer;
  const report=()=>{clearTimeout(timer);timer=setTimeout(()=>parent.postMessage({type:"resize",height:Math.ceil(document.body.getBoundingClientRect().height)+24},"*"),50)};
  new ResizeObserver(report).observe(document.body);report();
});
})();
</script>`;

export function prepareSurfaceApp(senderId: number, html: string) {
  if (html.length > 256 * 1024 || pending.size >= 16) throw Error("离线应用过大或待加载的页面过多");
  installRequestGuard();
  const url = prefix + randomUUID();
  pending.set(url, { html, senderId });
  setTimeout(() => pending.delete(url), 15000).unref();
  return url;
}
export function installSurfaceSandbox() {
  protocol.handle("veloom-app", (request) => {
    const entry = pending.get(request.url);
    if (!entry || request.method !== "GET") return new Response(null, { status: 404 });
    pending.delete(request.url);
    return new Response(bootstrap + entry.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          SRC_DOC_PREVIEW_CSP +
          " sandbox allow-scripts; frame-src 'none'; worker-src 'none'; object-src 'none';",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-DNS-Prefetch-Control": "off",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), usb=(), serial=(), payment=()",
      },
    });
  });
}

// Electron allows only one onBeforeRequest handler on a session. Keep the
// default session untouched until a user actually starts an offline app.
let guarding = false;
function installRequestGuard() {
  if (guarding) return;
  session.defaultSession.webRequest.onBeforeRequest((d, respond) => {
    if (d.url.startsWith("veloom-app:")) {
      const item = pending.get(d.url);
      respond({ cancel: !item || item.senderId !== d.webContentsId || d.resourceType !== "subFrame" });
      return;
    }
    let fromApp = true;
    try {
      fromApp = !!d.frame?.url.startsWith(prefix) || d.referrer.startsWith(prefix);
    } catch {
      // A detached frame has no valid network authority.
    }
    respond({ cancel: fromApp && !d.url.startsWith("data:") && !d.url.startsWith("blob:") });
  });
  guarding = true;
}
export function guardSurfaceNavigation(contents: WebContents) {
  contents.on("will-frame-navigate", (event) => {
    if (
      event.frame?.url.startsWith(prefix) ||
      event.initiator?.url.startsWith(prefix) ||
      (event.isMainFrame && event.url.startsWith("veloom-app:"))
    )
      event.preventDefault();
  });
}
