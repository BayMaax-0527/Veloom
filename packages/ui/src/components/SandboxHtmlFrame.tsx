import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { injectSrcDocCsp, type SurfaceAppOptions } from "@veloom/shared/HtmlPreviewCsp.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./SandboxHtmlFrame.module.css";

const APP_MAX_BYTES = 256 * 1024;
const RAW_MAX_BYTES = 4 * 1024 * 1024;

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(value).length;
  return value.length;
}

export interface SandboxHtmlFrameProps {
  html: string;
  title: string;
  className?: string;
  mode?: SurfaceAppOptions["mode"] | "email";
  disableScripts?: boolean;
  inlineStage?: boolean;
  scale?: number;
  hidden?: boolean;
  onMeasure?: (dims: { width: number; height: number }) => void;
  onLoad?: () => void;
  iframeRef?: React.RefObject<HTMLIFrameElement | null>;
}

/**
 * Renders untrusted/authored HTML inside Veloom's offline `veloom-app://sandbox/` protocol
 * so inline <script> and form interactions work under Electron's strict production host CSP
 * (which forbids 'unsafe-inline' on parent windows and therefore breaks <iframe srcDoc>).
 * For `mode="email"` or `disableScripts`, scripts are disabled at both iframe (`sandbox=""`)
 * and CSP (`?noscript=1` -> `script-src 'none'`) layers.
 * Falls back to `srcDoc={injectSrcDocCsp(html)}` ONLY when desktop `surface.app` is absent
 * (e.g. non-Electron test harnesses); when `surface.app` exists and rejects or exceeds size limits,
 * renders a clean error/size-limit fallback notice instead of bypassing the sandbox protocol.
 */
export function SandboxHtmlFrame({
  html,
  title,
  className,
  mode = "raw",
  disableScripts = false,
  inlineStage = false,
  scale = 1,
  hidden,
  onMeasure,
  onLoad,
  iframeRef,
}: SandboxHtmlFrameProps) {
  const { t } = useT();
  const scriptsDisabled = Boolean(disableScripts || mode === "email");
  const surfaceMode: SurfaceAppOptions["mode"] = mode === "email" ? "raw" : mode;
  const effectiveInlineStage = scriptsDisabled ? false : inlineStage;
  const sandboxAttr = scriptsDisabled ? "" : "allow-scripts allow-forms";
  const internalRef = useRef<HTMLIFrameElement | null>(null);
  const frameRef = iframeRef ?? internalRef;
  const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
  const [sandboxError, setSandboxError] = useState<"oversized" | "failed" | null>(null);
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState(false);
  const onMeasureRef = useRef(onMeasure);
  onMeasureRef.current = onMeasure;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  useEffect(() => {
    let cancelled = false;
    const surface = tryGetVeloomClient()?.surface;
    const surfaceApp =
      surface && typeof surface === "object" && "app" in surface && typeof surface.app === "function"
        ? surface.app
        : undefined;
    if (!surfaceApp) {
      setSandboxUrl(null);
      setSandboxError(null);
      setFallbackSrcDoc(true);
      return;
    }
    setFallbackSrcDoc(false);
    if (!html) {
      setSandboxUrl(null);
      setSandboxError(null);
      return;
    }
    const maxBytes = surfaceMode === "raw" ? RAW_MAX_BYTES : APP_MAX_BYTES;
    const isOversized = utf8ByteLength(html) > maxBytes;
    if (isOversized) {
      setSandboxUrl(null);
      setSandboxError("oversized");
      return;
    }
    setSandboxError(null);
    void surfaceApp(html, { mode: surfaceMode, inlineStage: effectiveInlineStage })
      .then((prepared) => {
        if (cancelled) return;
        if (typeof prepared === "string" && /^veloom-app:\/\/sandbox\/[a-f0-9-]{36}$/.test(prepared)) {
          setSandboxUrl(scriptsDisabled ? `${prepared}?noscript=1` : prepared);
          setSandboxError(null);
        } else {
          setSandboxUrl(null);
          setSandboxError("failed");
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setSandboxUrl(null);
        const msg = err instanceof Error ? err.message : String(err ?? "");
        const sizeLimitHit = isOversized || /(?:size|limit|oversiz|too large|exceeds)/i.test(msg);
        setSandboxError(sizeLimitHit ? "oversized" : "failed");
      });
    return () => {
      cancelled = true;
    };
  }, [html, surfaceMode, effectiveInlineStage, scriptsDisabled]);

  useLayoutEffect(() => {
    if (!effectiveInlineStage) return;
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current?.contentWindow || event.source !== frameRef.current.contentWindow) return;
      if (event.origin !== "null") return;
      const data = event.data as { type?: unknown; width?: unknown; height?: unknown } | null;
      if (
        data?.type === "measure" &&
        typeof data.width === "number" &&
        Number.isFinite(data.width) &&
        typeof data.height === "number" &&
        Number.isFinite(data.height)
      ) {
        onMeasureRef.current?.({ width: data.width, height: data.height });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [effectiveInlineStage, frameRef]);

  useEffect(() => {
    if (!effectiveInlineStage) return;
    frameRef.current?.contentWindow?.postMessage({ type: "scale", scale }, "*");
  }, [effectiveInlineStage, scale, sandboxUrl, frameRef]);

  const handleLoad = () => {
    if (effectiveInlineStage) {
      frameRef.current?.contentWindow?.postMessage({ type: "scale", scale: scaleRef.current }, "*");
    }
    onLoad?.();
  };

  if (sandboxUrl) {
    return (
      <iframe
        key={sandboxUrl}
        ref={frameRef}
        className={className}
        title={title}
        src={sandboxUrl}
        sandbox={sandboxAttr}
        referrerPolicy="no-referrer"
        hidden={hidden}
        onLoad={handleLoad}
      />
    );
  }

  if (sandboxError) {
    return (
      <div
        className={className ? `${className} ${styles.fallbackWrap}` : styles.fallbackWrap}
        role="alert"
        hidden={hidden}
      >
        <div className={styles.fallbackCard}>
          <div className={styles.fallbackChrome}>
            <span className={styles.fallbackTitle}>{title}</span>
            <span>{t("ms.app.secureSandbox")}</span>
          </div>
          <div className={styles.fallbackNotice}>
            {sandboxError === "oversized" ? t("ms.app.oversizedNotice") : t("ms.app.loadFailed")}
          </div>
        </div>
      </div>
    );
  }

  if (fallbackSrcDoc) {
    const safeSrcDoc = scriptsDisabled
      ? injectSrcDocCsp(html).replace("script-src 'unsafe-inline'", "script-src 'none'")
      : injectSrcDocCsp(html);
    return (
      <iframe
        ref={frameRef}
        className={className}
        title={title}
        srcDoc={safeSrcDoc}
        sandbox={sandboxAttr}
        referrerPolicy="no-referrer"
        hidden={hidden}
        onLoad={handleLoad}
      />
    );
  }

  return <div className={className} aria-busy="true" />;
}
