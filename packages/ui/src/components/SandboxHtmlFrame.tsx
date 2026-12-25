import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { injectSrcDocCsp, type SurfaceAppOptions } from "../../../shared/src/HtmlPreviewCsp.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

export interface SandboxHtmlFrameProps {
  html: string;
  title: string;
  className?: string;
  mode?: SurfaceAppOptions["mode"];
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
 * Gracefully falls back to `srcDoc={injectSrcDocCsp(html)}` in non-Electron test harnesses.
 */
export function SandboxHtmlFrame({
  html,
  title,
  className,
  mode = "raw",
  inlineStage = false,
  scale = 1,
  hidden,
  onMeasure,
  onLoad,
  iframeRef,
}: SandboxHtmlFrameProps) {
  const internalRef = useRef<HTMLIFrameElement | null>(null);
  const frameRef = iframeRef ?? internalRef;
  const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState(false);
  const onMeasureRef = useRef(onMeasure);
  onMeasureRef.current = onMeasure;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  useEffect(() => {
    let cancelled = false;
    const surfaceApp = tryGetVeloomClient()?.surface?.app;
    if (!surfaceApp || !html) {
      setSandboxUrl(null);
      setFallbackSrcDoc(true);
      return;
    }
    setFallbackSrcDoc(false);
    void surfaceApp(html, { mode, inlineStage })
      .then((prepared) => {
        if (cancelled) return;
        if (typeof prepared === "string" && /^veloom-app:\/\/sandbox\/[a-f0-9-]{36}$/.test(prepared)) {
          setSandboxUrl(prepared);
        } else {
          setSandboxUrl(null);
          setFallbackSrcDoc(true);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSandboxUrl(null);
        setFallbackSrcDoc(true);
      });
    return () => {
      cancelled = true;
    };
  }, [html, mode, inlineStage]);

  useLayoutEffect(() => {
    if (!inlineStage) return;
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
  }, [inlineStage, frameRef]);

  useEffect(() => {
    if (!inlineStage) return;
    frameRef.current?.contentWindow?.postMessage({ type: "scale", scale }, "*");
  }, [inlineStage, scale, sandboxUrl, frameRef]);

  const handleLoad = () => {
    if (inlineStage) {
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
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        hidden={hidden}
        onLoad={handleLoad}
      />
    );
  }

  if (fallbackSrcDoc) {
    return (
      <iframe
        ref={frameRef}
        className={className}
        title={title}
        srcDoc={injectSrcDocCsp(html)}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        hidden={hidden}
        onLoad={handleLoad}
      />
    );
  }

  return <div className={className} aria-busy="true" />;
}
