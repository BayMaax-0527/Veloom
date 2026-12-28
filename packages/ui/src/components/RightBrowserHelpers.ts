import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import { sanitizeTrustDisplayText } from "./ComputerUseAuthCard.js";

export interface BrowserHistoryItem {
  url: string;
  title: string;
  visitedAt: string;
}

export const HISTORY_KEY = "veloom:browser-history";
export const MAX_HISTORY = 50;
export const MAX_WEB_EXCERPT_CHARS = 12_000;
const UNTRUSTED_EXCERPT_START = "<<<BEGIN_UNTRUSTED_WEB_EXCERPT>>>";
const UNTRUSTED_EXCERPT_END = "<<<END_UNTRUSTED_WEB_EXCERPT>>>";
const UNSAFE_URL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const URI_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|key|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|pass|session|session[_-]?id|sid|jwt|bearer|code|oauth|sig|signature|credential|cred|ticket|nonce|state|csrf|xsrf|x-amz-security-token|x-amz-signature|x-amz-credential)$/i;
const SENSITIVE_VALUE_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}|(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}|Bearer\s+\S+)/;
const SENSITIVE_HASH_RE =
  /(?:^|[#&?])(?:access_token|id_token|refresh_token|token|code|secret|api_?key|auth|session|state|jwt|password)=/i;
const LOCAL_HTML_PREVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/([a-f0-9]{32})(?:\/|$)/i;
const LOCAL_HTML_PREVIEW_PARTITION_PREFIX = "veloom-html-preview-";

export function extractLocalHtmlPreviewToken(rawUrl: string): string | null {
  const match = LOCAL_HTML_PREVIEW_URL_RE.exec(rawUrl.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function isLocalHtmlPreviewUrl(rawUrl: string): boolean {
  return extractLocalHtmlPreviewToken(rawUrl) !== null;
}

export function resolveBrowserWebviewPartition(rawUrl: string): string {
  const token = extractLocalHtmlPreviewToken(rawUrl);
  return token ? `${LOCAL_HTML_PREVIEW_PARTITION_PREFIX}${token}` : "persist:veloom-browser";
}

export function sanitizeSafeHttpUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed || trimmed.length > 4096 || UNSAFE_URL_CONTROL_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || !parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function shouldPersistBrowserHistoryUrl(rawUrl: string): boolean {
  const safe = sanitizeSafeHttpUrl(rawUrl);
  if (!safe || isLocalHtmlPreviewUrl(safe)) return false;
  return true;
}

export function sanitizeBrowserHistoryUrl(rawUrl: string): string | null {
  const safe = sanitizeSafeHttpUrl(rawUrl);
  if (!safe || isLocalHtmlPreviewUrl(safe)) return null;
  try {
    const parsed = new URL(safe);
    for (const [k, v] of [...parsed.searchParams.entries()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k) || SENSITIVE_VALUE_RE.test(v)) {
        parsed.searchParams.delete(k);
      }
    }
    if (parsed.hash && SENSITIVE_HASH_RE.test(parsed.hash)) {
      parsed.hash = "";
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export const QUICK_BOOKMARKS: Array<{ label: string; url: string; descKey: I18nKey }> = [
  { label: "Localhost 3000", url: "http://localhost:3000", descKey: "dr.browser.bmLocal" },
  { label: "Vite 5173", url: "http://localhost:5173", descKey: "dr.browser.bmVite" },
  { label: "GitHub", url: "https://github.com", descKey: "dr.browser.bmGithub" },
  { label: "MDN Web Docs", url: "https://developer.mozilla.org", descKey: "dr.browser.bmMdn" },
];

export function saveHistory(list: BrowserHistoryItem[]): void {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
  } catch {}
}

export function loadHistory(): BrowserHistoryItem[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as BrowserHistoryItem[]) : null;
    if (!Array.isArray(parsed)) return [];
    const cleaned: BrowserHistoryItem[] = [];
    const seen = new Set<string>();
    let dirty = false;
    for (const item of parsed) {
      const safeUrl =
        item && typeof item.url === "string" && typeof item.title === "string"
          ? sanitizeBrowserHistoryUrl(item.url)
          : null;
      if (!safeUrl || seen.has(safeUrl)) {
        dirty = true;
        continue;
      }
      if (safeUrl !== item.url) dirty = true;
      seen.add(safeUrl);
      cleaned.push({
        url: safeUrl,
        title: item.title,
        visitedAt: typeof item.visitedAt === "string" ? item.visitedAt : new Date().toISOString(),
      });
      if (cleaned.length >= MAX_HISTORY) break;
    }
    if (dirty) saveHistory(cleaned);
    return cleaned;
  } catch {
    return [];
  }
}

export function getHostLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function normalizeBrowserAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_URL_CONTROL_RE.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return sanitizeSafeHttpUrl(trimmed);
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return sanitizeSafeHttpUrl(`http://${trimmed}`);
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(trimmed)) {
    return sanitizeSafeHttpUrl(`https://${trimmed}`);
  }
  if (URI_SCHEME_PREFIX_RE.test(trimmed)) return null;
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

export function buildUntrustedWebExcerptPrompt(params: {
  mode: "selection" | "page";
  title: string;
  url: string;
  excerpt: string;
  translateFn?: typeof translate;
}): string {
  const tr = params.translateFn ?? translate;
  const safeTitle = sanitizeTrustDisplayText(params.title).text.trim().slice(0, 200) || "Untitled";
  const safeUrl = sanitizeTrustDisplayText(sanitizeBrowserHistoryUrl(params.url) ?? params.url)
    .text.trim()
    .slice(0, 2048);
  const cleanExcerpt = sanitizeTrustDisplayText(params.excerpt, { multiline: true })
    .text.trim()
    .slice(0, MAX_WEB_EXCERPT_CHARS)
    .replaceAll(UNTRUSTED_EXCERPT_START, "[UNTRUSTED_EXCERPT_START]")
    .replaceAll(UNTRUSTED_EXCERPT_END, "[UNTRUSTED_EXCERPT_END]")
    .replace(/`{3,}/g, "`` `");
  if (!cleanExcerpt) return tr("dr.browser.promptNoExcerpt", { title: safeTitle, url: safeUrl });
  const excerpt = `${UNTRUSTED_EXCERPT_START}\n${cleanExcerpt}\n${UNTRUSTED_EXCERPT_END}`;
  const label = params.mode === "selection" ? tr("dr.browser.selectionLabel") : tr("dr.browser.pageLabel");
  return tr("dr.browser.promptWithExcerpt", {
    label,
    count: cleanExcerpt.length,
    title: safeTitle,
    url: safeUrl,
    excerpt,
  });
}

export const READABILITY_EXTRACT_SCRIPT = [
  "(() => {",
  '  const isNative = (fn) => typeof fn === "function" && /\\[native code\\]/.test(Function.prototype.toString.call(fn));',
  '  if (!isNative(window.getSelection) || !isNative(document.querySelector) || !isNative(document.createTreeWalker)) return { mode: "page", text: "", tampered: true };',
  '  const s = window.getSelection(); const sel = s && typeof s.toString === "function" ? String(s.toString()).trim() : "";',
  '  if (sel.length >= 4) return { mode: "selection", text: sel.slice(0, 12000) };',
  '  const src = document.querySelector("article") || document.querySelector("main") || document.querySelector(\'[role="main"]\') || document.body;',
  '  if (!src) return { mode: "page", text: "" };',
  '  const skip = new Set(["SCRIPT","STYLE","NOSCRIPT","IFRAME","SVG","NAV","HEADER","FOOTER","ASIDE","TEMPLATE"]);',
  '  const hidden = (el) => { if (skip.has(el.tagName) || el.hidden || el.getAttribute("aria-hidden") === "true") return true; if (/(?:^|\\s)(?:ad|ads)(?:\\s|$)/i.test(String(el.className || ""))) return true; const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null; return Boolean(st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0" || st.fontSize === "0px")); };',
  "  const chunks = []; let total = 0;",
  "  const w = document.createTreeWalker(src, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.nodeType === 1 ? (hidden(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT });",
  '  for (let cur = w.nextNode(); cur && total < 12000; cur = w.nextNode()) { const v = String(cur.nodeValue || "").replace(/\\s+/g, " ").trim(); if (v) { chunks.push(v); total += v.length + 1; } }',
  '  return { mode: "page", text: chunks.join("\\n").slice(0, 12000) };',
  "})()",
].join("\n");
