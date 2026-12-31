/**
 * Strict offline Content-Security-Policy for sandboxed HTML artifact/editor
 * srcDoc previews: permits self-contained inline scripts/styles and data/blob
 * media, while blocking all external network exfiltration, framing, and plugins.
 */
export const SRC_DOC_PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';";

/**
 * Script-free offline CSP for untrusted document previews (e.g. `.eml` HTML bodies).
 * Disables all script execution and framing while keeping inline styles and data/blob media.
 */
export const SRC_DOC_NOSCRIPT_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';";

export function buildSandboxResponseCsp(noscript: boolean): string {
  if (noscript) {
    return `${SRC_DOC_NOSCRIPT_PREVIEW_CSP} sandbox; frame-src 'none'; worker-src 'none';`;
  }
  return `${SRC_DOC_PREVIEW_CSP} sandbox allow-scripts allow-forms; frame-src 'none'; worker-src 'none';`;
}

export function parseSandboxRequestUrl(
  rawUrl: string,
  prefix = "veloom-app://sandbox/"
): { baseUrl: string; noscript: boolean } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "veloom-app:" || parsed.hostname !== "sandbox") return null;
    const id = parsed.pathname.replace(/^\/+/, "");
    if (!/^[a-f0-9-]{36}$/i.test(id)) return null;
    if (parsed.hash) return null;
    let noscript = false;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key === "noscript" && value === "1") {
        noscript = true;
      } else {
        return null;
      }
    }
    return { baseUrl: prefix + id, noscript };
  } catch {
    return null;
  }
}

export interface SurfaceAppOptions {
  /** "app" injects AppBlock theme/bridge bootstrap; "raw" preserves pristine author HTML/CSS. */
  mode?: "app" | "raw";
  /** When true, injects a zero-CSS measurement & bounded-zoom script for inline chat stages. */
  inlineStage?: boolean;
}

const EXISTING_CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi;
const DOCTYPE_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype\b[^>]*>/i;
const COMPLETE_HTML_DOC_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<html(?:\s|>))/i;
const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

/** Removes author-supplied CSP <meta> tags so Veloom's offline sandbox CSP is authoritative. */
export function stripAuthorCspMeta(rawHtml: string): string {
  return String(rawHtml ?? "").replace(EXISTING_CSP_META_RE, "");
}

/**
 * Pure structural detector for full HTML documents (<!doctype html> or <html>).
 * Never decides based on line/character length so short teaching snippets stay code blocks
 * and complete HTML apps always open on the consistent inline interactive stage.
 */
export function isCompleteHtmlDocument(code: string): boolean {
  return COMPLETE_HTML_DOC_RE.test(String(code ?? ""));
}

/** Extracts a concise sanitized <title> label from raw HTML if present. */
export function extractHtmlDocumentTitle(code: string): string | null {
  const m = HTML_TITLE_RE.exec(String(code ?? ""));
  if (!m?.[1]) return null;
  const cleaned = m[1]
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 64 ? `${cleaned.slice(0, 63)}…` : cleaned;
}

/**
 * Bounded adaptive zoom algorithm for inline chat HTML / AppBlock stages:
 * - Scales horizontally when content exceeds stage width;
 * - Scales vertically ONLY when slightly taller (1.0x–1.45x) so it fits cleanly in one view,
 *   never crushing long multi-screen pages (which remain scrollable at 1.0x);
 * - Clamps strictly to [0.75, 1.0] in 0.05 steps so text stays legible and controls clickable;
 * - Content still exceeding bounds at 0.75x scrolls natively in both X and Y axes.
 */
