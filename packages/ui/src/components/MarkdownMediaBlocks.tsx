import { EVERCALC_COMPAT_FENCE_LANG, VELOOM_CHART_FENCE_LANG } from "@veloom/shared/ChartEngine.js";
import { Check, Copy, Eye, Play, Square } from "lucide-react";
import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  getRemoteImageDisplayHost,
  isRelativeDocumentImage,
  isRemoteDocumentImage,
  isSafeDocumentImage,
  isSafeRemoteHttpsImage,
  parseDocumentImageSize,
  resolveDocumentImagePreviewUrl,
} from "./markdown/RichFormattingPure.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";

const LazySandboxHtmlFrame = lazy(() =>
  import("./SandboxHtmlFrame.js").then((m) => ({ default: m.SandboxHtmlFrame }))
);
const LazyMarkdownChartFence = lazy(() =>
  import("./charts/MarkdownChartFence.js").then((m) => ({ default: m.MarkdownChartFence }))
);

export const MarkdownNetworkPolicyContext = createContext<{ noNetwork?: boolean }>({});

export function MarkdownCodeBlock({
  code,
  lang,
  isStreaming = false,
  onPreviewArtifact,
}: {
  code: string;
  lang?: string;
  isStreaming?: boolean;
  onPreviewArtifact?: PreviewArtifact;
}) {
  const { t: tr } = useT();
  const [copied, setCopied] = useState(false);
  const [inlinePreviewOpen, setInlinePreviewOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);
  const lowerLang = (lang || "").trim().toLowerCase();
  const isChartFence = lowerLang === VELOOM_CHART_FENCE_LANG || lowerLang === EVERCALC_COMPAT_FENCE_LANG;

  if (isChartFence) {
    return (
      <Suspense fallback={<div className="dp-placeholder">{tr("cc.lazyDoc.loadingView")}</div>}>
        <LazyMarkdownChartFence code={code} isStreaming={isStreaming} onPreviewArtifact={onPreviewArtifact} />
      </Suspense>
    );
  }

  const artifactLang: "html" | "svg" | null =
    lowerLang === "html" || lowerLang === "htm" ? "html" : lowerLang === "svg" ? "svg" : null;

  function handleCopy() {
    void navigator.clipboard?.writeText(code).then(() => {
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1400);
    });
  }

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span>{lang || "text"}</span>
        <div className="md-code-head-actions">
          {artifactLang === "html" && !isStreaming && (
            <button
              type="button"
              className="md-code-copy"
              aria-pressed={inlinePreviewOpen}
              onClick={() => setInlinePreviewOpen((v) => !v)}
            >
              {inlinePreviewOpen ? <Square size={11} /> : <Play size={11} />}
              <span>{tr(inlinePreviewOpen ? "ms.app.hideInline" : "ms.app.runInline")}</span>
            </button>
          )}
          {artifactLang && onPreviewArtifact && (
            <button
              type="button"
              className="md-code-copy"
              title={tr("cm.md.previewRightTitle")}
              onClick={() => onPreviewArtifact(artifactLang, code)}
            >
              <Eye size={12} />
              <span>{tr("cm.md.previewRight")}</span>
            </button>
          )}
          <button type="button" className="md-code-copy" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? tr("cm.common.copied") : tr("cm.common.copy")}</span>
          </button>
        </div>
      </div>
      {inlinePreviewOpen && artifactLang === "html" && (
        <div className="md-code-inline-preview">
          <Suspense fallback={<div className="md-code-inline-frame" aria-busy="true" />}>
            <LazySandboxHtmlFrame
              className="md-code-inline-frame"
              title={tr("ms.app.htmlDocumentTitle")}
              html={code}
              mode="raw"
            />
          </Suspense>
        </div>
      )}
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function MarkdownDocumentImage({
  url,
  alt,
  title,
  documentFilePath,
  projectRoot,
  disableRemoteImages = false,
  isStreaming = false,
}: {
  url: string;
  alt: string;
  title?: string | null;
  documentFilePath?: string;
  projectRoot?: string;
  disableRemoteImages?: boolean;
  isStreaming?: boolean;
}) {
  const { t: tr } = useT();
  const networkPolicy = useContext(MarkdownNetworkPolicyContext);
  const noNetwork = Boolean(disableRemoteImages || networkPolicy.noNetwork);
  const direct = isSafeDocumentImage(url);
  const remoteUrl = direct ? null : isRemoteDocumentImage(url);
  const safeHttpsRemoteUrl = remoteUrl ? isSafeRemoteHttpsImage(remoteUrl) : null;
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(direct);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [remoteLoadFailed, setRemoteLoadFailed] = useState(false);

  useEffect(() => {
    setLoadingRemote(false);
    setRemoteLoadFailed(false);
    if (direct) {
      setResolvedSrc(direct);
      return;
    }
    if (!isRelativeDocumentImage(url) || !documentFilePath || !projectRoot) {
      setResolvedSrc(null);
      return;
    }
    let alive = true;
    void resolveDocumentImagePreviewUrl(url, documentFilePath, projectRoot).then((res) => {
      if (alive) setResolvedSrc(res);
    });
    return () => {
      alive = false;
    };
  }, [url, direct, documentFilePath, projectRoot]);

  async function handleExplicitLoadRemote() {
    if (!safeHttpsRemoteUrl || noNetwork || loadingRemote) return;
    const fetchFn = tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl;
    if (typeof fetchFn !== "function") return;
    setLoadingRemote(true);
    setRemoteLoadFailed(false);
    try {
      const res = await fetchFn(safeHttpsRemoteUrl);
      const safeDataUrl = res?.dataUrl ? isSafeDocumentImage(res.dataUrl) : null;
      if (safeDataUrl) {
        setResolvedSrc(safeDataUrl);
      } else {
        setRemoteLoadFailed(true);
      }
    } catch {
      setRemoteLoadFailed(true);
    } finally {
      setLoadingRemote(false);
    }
  }

  if (!resolvedSrc) {
    if (remoteUrl) {
      const host = getRemoteImageDisplayHost(remoteUrl);
      const canExplicitLoad =
        Boolean(safeHttpsRemoteUrl) &&
        !noNetwork &&
        !isStreaming &&
        typeof tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl === "function";
      const blockedText = !safeHttpsRemoteUrl
        ? tr("chat.remoteImage.blockedPlaintext", { host })
        : noNetwork
          ? tr("chat.remoteImage.blockedOffline", { host })
          : tr("chat.remoteImage.blockedTitle", { host });
      return (
        <span
          className="md-inline-code"
          data-remote-image-blocked="true"
          data-remote-image-host={host}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--vl-space-2)",
            flexWrap: "wrap",
          }}
        >
          <span>{alt ? `${blockedText} (${alt})` : blockedText}</span>
          {canExplicitLoad && (
            <button
              type="button"
              className="md-code-copy"
              disabled={loadingRemote}
              onClick={() => void handleExplicitLoadRemote()}
            >
              {loadingRemote ? tr("chat.remoteImage.loading") : tr("chat.remoteImage.loadOnce")}
            </button>
          )}
          {remoteLoadFailed && <span>{tr("chat.remoteImage.loadFailed")}</span>}
        </span>
      );
    }
    return <span className="md-inline-code">{tr("cm.md.imageFallback", { label: alt || url })}</span>;
  }
  const sized = parseDocumentImageSize(title);
  return (
    <img
      className="md-inline-image"
      src={resolvedSrc}
      alt={alt}
      title={sized ? sized.title || undefined : title || undefined}
      width={sized?.width}
      height={sized?.height}
      loading="lazy"
    />
  );
}
