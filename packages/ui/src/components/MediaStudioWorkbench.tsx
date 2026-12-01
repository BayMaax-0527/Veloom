import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  ExternalLink,
  FolderOpen,
  Loader2,
  Maximize2,
  RotateCw,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  buildLocalMediaUrl,
  findMediaPortalById,
  isImageMediaExt,
  isVideoMediaExt,
  MEDIA_PORTAL_PARTITION,
  type MediaDownloadNotice,
  type MediaPortalProvider,
} from "../../../shared/src/media-portals.js";
import type { FileEntry, ProjectRecord } from "../../../shared/src/types.js";
import type { ElectronWebviewElement } from "../global.d.js";

export interface MediaStudioWorkbenchHandle {
  reload: (portalId: string) => void;
  stop: (portalId: string) => void;
  navigate: (portalId: string, url: string) => void;
  getCurrentUrl: (portalId: string) => string | null;
}

interface MediaStudioWorkbenchProps {
  visible: boolean;
  activePortalId: string;
  mountedPortalIds: string[];
  portalUrls: Record<string, string>;
  project: ProjectRecord | null;
  previewAsset: FileEntry | null;
  recentDownload: MediaDownloadNotice | null;
  onClosePreviewAsset: () => void;
  onDismissDownload: () => void;
  onPreviewDownloadedFile: (notice: MediaDownloadNotice) => void;
  onAttachAssetToChat: (entry: FileEntry) => void;
  onOpenAssetInSpace: (filePath: string) => void;
  onWakePortal: (portalId: string) => void;
  onLoadingPortalIdsChange: (ids: string[]) => void;
}

interface PortalFrameProps {
  provider: MediaPortalProvider;
  initialUrl: string;
  active: boolean;
  registerWebview: (portalId: string, el: ElectronWebviewElement | null) => void;
  onLoadingChange: (portalId: string, loading: boolean) => void;
}

function getHostnameLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function MediaPortalFrame({
  provider,
  initialUrl,
  active,
  registerWebview,
  onLoadingChange,
}: PortalFrameProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const committedInitialUrlRef = useRef<string>(initialUrl);
  const [loading, setLoading] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string>(initialUrl);

  const attachRef = useCallback(
    (el: HTMLElement | null) => {
      const typed = el as unknown as ElectronWebviewElement | null;
      webviewRef.current = typed;
      registerWebview(provider.id, typed);
    },
    [provider.id, registerWebview]
  );

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    const handleStartLoading = () => {
      setLoading(true);
      setErrorMsg(null);
      onLoadingChange(provider.id, true);
    };
    const handleStopLoading = () => {
      setLoading(false);
      setHasLoadedOnce(true);
      onLoadingChange(provider.id, false);
      try {
        const nextUrl = wv.getURL();
        if (nextUrl && nextUrl !== "about:blank") {
          setCurrentUrl(nextUrl);
        }
      } catch {
        // ignore webview readiness errors
      }
    };
    const handleDomReady = () => {
      setHasLoadedOnce(true);
    };
    const handleNavigate = (ev: Event) => {
      const nextUrl = (ev as unknown as { url?: string }).url;
      if (nextUrl && nextUrl !== "about:blank") {
        setCurrentUrl(nextUrl);
      }
    };
    const handleFailLoad = (ev: Event) => {
      const detail = ev as unknown as {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
      };
      if (detail.isMainFrame === false || detail.errorCode === -3) return;
      setLoading(false);
      setHasLoadedOnce(true);
      onLoadingChange(provider.id, false);
      setErrorMsg(
        detail.errorDescription
          ? `连接失败（${detail.errorDescription}）`
          : "无法加载官方入口页面，请检查本机网络或代理设置。"
      );
    };

    wv.addEventListener("did-start-loading", handleStartLoading);
    wv.addEventListener("did-stop-loading", handleStopLoading);
    wv.addEventListener("dom-ready", handleDomReady);
    wv.addEventListener("did-navigate", handleNavigate);
    wv.addEventListener("did-navigate-in-page", handleNavigate);
    wv.addEventListener("did-fail-load", handleFailLoad);

    return () => {
      onLoadingChange(provider.id, false);
      wv.removeEventListener("did-start-loading", handleStartLoading);
      wv.removeEventListener("did-stop-loading", handleStopLoading);
      wv.removeEventListener("dom-ready", handleDomReady);
      wv.removeEventListener("did-navigate", handleNavigate);
      wv.removeEventListener("did-navigate-in-page", handleNavigate);
      wv.removeEventListener("did-fail-load", handleFailLoad);
    };
  }, [provider.id, onLoadingChange]);

  return (
    <div
      className="ms-portal-frame"
      data-portal-id={provider.id}
      style={{ display: active ? "flex" : "none" }}
    >
      <webview
        ref={attachRef}
        className="ms-portal-webview"
        src={committedInitialUrlRef.current}
        partition={MEDIA_PORTAL_PARTITION}
        allowpopups
      />

      {!hasLoadedOnce && !errorMsg && (
        <div className="ms-portal-loading" role="status" aria-live="polite">
          <div className="ms-portal-loading-card">
            <span className="ms-portal-loading-badge">{provider.monogram}</span>
            <div className="ms-portal-loading-title">
              <Loader2 size={14} className="spin" />
              <span>正在连接 {provider.name} 官方工作台…</span>
            </div>
            <div className="ms-portal-loading-host">{getHostnameLabel(currentUrl)}</div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="ms-portal-error" role="alert">
          <div className="ms-portal-error-card">
            <span className="ms-portal-loading-badge">{provider.monogram}</span>
            <h3>无法连接 {provider.name} 官方入口</h3>
            <p>{errorMsg}</p>
            <div className="ms-portal-error-host">{currentUrl}</div>
            <div className="ms-portal-error-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setErrorMsg(null);
                  setLoading(true);
                  const wv = webviewRef.current;
                  if (wv) {
                    void wv.loadURL(currentUrl).catch(() => wv.reload());
                  }
                }}
              >
                <RotateCw size={13} />
                <span>重试连接</span>
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => void window.veloom.files.openExternalUrl(currentUrl)}
              >
                <ExternalLink size={13} />
                <span>系统浏览器打开</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {loading && hasLoadedOnce && !errorMsg && <div className="ms-portal-progress" />}
    </div>
  );
}