export function computeInlineHtmlScale(input: {
  contentW: number;
  contentH: number;
  stageW: number;
  stageH: number;
}): number {
  const { contentW, contentH, stageW, stageH } = input;
  if (!(contentW > 0 && contentH > 0 && stageW > 0 && stageH > 0)) return 1;
  const sx = contentW > stageW ? stageW / contentW : 1;
  const heightRatio = contentH / stageH;
  const sy = heightRatio > 1 && heightRatio <= 1.45 ? stageH / contentH : 1;
  const raw = Math.min(1, sx, sy);
  if (raw >= 0.995) return 1;
  const clamped = Math.max(0.75, Math.min(1, raw));
  const stepped = Math.floor(clamped * 20 + 1e-9) / 20;
  return Math.max(0.75, Math.min(1, Number(stepped.toFixed(2))));
}

export const ISOLATED_PDF_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none';";

/**
 * Injects strict offline CSP into HTML so isolated PDF/PNG rendering can never fetch
 * remote stylesheets, scripts, fonts, or images.
 * Prepends immediately after any leading DOCTYPE (never inside a regex-matched <head>,
 * which can be tricked by HTML attributes containing "<head>").
 */
export function buildIsolatedPdfHtml(rawHtml: string): string {
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${ISOLATED_PDF_CSP}">`;
  const source = stripAuthorCspMeta(rawHtml);
  const doctypeMatch = DOCTYPE_RE.exec(source);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${source.slice(0, idx)}${cspTag}${source.slice(idx)}`;
  }
  if (/^\s*(?:<!--[\s\S]*?-->\s*)*<html(?:\s|>)/i.test(source)) {
    return `${cspTag}${source}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspTag}</head><body>${source}</body></html>`;
}

// Sandboxed pages have opaque origins. A message can only propose a draft or a copy;
// the host renders a separate button and never treats the frame as a user gesture.
export const SURFACE_APP_BOOTSTRAP = `<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:where(*,::before,::after){box-sizing:border-box}body{background:var(--vl-bg);color:var(--vl-text);font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.55;margin:12px}canvas,svg,img{max-width:100%}:where(button,input,select,textarea){font:inherit;color:inherit}:where(button){display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:28px;padding:0 12px;margin-block:2px;border-radius:var(--vl-radius-sm,8px);border:1px solid var(--vl-border-l2,var(--vl-border));background:var(--vl-subtle,var(--vl-surface));color:var(--vl-text);font-size:12px;font-weight:500;line-height:1.2;vertical-align:middle;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}:where(button:hover:not(:disabled)){background:var(--vl-hover-solid,var(--vl-surface));border-color:var(--vl-border)}:where(button:disabled){opacity:.48;cursor:not-allowed}:where(input:not([type=checkbox],[type=radio],[type=range],[type=color]),select,textarea){min-height:28px;padding:4px 8px;border-radius:var(--vl-radius-sm,8px);border:1px solid var(--vl-border-l2,var(--vl-border));background:var(--vl-surface,var(--vl-bg));color:var(--vl-text)}:where(button,input,select,textarea):focus-visible{outline:2px solid var(--vl-accent);outline-offset:1px}</style>
<script>
(()=>{
const send=(type,text)=>parent.postMessage({type,text},"*");
window.veloomApp=Object.freeze({ask:text=>send("ask",text),copy:text=>send("copy",text),openWorkbench:()=>send("expand","")});
let currentZoom=1;
let measuring=false;
const applyZoom=(z)=>{
  const next=typeof z==="number"&&Number.isFinite(z)?Math.max(0.75,Math.min(1,z)):1;
  currentZoom=next;
  measuring=true;
  document.documentElement.style.zoom=String(next);
  if(next<1){
    document.documentElement.style.overflow="auto";
  }else{
    document.documentElement.style.removeProperty("overflow");
  }
  requestAnimationFrame(()=>{measuring=false;});
};
const measureNatural=()=>{
  measuring=true;
  const prev=document.documentElement.style.zoom;
  document.documentElement.style.zoom="1";
  const de=document.documentElement;
  const b=document.body;
  const w=Math.ceil(Math.max(de?de.scrollWidth:0,b?b.scrollWidth:0,b?b.getBoundingClientRect().width:0));
  const h=Math.ceil(Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0,b?b.getBoundingClientRect().height+24:0));
  document.documentElement.style.zoom=prev||String(currentZoom);
  requestAnimationFrame(()=>{measuring=false;});
  return {width:w,height:h};
};
addEventListener("message",e=>{
  if(e.source!==parent)return;
  if(e.data?.type==="theme"){
    for(const [key,value] of Object.entries(e.data.tokens||{}))document.documentElement.style.setProperty(key,value);
    document.documentElement.style.colorScheme=e.data.scheme;
  } else if(e.data?.type==="scale"){
    applyZoom(e.data.scale);
  }
});
addEventListener("DOMContentLoaded",()=>{
  let timer;
  const report=()=>{
    if(measuring)return;
    clearTimeout(timer);
    timer=setTimeout(()=>{
      const m=measureNatural();
      parent.postMessage({type:"resize",height:m.height},"*");
      parent.postMessage({type:"measure",width:m.width,height:m.height},"*");
    },60);
  };
  if(document.body)new ResizeObserver(report).observe(document.body);
  report();
});
})();
</script>`;

// Zero-CSS helper injected ONLY into raw-mode inline chat stages so author styles stay
// 100% untouched while parent receives natural dimensions and applies bounded [0.75, 1.0] zoom.
const RAW_INLINE_STAGE_SCRIPT = `<script>
(()=>{
let currentZoom=1;
let measuring=false;
const applyZoom=(z)=>{
  const next=typeof z==="number"&&Number.isFinite(z)?Math.max(0.75,Math.min(1,z)):1;
  currentZoom=next;
  measuring=true;
  document.documentElement.style.zoom=String(next);
  const de=document.documentElement;
  const overflowsX=de&&de.scrollWidth*next>window.innerWidth+1;
  const overflowsY=de&&de.scrollHeight*next>window.innerHeight+1;
  if(next<1||overflowsX||overflowsY){
    document.documentElement.style.overflow="auto";
  }else{
    document.documentElement.style.removeProperty("overflow");
  }
  requestAnimationFrame(()=>{measuring=false;});
};
const measureNatural=()=>{
  measuring=true;
  const prev=document.documentElement.style.zoom;
  document.documentElement.style.zoom="1";
  const de=document.documentElement;
  const b=document.body;
  const w=Math.ceil(Math.max(de?de.scrollWidth:0,b?b.scrollWidth:0));
  const h=Math.ceil(Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0));
  document.documentElement.style.zoom=prev||String(currentZoom);
  requestAnimationFrame(()=>{measuring=false;});
  return {width:w,height:h};
};
addEventListener("message",e=>{
  if(e.source!==parent)return;
  if(e.data?.type==="scale")applyZoom(e.data.scale);
});
const schedule=()=>{
  let timer;
  const report=()=>{
    if(measuring)return;
    clearTimeout(timer);
    timer=setTimeout(()=>{
      const m=measureNatural();
      parent.postMessage({type:"measure",width:m.width,height:m.height},"*");
    },80);
  };
  if(document.body)new ResizeObserver(report).observe(document.body);
  report();
};
if(document.readyState==="loading")addEventListener("DOMContentLoaded",schedule,{once:true});
else schedule();
})();
</script>`;

/**
 * Finds the exact UTF-16 offset of the last genuine `</body>` closing tag in `html`
 * without calling `.toLowerCase()` on the whole string (which can shift indices on
 * Unicode case-folding characters such as U+0130 `İ` -> `i\u0307`) and while skipping
 * HTML comments, raw-text elements (`<script>`, `<style>`, `<textarea>`, `<xmp>`),
 * and quoted HTML attribute values.
 */
export function findLastHtmlBodyCloseIndex(html: string): number {
  const len = html.length;
  let i = 0;
  let lastBodyClose = -1;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    // 1. HTML comment: <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    // 2. Closing tag: </body ...> or other </tag>
    if (html[lt + 1] === "/") {
      const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/i.exec(html.slice(lt, lt + 64));
      if (closeMatch) {
        if (closeMatch[1]!.toLowerCase() === "body") {
          lastBodyClose = lt;
        }
        i = lt + closeMatch[0].length;
        continue;
      }
      i = lt + 2;
      continue;
    }

    // 3. Opening tag: <tag ...> (respecting quoted attribute values)
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt, lt + 64));
    if (!openMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = openMatch[1]!.toLowerCase();
    let j = lt + openMatch[0].length;
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        j++;
        break;
      }
      j++;
    }

    const selfClosing = j >= 2 && html[j - 2] === "/";
    if (
      !selfClosing &&
      (tagName === "script" || tagName === "style" || tagName === "textarea" || tagName === "xmp")
    ) {
      const endRe = new RegExp(`</${tagName}\\s*>`, "gi");
      endRe.lastIndex = j;
      const endMatch = endRe.exec(html);
      if (!endMatch) break;
      i = endMatch.index + endMatch[0].length;
      continue;
    }

    i = j;
  }

  return lastBodyClose;
}

export function buildSandboxHtmlDocument(entry: {
  html: string;
  mode: "app" | "raw";
  inlineStage: boolean;
  noscript?: boolean;
}): string {
  const cleaned = stripAuthorCspMeta(entry.html);
  if (entry.noscript) {
    return cleaned;
  }
  if (entry.mode === "raw") {
    if (!entry.inlineStage) return cleaned;
    const lastBodyClose = findLastHtmlBodyCloseIndex(cleaned);
    if (lastBodyClose !== -1) {
      return `${cleaned.slice(0, lastBodyClose)}${RAW_INLINE_STAGE_SCRIPT}${cleaned.slice(lastBodyClose)}`;
    }
    return `${cleaned}${RAW_INLINE_STAGE_SCRIPT}`;
  }
  return SURFACE_APP_BOOTSTRAP + cleaned;
}

/**
 * Injects an offline CSP <meta> tag into raw HTML before passing it to a
 * sandboxed <iframe srcDoc>, stripping any author-supplied CSP meta tags first.
 * Prepends immediately after any leading DOCTYPE (never into a regex-matched
 * <head>, which could appear inside HTML comments or attributes).
 */
export function injectSrcDocCsp(rawHtml: string, options?: { noscript?: boolean }): string {
  const cleaned = stripAuthorCspMeta(rawHtml);
  const csp = options?.noscript ? SRC_DOC_NOSCRIPT_PREVIEW_CSP : SRC_DOC_PREVIEW_CSP;
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const doctypeMatch = DOCTYPE_RE.exec(cleaned);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${cleaned.slice(0, idx)}${metaTag}${cleaned.slice(idx)}`;
  }
  return `${metaTag}${cleaned}`;
}

/**
 * Builds the Content-Security-Policy header applied to Veloom's trusted host
 * renderer windows (MainWindow and LoomiPopup).
 */
export function buildHostWindowCsp(options?: { devUrl?: string | null }): string {
  let devOrigin = "";
  let devWsOrigin = "";
  if (options?.devUrl) {
    try {
      const parsed = new URL(options.devUrl);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        devOrigin = parsed.origin;
        devWsOrigin = `${parsed.protocol === "https:" ? "wss:" : "ws:"}//${parsed.host}`;
      }
    } catch {
      // ignore invalid dev URL
    }
  }

  const scriptSrc = devOrigin
    ? `'self' 'unsafe-inline' 'wasm-unsafe-eval' ${devOrigin}`
    : "'self' 'wasm-unsafe-eval'";
  const connectSrc = devOrigin
    ? `'self' data: blob: veloom-media: ${devOrigin} ${devWsOrigin}`
    : "'self' data: blob: veloom-media:";

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: veloom-media:",
    "media-src 'self' data: blob: veloom-media:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob: data: veloom-app://sandbox",
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}
