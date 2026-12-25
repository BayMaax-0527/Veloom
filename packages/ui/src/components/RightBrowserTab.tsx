import { type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ExternalLink,
  Globe,
  Hand,
  History,
  Loader2,
  Play,
  RotateCw,
  X,
} from "lucide-react";
import type { BrowserBridgeControlState, PromptAttachment } from "../../../shared/src/Types.js";
import type { ElectronWebviewElement } from "../Global.d.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";

interface RightBrowserTabProps {
  initialUrl?: string;
  active: boolean;
  onTitleChange?: (title: string) => void;
  onUrlChange?: (url: string) => void;
  onSendPageToChat?: (promptText: string) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
}

interface BrowserHistoryItem {
  url: string;
  title: string;
  visitedAt: string;
}

const HISTORY_KEY = "veloom:browser-history";
const MAX_HISTORY = 50;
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

export function shouldPersistBrowserHistoryUrl(rawUrl: string): boolean {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
  if (isLocalHtmlPreviewUrl(rawUrl)) return false;
  return true;
}

const QUICK_BOOKMARKS: Array<{ label: string; url: string; descKey: I18nKey }> = [
  { label: "Localhost 3000", url: "http://localhost:3000", descKey: "dr.browser.bmLocal" },
  { label: "Vite 5173", url: "http://localhost:5173", descKey: "dr.browser.bmVite" },
  { label: "GitHub", url: "https://github.com", descKey: "dr.browser.bmGithub" },
  { label: "MDN Web Docs", url: "https://developer.mozilla.org", descKey: "dr.browser.bmMdn" },
];

function loadHistory(): BrowserHistoryItem[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BrowserHistoryItem[];
    return Array.isArray(parsed)
      ? parsed.filter(
          (h) =>
            h &&
            typeof h.url === "string" &&
            typeof h.title === "string" &&
            shouldPersistBrowserHistoryUrl(h.url)
        )
      : [];
  } catch {
    return [];
  }
}

function saveHistory(list: BrowserHistoryItem[]): void {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
  } catch {
    // ignore quota error
  }
}

function getHostLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function normalizeBrowserAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).href;
    } catch {
      return null;
    }
  }
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(trimmed)) {
    try {
      return new URL(`http://${trimmed}`).href;
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(trimmed)) {
    try {
      return new URL(`https://${trimmed}`).href;
    } catch {
      return null;
    }
  }
  // Treat plain text as a web search query
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

const READABILITY_EXTRACT_SCRIPT = `(() => {
  const sel = window.getSelection()?.toString()?.trim();
  if (sel && sel.length >= 4) {
    return { mode: "selection", text: sel.slice(0, 12000) };
  }
  const source =
    document.querySelector("article") ||
    document.querySelector("main") ||
    document.querySelector('[role="main"]') ||
    document.body;
  if (!source) return { mode: "page", text: "" };
  const clone = source.cloneNode(true);
  clone
    .querySelectorAll("script, style, noscript, iframe, svg, nav, header, footer, aside, [aria-hidden='true'], .ad, .ads")
    .forEach((el) => el.remove());
  const raw = (clone.innerText || clone.textContent || "")
    .replace(/\\r/g, "")
    .replace(/[ \\t]+/g, " ")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  return { mode: "page", text: raw.slice(0, 12000) };
})()`;

interface BrowserDownloadState {
  id: string;
  fileName: string;
  savePath?: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
}

export function RightBrowserTab({
  initialUrl = "",
  active,
  onTitleChange,
  onUrlChange,
  onSendPageToChat,
  onAttachImageToChat,
  onRegisterSendAction,
}: RightBrowserTabProps) {
  const { t } = useT();
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const [committedUrl, setCommittedUrl] = useState<string>(() =>
    initialUrl ? (normalizeBrowserAddress(initialUrl) ?? "") : ""
  );
  const [addressInput, setAddressInput] = useState<string>(committedUrl);
  const [webContentsId, setWebContentsId] = useState<number | null>(null);
  const [latestDownload, setLatestDownload] = useState<BrowserDownloadState | null>(null);
  const [bridgeState, setBridgeState] = useState<BrowserBridgeControlState | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onDl = (ev: Event) => {
      const detail = (ev as CustomEvent<BrowserDownloadState>).detail;
      if (!detail) return;
      setLatestDownload((prev) => {
        if (activeRef.current || prev?.id === detail.id) return detail;
        return prev;
      });
    };
    window.addEventListener("veloom:browser-download", onDl);
    return () => window.removeEventListener("veloom:browser-download", onDl);
  }, []);
  useEffect(() => {
    if (typeof window.veloom?.browserBridge?.getState !== "function") return;
    void window.veloom.browserBridge
      .getState()
      .then((next) => setBridgeState(next))
      .catch(() => {});
    if (typeof window.veloom?.browserBridge?.onStateChange !== "function") return;
    return window.veloom.browserBridge.onStateChange((next) => setBridgeState(next));
  }, []);
  const [pageTitle, setPageTitle] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const toast = useFloatingToast();

  // Persistent history synced across concurrent browser tabs
  const [history, setHistory] = useState<BrowserHistoryItem[]>(() => loadHistory());
  const [openPopover, setOpenPopover] = useState<"history" | null>(null);
  const [historyFilter, setHistoryFilter] = useState("");

  useEffect(() => {
    const syncFromStorage = () => setHistory(loadHistory());
    const onStorage = (e: StorageEvent) => {
      if (e.key === HISTORY_KEY) syncFromStorage();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("veloom:browser-history-updated", syncFromStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("veloom:browser-history-updated", syncFromStorage);
    };
  }, []);

  function flashToast(msg: string) {
    toast.show(msg);
  }

  function recordHistoryVisit(url: string, title?: string) {
    if (!shouldPersistBrowserHistoryUrl(url)) return;
    const latest = loadHistory();
    const nextItem: BrowserHistoryItem = {
      url,
      title: title?.trim() || getHostLabel(url),
      visitedAt: new Date().toISOString(),
    };
    const filtered = latest.filter((item) => item.url !== url);
    const next = [nextItem, ...filtered].slice(0, MAX_HISTORY);
    saveHistory(next);
    setHistory(next);
    window.dispatchEvent(new Event("veloom:browser-history-updated"));
  }

  // Close history popover on outside click, Escape, or focus moving into webview / outside window
  useEffect(() => {
    if (!openPopover) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".rb-popover-host")) return;
      setOpenPopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") setOpenPopover(null);
    };
    const onBlur = () => setOpenPopover(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [openPopover]);

  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const onUrlChangeRef = useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;
  const pageTitleRef = useRef(pageTitle);
  pageTitleRef.current = pageTitle;

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv || !committedUrl) {
      setWebContentsId(null);
      return;
    }

    const syncWebContentsId = () => {
      try {
        const id = wv.getWebContentsId();
        if (typeof id === "number" && id > 0) setWebContentsId(id);
      } catch {
        // webview guest not attached yet
      }
    };
    syncWebContentsId();

    const syncHistory = () => {
      try {
        setCanGoBack(wv.canGoBack());
        setCanGoForward(wv.canGoForward());
      } catch {
        // webview not yet ready
      }
    };

    const handleStartLoading = () => {
      setLoading(true);
      setErrorMsg(null);
    };
    const handleStopLoading = () => {
      setLoading(false);
      syncHistory();
      try {
        const curUrl = wv.getURL();
        const curTitle = wv.getTitle();
        if (curUrl && curUrl !== "about:blank") {
          recordHistoryVisit(curUrl, curTitle);
        }
      } catch {
        // ignore
      }
    };
    const handleTitleUpdated = (ev: Event) => {
      const title = (ev as unknown as { title?: string }).title?.trim() || "";
      if (title) {
        setPageTitle(title);
        onTitleChangeRef.current?.(title);
        try {
          const curUrl = wv.getURL();
          if (curUrl && curUrl !== "about:blank") {
            recordHistoryVisit(curUrl, title);
          }
        } catch {
          // ignore
        }
      }
    };
    const handleNavigate = (ev: Event) => {
      const url = (ev as unknown as { url?: string }).url || "";
      if (url && url !== "about:blank") {
        setAddressInput(url);
        onUrlChangeRef.current?.(url);
        let title = pageTitleRef.current;
        try {
          title = wv.getTitle() || "";
        } catch {
          title = "";
        }
        recordHistoryVisit(url, title || undefined);
      }
      syncHistory();
    };
    const handleFailLoad = (ev: Event) => {
      const detail = ev as unknown as {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
      };
      if (detail.isMainFrame === false || detail.errorCode === -3) return; // ignore subframe / ERR_ABORTED
      setLoading(false);
      setErrorMsg(
        detail.errorDescription
          ? translate("dr.browser.loadFailedWith", { error: detail.errorDescription })
          : translate("dr.browser.loadFailed")
      );
    };

    wv.addEventListener("dom-ready", syncWebContentsId);
    wv.addEventListener("did-start-loading", handleStartLoading);
    wv.addEventListener("did-stop-loading", handleStopLoading);
    wv.addEventListener("page-title-updated", handleTitleUpdated);
    wv.addEventListener("did-navigate", handleNavigate);
    wv.addEventListener("did-navigate-in-page", handleNavigate);
    wv.addEventListener("did-fail-load", handleFailLoad);

    return () => {
      wv.removeEventListener("dom-ready", syncWebContentsId);
      wv.removeEventListener("did-start-loading", handleStartLoading);
      wv.removeEventListener("did-stop-loading", handleStopLoading);
      wv.removeEventListener("page-title-updated", handleTitleUpdated);
      wv.removeEventListener("did-navigate", handleNavigate);
      wv.removeEventListener("did-navigate-in-page", handleNavigate);
      wv.removeEventListener("did-fail-load", handleFailLoad);
    };
  }, [committedUrl]);

  function clearHistory() {
    setHistory([]);
    saveHistory([]);
    flashToast(t("dr.browser.historyCleared"));
  }

  function navigateTo(raw: string) {
    const normalized = normalizeBrowserAddress(raw);
    if (!normalized) return;
    setErrorMsg(null);
    setOpenPopover(null);
    setAddressInput(normalized);
    onUrlChange?.(normalized);
    if (!committedUrl) {
      setCommittedUrl(normalized);
      return;
    }
    const wv = webviewRef.current;
    if (wv) {
      void wv.loadURL(normalized).catch(() => {
        setCommittedUrl(normalized);
      });
    } else {
      setCommittedUrl(normalized);
    }
  }

  const handleExtractPageToChat = useCallback(async (): Promise<boolean> => {
    if (!onSendPageToChat || !committedUrl) return false;
    const wv = webviewRef.current;
    let url = addressInput || committedUrl;
    let title = pageTitle || url;
    let excerpt = "";
    let mode: "selection" | "page" = "page";
    if (wv) {
      try {
        url = wv.getURL() || url;
        title = wv.getTitle() || title;
        const res = await wv.executeJavaScript<{ mode?: "selection" | "page"; text?: string }>(
          READABILITY_EXTRACT_SCRIPT
        );
        if (res && typeof res.text === "string" && res.text.trim()) {
          excerpt = res.text.trim();
          mode = res.mode === "selection" ? "selection" : "page";
        }
      } catch {
        // fallback to title + URL only
      }
    }
    const label = mode === "selection" ? t("dr.browser.selectionLabel") : t("dr.browser.pageLabel");
    const prompt = excerpt
      ? t("dr.browser.promptWithExcerpt", { label, count: excerpt.length, title, url, excerpt })
      : t("dr.browser.promptNoExcerpt", { title, url });
    onSendPageToChat(prompt);
    flashToast(mode === "selection" ? t("dr.browser.sentSelection") : t("dr.browser.sentPage"));
    return true;
  }, [onSendPageToChat, committedUrl, addressInput, pageTitle, t]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && committedUrl && onSendPageToChat) {
      onRegisterSendAction(handleExtractPageToChat);
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, committedUrl, onSendPageToChat, onRegisterSendAction, handleExtractPageToChat]);

  async function handleCapturePageToChat() {
    if (!onAttachImageToChat || !committedUrl) return;
    const wv = webviewRef.current;
    if (!wv || typeof wv.capturePage !== "function") {
      flashToast(t("dr.browser.captureNotReady"));
      return;
    }
    setCapturing(true);
    try {
      const image = await wv.capturePage();
      const dataUrl = image?.toDataURL?.() ?? "";
      const comma = dataUrl.indexOf(",");
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
      if (!dataBase64) {
        flashToast(t("dr.browser.captureFailedRetry"));
        return;
      }
      const rawTitle = (
        wv.getTitle?.() ||
        pageTitle ||
        getHostLabel(wv.getURL?.() || addressInput || committedUrl)
      )
        .replace(/[\\/:*?"<>|]/g, "-")
        .slice(0, 32);
      onAttachImageToChat({
        id: `webcap-${Date.now().toString(36)}`,
        kind: "image",
        name: t("dr.browser.captureFilename", { title: rawTitle || "page" }),
        mimeType: "image/png",
        dataBase64,
      });
      flashToast(t("dr.browser.capturedToast"));
    } catch {
      flashToast(t("dr.browser.captureFailed"));
    } finally {
      setCapturing(false);
    }
  }

  const filteredHistory = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q));
  }, [history, historyFilter]);

  const browserToolbarItems: ToolbarActionItem[] = [
    {
      id: "history",
      label: t("dr.browser.historyCount", { count: history.length }),
      title: t("dr.browser.history"),
      icon: <History size={13} />,
      priority: 10,
      active: openPopover === "history",
      activeHint: t("dr.browser.historyOpenHint"),
      onSelect: () => setOpenPopover((cur) => (cur === "history" ? null : "history")),
    },
    ...(committedUrl
      ? [
          {
            id: "external",
            label: t("dr.browser.openExternal"),
            title: t("dr.browser.openExternalTitle"),
            icon: <ExternalLink size={13} />,
            priority: 30,
            onSelect: () => void window.veloom.files.openExternalUrl(addressInput || committedUrl),
          },
        ]
      : []),
    ...(committedUrl && onAttachImageToChat
      ? [
          {
            id: "capture",
            label: capturing ? t("dr.browser.capturing") : t("dr.browser.captureToAi"),
            title: capturing ? t("dr.browser.capturing") : t("dr.browser.captureToAi"),
            icon: capturing ? <Loader2 size={13} className="spin" /> : <Camera size={13} />,
            priority: 40,
            disabled: capturing,
            onSelect: () => void handleCapturePageToChat(),
          },
        ]
      : []),
  ];

  return (
    <div className="rb-root" style={{ display: active ? "flex" : "none" }}>
      <div className="rp-subtoolbar rb-toolbar" role="toolbar" aria-label={t("dr.browser.toolbarAria")}>
        <div className="vl-capsule-view rb-nav-capsule" role="group" aria-label={t("dr.browser.navAria")}>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!canGoBack}
            title={t("dr.browser.back")}
            aria-label={t("dr.browser.back")}
            onClick={() => webviewRef.current?.goBack()}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!canGoForward}
            title={t("dr.browser.forward")}
            aria-label={t("dr.browser.forward")}
            onClick={() => webviewRef.current?.goForward()}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!committedUrl}
            title={loading ? t("dr.browser.stopLoading") : t("loomi.refresh")}
            aria-label={loading ? t("dr.browser.stopLoading") : t("loomi.refresh")}
            onClick={() => (loading ? webviewRef.current?.stop() : webviewRef.current?.reload())}
          >
            {loading ? <X size={13} /> : <RotateCw size={13} />}
          </button>
        </div>

        <form
          className="vl-capsule-search rb-address-capsule"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
        >
          {loading ? (
            <Loader2 size={13} className="spin vl-capsule-search-icon" />
          ) : (
            <Globe size={13} className="vl-capsule-search-icon" />
          )}
          <input
            className="rb-address-input"
            aria-label={t("dr.browser.addressAria")}
            placeholder={t("dr.browser.addressPlaceholder")}
            value={addressInput}
            onChange={(e) => setAddressInput(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isImeComposing(e)) {
                e.preventDefault();
              }
            }}
          />
        </form>

        <div className="rp-subtoolbar-actions rb-popover-host">
          <ResponsiveToolbarActions
            items={browserToolbarItems}
            menuLabel={t("dr.browser.moreActions")}
            minStartReserve={156}
          />

          {openPopover === "history" && (
            <div className="rb-popover">
              <div className="rb-popover-head">
                <strong>{t("dr.browser.historyCount", { count: history.length })}</strong>
                {history.length > 0 && (
                  <button type="button" className="mm-status-link" onClick={clearHistory}>
                    {t("dr.browser.clear")}
                  </button>
                )}
              </div>
              {history.length > 4 && (
                <div className="rb-popover-search">
                  <input
                    className="text-input mm-input"
                    style={{ width: "100%" }}
                    placeholder={t("dr.browser.filterHistory")}
                    value={historyFilter}
                    onChange={(e) => setHistoryFilter(e.target.value)}
                  />
                </div>
              )}
              <div className="rb-popover-list">
                {filteredHistory.length === 0 ? (
                  <div className="rb-popover-empty">{t("dr.browser.noHistory")}</div>
                ) : (
                  filteredHistory.map((item) => (
                    <div key={`${item.url}-${item.visitedAt}`} className="rb-popover-item">
                      <button
                        type="button"
                        className="rb-popover-link"
                        onClick={() => navigateTo(item.url)}
                        title={item.url}
                      >
                        <span className="rb-popover-title">{item.title}</span>
                        <span className="rb-popover-url">{getHostLabel(item.url)}</span>
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {bridgeState &&
        bridgeState.phase !== "idle" &&
        (bridgeState.tabWebContentsId !== null
          ? webContentsId === bridgeState.tabWebContentsId
          : Boolean(committedUrl && active)) && (
          <div
            className={`rb-bridge-bar${bridgeState.phase === "awaiting_human" ? " is-human" : ""}`}
            role="status"
            aria-live="polite"
          >
            <span
              className={`rb-bridge-dot${bridgeState.phase === "paused_by_user" ? " is-paused" : bridgeState.phase === "awaiting_human" ? " is-human" : ""}`}
              aria-hidden="true"
            />
            <span className="rb-bridge-copy">
              {bridgeState.phase === "awaiting_human"
                ? t("dr.browser.bridgeAwaitingHuman", {
                    reason: bridgeState.reason || t("dr.browser.bridgeDefaultHumanReason"),
                  })
                : bridgeState.phase === "paused_by_user"
                  ? t("dr.browser.bridgePaused")
                  : bridgeState.activeAction
                    ? t("dr.browser.bridgeControllingAction", { action: bridgeState.activeAction })
                    : t("dr.browser.bridgeControlling")}
            </span>
            <div className="rb-bridge-actions">
              {bridgeState.phase === "controlling" ? (
                <button
                  type="button"
                  className="vl-capsule-pill vl-capsule-neutral"
                  onClick={() => void window.veloom?.browserBridge?.pause?.()}
                >
                  <Hand size={12} />
                  <span>{t("dr.browser.bridgeTakeover")}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-primary"
                    onClick={() => void window.veloom?.browserBridge?.resume?.()}
                  >
                    <Play size={11} />
                    <span>
                      {bridgeState.phase === "awaiting_human"
                        ? t("dr.browser.bridgeDoneContinue")
                        : t("dr.browser.bridgeResume")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-neutral"
                    onClick={() => void window.veloom?.browserBridge?.cancel?.()}
                  >
                    <X size={12} />
                    <span>{t("common.stop")}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        )}

      {errorMsg && (
        <div className="disk-conflict-banner">
          <span>{errorMsg}</span>
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onClick={() => webviewRef.current?.reload()}
          >
            {t("dr.browser.retry")}
          </button>
        </div>
      )}

      {latestDownload && (
        <div className="disk-conflict-banner" role="status" aria-live="polite">
          <span>
            {latestDownload.state === "progressing"
              ? latestDownload.totalBytes > 0
                ? t("dr.browser.dlProgressPct", {
                    name: latestDownload.fileName,
                    pct: Math.min(
                      100,
                      Math.round((latestDownload.receivedBytes / latestDownload.totalBytes) * 100)
                    ),
                  })
                : t("dr.browser.dlProgress", { name: latestDownload.fileName })
              : latestDownload.state === "completed"
                ? t("dr.browser.dlCompleted", { name: latestDownload.fileName })
                : latestDownload.state === "cancelled"
                  ? t("dr.browser.dlCancelled", { name: latestDownload.fileName })
                  : t("dr.browser.dlInterrupted", { name: latestDownload.fileName })}
          </span>
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            aria-label={t("dr.browser.closeDownloadAria")}
            onClick={() => setLatestDownload(null)}
          >
            {t("common.close")}
          </button>
        </div>
      )}

      {!committedUrl ? (
        <div className="rb-start-page">
          <div className="rb-start-card">
            <div className="rb-start-icon">
              <Globe size={22} />
            </div>
            <h3>{t("dr.browser.startTitle")}</h3>
            <p>
              {t("dr.browser.startDescPre")}
              <code>localhost</code>
              {t("dr.browser.startDescPost")}
            </p>

            <div className="rb-start-section">
              <div className="rb-start-section-label">{t("dr.browser.quickLinks")}</div>
              <div className="rb-bookmarks">
                {QUICK_BOOKMARKS.map((bm) => (
                  <button
                    key={bm.url}
                    type="button"
                    className="rb-bookmark-btn"
                    onClick={() => navigateTo(bm.url)}
                  >
                    <span className="rb-bm-label">{bm.label}</span>
                    <span className="rb-bm-desc">{t(bm.descKey)}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="rb-webview-wrap">
          {isLocalHtmlPreviewUrl(committedUrl) ? (
            <webview
              key={resolveBrowserWebviewPartition(committedUrl)}
              ref={(el) => {
                webviewRef.current = el as unknown as ElectronWebviewElement | null;
              }}
              className="rb-webview"
              src={committedUrl}
              partition={resolveBrowserWebviewPartition(committedUrl)}
            />
          ) : (
            <webview
              key="persist:veloom-browser"
              ref={(el) => {
                webviewRef.current = el as unknown as ElectronWebviewElement | null;
              }}
              className="rb-webview"
              src={committedUrl}
              partition="persist:veloom-browser"
              allowpopups
            />
          )}
        </div>
      )}
    </div>
  );
}
