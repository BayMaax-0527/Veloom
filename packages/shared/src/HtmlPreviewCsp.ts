/**
 * Strict offline Content-Security-Policy for sandboxed HTML artifact/editor
 * srcDoc previews: permits self-contained inline scripts/styles and data/blob
 * media, while blocking all external network exfiltration, framing, and plugins.
 */
export const SRC_DOC_PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none';";

const EXISTING_CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi;
const HEAD_OPEN_RE = /<head\b[^>]*>/i;
const DOCTYPE_RE = /^\s*<!doctype\b[^>]*>/i;

/**
 * Injects an offline CSP <meta> tag into raw HTML before passing it to a
 * sandboxed <iframe srcDoc>, stripping any author-supplied CSP meta tags first.
 */
export function injectSrcDocCsp(rawHtml: string): string {
  const cleaned = (rawHtml ?? "").replace(EXISTING_CSP_META_RE, "");
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${SRC_DOC_PREVIEW_CSP}">`;
  if (HEAD_OPEN_RE.test(cleaned)) {
    return cleaned.replace(HEAD_OPEN_RE, (match) => `${match}${metaTag}`);
  }
  const doctypeMatch = DOCTYPE_RE.exec(cleaned);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${cleaned.slice(0, idx)}<head>${metaTag}</head>${cleaned.slice(idx)}`;
  }
  return `<head>${metaTag}</head>${cleaned}`;
}

/**
 * Builds the Content-Security-Policy header applied to Veloom's trusted host
 * renderer windows (MainWindow and QuickCaptureWindow).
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
    "img-src 'self' data: blob: veloom-media: https:",
    "media-src 'self' data: blob: veloom-media:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob: data:",
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}