export const MediaStudioWorkbench = forwardRef<MediaStudioWorkbenchHandle, MediaStudioWorkbenchProps>(
  function MediaStudioWorkbench(
    {
      visible,
      activePortalId,
      mountedPortalIds,
      portalUrls,
      project,
      previewAsset,
      recentDownload,
      onClosePreviewAsset,
      onDismissDownload,
      onPreviewDownloadedFile,
      onAttachAssetToChat,
      onOpenAssetInSpace,
      onWakePortal,
      onLoadingPortalIdsChange,
    },
    ref
  ) {
    const webviewMapRef = useRef<Map<string, ElectronWebviewElement>>(new Map());
    const loadingSetRef = useRef<Set<string>>(new Set());
    const [imageZoom, setImageZoom] = useState(1);

    useEffect(() => {
      setImageZoom(1);
    }, [previewAsset?.path]);

    const registerWebview = useCallback((portalId: string, el: ElectronWebviewElement | null) => {
      if (el) {
        webviewMapRef.current.set(portalId, el);
      } else {
        webviewMapRef.current.delete(portalId);
      }
    }, []);

    const handlePortalLoadingChange = useCallback(
      (portalId: string, isLoading: boolean) => {
        const next = loadingSetRef.current;
        const had = next.has(portalId);
        if (isLoading && !had) {
          next.add(portalId);
          onLoadingPortalIdsChange(Array.from(next));
        } else if (!isLoading && had) {
          next.delete(portalId);
          onLoadingPortalIdsChange(Array.from(next));
        }
      },
      [onLoadingPortalIdsChange]
    );

    useImperativeHandle(
      ref,
      () => ({
        reload(portalId: string) {
          const wv = webviewMapRef.current.get(portalId);
          if (wv) wv.reload();
        },
        stop(portalId: string) {
          const wv = webviewMapRef.current.get(portalId);
          if (wv) wv.stop();
        },
        navigate(portalId: string, url: string) {
          const wv = webviewMapRef.current.get(portalId);
          if (wv) {
            void wv.loadURL(url).catch(() => {});
          }
        },
        getCurrentUrl(portalId: string) {
          const wv = webviewMapRef.current.get(portalId);
          if (!wv) return null;
          try {
            const url = wv.getURL();
            return url && url !== "about:blank" ? url : null;
          } catch {
            return null;
          }
        },
      }),
      []
    );

    const activeProvider = findMediaPortalById(activePortalId);
    const activePortalMounted = mountedPortalIds.includes(activePortalId);

    return (
      <div
        className="ms-workbench-host"
        style={{ display: visible ? "flex" : "none" }}
        aria-hidden={!visible}
      >
        {/* Mounted official portals stay alive in the background across tabs & provider switches */}
        {mountedPortalIds.map((portalId) => {
          const provider = findMediaPortalById(portalId);
          if (!provider) return null;
          const initialUrl = portalUrls[portalId] ?? provider.defaultUrl;
          const isActivePortal = visible && !previewAsset && activePortalId === portalId;
          return (
            <MediaPortalFrame
              key={portalId}
              provider={provider}
              initialUrl={initialUrl}
              active={isActivePortal}
              registerWebview={registerWebview}
              onLoadingChange={handlePortalLoadingChange}
            />
          );
        })}

        {/* Hibernated state when the active provider has been manually put to sleep */}
        {visible && !previewAsset && !activePortalMounted && activeProvider && (
          <div className="ms-portal-error">
            <div className="ms-portal-error-card">
              <span className="ms-portal-loading-badge">{activeProvider.monogram}</span>
              <h3>{activeProvider.name} 已休眠</h3>
              <p>已释放该官方入口的页面进程与内存，登录态仍安全保存在本地持久会话中。</p>
              <div className="ms-portal-error-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onWakePortal(activeProvider.id)}
                >
                  <RotateCw size={13} />
                  <span>重新唤醒 {activeProvider.name}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Native preview overlay when inspecting a local project image/video */}
        {visible && previewAsset && project && (
          <div className="ms-asset-preview">
            <div className="ms-asset-preview-bar">
              <div className="ms-asset-preview-left">
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={onClosePreviewAsset}
                >
                  <ArrowLeft size={13} />
                  <span>返回 {activeProvider?.name ?? "创作台"}</span>
                </button>
                <span className="ms-asset-preview-name">{previewAsset.name}</span>
                <span className="pill-tag" style={{ fontFamily: "var(--mono)" }}>
                  {previewAsset.relativePath}
                </span>
                {previewAsset.size > 0 && (
                  <span className="pill-tag">{formatBytes(previewAsset.size)}</span>
                )}
              </div>

              <div className="ms-asset-preview-actions">
                {isImageMediaExt(previewAsset.ext) && (
                  <>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="缩小"
                      onClick={() => setImageZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                    >
                      <ZoomOut size={13} />
                    </button>
                    <span className="dp-zoom-label">{Math.round(imageZoom * 100)}%</span>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="放大"
                      onClick={() => setImageZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                    >
                      <ZoomIn size={13} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => void window.veloom.files.revealInFinder(previewAsset.path, project.path)}
                >
                  <FolderOpen size={12} />
                  <span>访达</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost mm-tool-btn"
                  onClick={() => onOpenAssetInSpace(previewAsset.path)}
                >
                  <Maximize2 size={12} />
                  <span>空间</span>
                </button>
                <button
                  type="button"
                  className="btn-primary mm-tool-btn"
                  onClick={() => onAttachAssetToChat(previewAsset)}
                >
                  <Sparkles size={12} />
                  <span>带入对话</span>
                </button>
              </div>
            </div>

            <div className="ms-asset-preview-stage">
              {isVideoMediaExt(previewAsset.ext) ? (
                <video
                  key={previewAsset.path}
                  className="ms-video-player"
                  src={buildLocalMediaUrl(project.path, previewAsset.path)}
                  controls
                  playsInline
                  preload="metadata"
                />
              ) : (
                <img
                  className="ms-image-preview"
                  src={buildLocalMediaUrl(project.path, previewAsset.path)}
                  alt={previewAsset.name}
                  style={{ transform: `scale(${imageZoom})`, transformOrigin: "center top" }}
                />
              )}
            </div>
          </div>
        )}

        {/* Auto-archive download toast */}
        {visible && recentDownload && (
          <div className="ms-download-toast" role="status">
            <span className="ms-download-toast-text">
              {recentDownload.archivedToProject && recentDownload.relativePath
                ? `已自动归档至 ${recentDownload.relativePath}`
                : `已下载 ${recentDownload.fileName}`}
            </span>
            <div className="ms-download-toast-actions">
              {recentDownload.archivedToProject && project && (
                <>
                  <button
                    type="button"
                    className="ms-toast-link"
                    onClick={() => onPreviewDownloadedFile(recentDownload)}
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    className="ms-toast-link"
                    onClick={() => {
                      const dotIdx = recentDownload.fileName.lastIndexOf(".");
                      onAttachAssetToChat({
                        name: recentDownload.fileName,
                        path: recentDownload.filePath,
                        relativePath: recentDownload.relativePath ?? recentDownload.fileName,
                        isDirectory: false,
                        size: recentDownload.size,
                        ext: dotIdx >= 0 ? recentDownload.fileName.slice(dotIdx).toLowerCase() : "",
                      });
                    }}
                  >
                    带入对话
                  </button>
                  <button
                    type="button"
                    className="ms-toast-link"
                    onClick={() =>
                      void window.veloom.files.revealInFinder(recentDownload.filePath, project.path)
                    }
                  >
                    访达
                  </button>
                </>
              )}
              <button
                type="button"
                className="icon-btn-sm"
                title="关闭提示"
                onClick={onDismissDownload}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }
);
