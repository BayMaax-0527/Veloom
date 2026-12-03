import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Camera,
  ExternalLink,
  Globe,
  History,
  Loader2,
  RotateCw,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/types.js";
import type { ElectronWebviewElement } from "../global.d.js";
import { EditorMenu } from "./EditorTools.js";

interface RightBrowserTabProps {
  initialUrl?: string;
  active: boolean;
  onTitleChange?: (title: string) => void;
  onUrlChange?: (url: string) => void;
  onSendPageToChat?: (promptText: string) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
}

interface BrowserBookmark {
  url: string;
  title: string;
  addedAt: string;
}

interface BrowserHistoryItem {
  url: string;
  title: string;
  visitedAt: string;
}

const BOOKMARKS_KEY = "veloom:browser-bookmarks";
const HISTORY_KEY = "veloom:browser-history";
const MAX_HISTORY = 50;

const QUICK_BOOKMARKS = [
  { label: "Localhost 3000", url: "http://localhost:3000", desc: "本地开发服务" },
  { label: "Vite 5173", url: "http://localhost:5173", desc: "Vite 本地预览" },
  { label: "GitHub", url: "https://github.com", desc: "代码托管与文档" },
  { label: "MDN Web Docs", url: "https://developer.mozilla.org", desc: "Web 标准文档" },
];

function loadBookmarks(): BrowserBookmark[] {
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BrowserBookmark[];
    return Array.isArray(parsed)
      ? parsed.filter((b) => b && typeof b.url === "string" && typeof b.title === "string")
      : [];
  } catch {
    return [];
  }
}

function saveBookmarks(list: BrowserBookmark[]): void {
  try {
    window.localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(list.slice(0, 60)));
  } catch {
    // ignore quota error
  }
}

function loadHistory(): BrowserHistoryItem[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as BrowserHistoryItem[];
    return Array.isArray(parsed)
      ? parsed.filter((h) => h && typeof h.url === "string" && typeof h.title === "string")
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

export function RightBrowserTab({
  initialUrl = "",
  active,
  onTitleChange,
  onUrlChange,
  onSendPageToChat,
  onAttachImageToChat,
}: RightBrowserTabProps) {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const [committedUrl, setCommittedUrl] = useState<string>(() =>
    initialUrl ? normalizeBrowserAddress(initialUrl) ?? "" : ""
  );
  const [addressInput, setAddressInput] = useState<string>(committedUrl);
  const [pageTitle, setPageTitle] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [extracting, setExtracting] = useState(false);

  // Persistent bookmarks & history
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBookmarks());
  const [history, setHistory] = useState<BrowserHistoryItem[]>(() => loadHistory());
  const [openPopover, setOpenPopover] = useState<"bookmarks" | "history" | null>(null);
  const [historyFilter, setHistoryFilter] = useState("");

  function flashToast(msg: string) {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? null : cur));
    }, 2400);
  }

  function recordHistoryVisit(url: string, title?: string) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    setHistory((prev) => {
      const nextItem: BrowserHistoryItem = {
        url,
        title: title?.trim() || getHostLabel(url),
        visitedAt: new Date().toISOString(),
      };
      const filtered = prev.filter((item) => item.url !== url);
      const next = [nextItem, ...filtered].slice(0, MAX_HISTORY);
      saveHistory(next);
      return next;
    });
  }

  // Close bookmarks/history popover on outside click
  useEffect(() => {
    if (!openPopover) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".rb-popover-host")) return;
      setOpenPopover(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [openPopover]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv || !committedUrl) return;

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
        onTitleChange?.(title);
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
        onUrlChange?.(url);
        recordHistoryVisit(url, pageTitle);
      }
      syncHistory();
    };
    const handleFailLoad = (ev: Event) => {
      const detail = ev as unknown as { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (detail.isMainFrame === false || detail.errorCode === -3) return; // ignore subframe / ERR_ABORTED
      setLoading(false);
      setErrorMsg(detail.errorDescription ? `页面加载失败：${detail.errorDescription}` : "页面加载失败");
    };

    wv.addEventListener("did-start-loading", handleStartLoading);
    wv.addEventListener("did-stop-loading", handleStopLoading);
    wv.addEventListener("page-title-updated", handleTitleUpdated);
    wv.addEventListener("did-navigate", handleNavigate);
    wv.addEventListener("did-navigate-in-page", handleNavigate);
    wv.addEventListener("did-fail-load", handleFailLoad);

    return () => {
      wv.removeEventListener("did-start-loading", handleStartLoading);
      wv.removeEventListener("did-stop-loading", handleStopLoading);
      wv.removeEventListener("page-title-updated", handleTitleUpdated);
      wv.removeEventListener("did-navigate", handleNavigate);
      wv.removeEventListener("did-navigate-in-page", handleNavigate);
      wv.removeEventListener("did-fail-load", handleFailLoad);
    };
  }, [committedUrl, onTitleChange, onUrlChange]);

  const currentCanonicalUrl = addressInput || committedUrl;
  const isBookmarked = useMemo(
    () => Boolean(currentCanonicalUrl && bookmarks.some((b) => b.url === currentCanonicalUrl)),
    [bookmarks, currentCanonicalUrl]
  );

  function toggleBookmark() {
    if (!currentCanonicalUrl || !/^https?:\/\//i.test(currentCanonicalUrl)) return;
    if (isBookmarked) {
      const next = bookmarks.filter((b) => b.url !== currentCanonicalUrl);
      setBookmarks(next);
      saveBookmarks(next);
      flashToast("已从收藏夹移除");
    } else {
      const next: BrowserBookmark[] = [
        {
          url: currentCanonicalUrl,
          title: pageTitle || getHostLabel(currentCanonicalUrl),
          addedAt: new Date().toISOString(),
        },
        ...bookmarks.filter((b) => b.url !== currentCanonicalUrl),
      ];
      setBookmarks(next);
      saveBookmarks(next);
      flashToast("已加入网页收藏夹");
    }
  }

  function removeBookmark(url: string) {
    const next = bookmarks.filter((b) => b.url !== url);
    setBookmarks(next);
    saveBookmarks(next);
  }

  function clearHistory() {
    setHistory([]);
    saveHistory([]);
    flashToast("已清空浏览历史");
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

  async function handleExtractPageToChat() {
    if (!onSendPageToChat || !committedUrl) return;
    setExtracting(true);
    try {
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
      const label = mode === "selection" ? "网页选中内容" : "提取的网页正文";
      const prompt = excerpt
        ? `参考我在内置浏览器中打开的网页（${label}，共 ${excerpt.length} 字）：\n- 标题：${title}\n- 链接：${url}\n\n\`\`\`markdown\n${excerpt}\n\`\`\`\n\n请帮我结合以上页面内容进行总结、提炼要点或继续处理：`
        : `参考我在内置浏览器中打开的网页：\n- 标题：${title}\n- 链接：${url}\n\n请帮我分析该页面的要点：`;
      onSendPageToChat(prompt);
      flashToast(mode === "selection" ? "已提取网页选区发往对话" : "已提取网页正文发往对话");
    } finally {
      setExtracting(false);
    }
  }

  async function handleCapturePageToChat() {
    if (!onAttachImageToChat || !committedUrl) return;
    const wv = webviewRef.current;
    if (!wv || typeof wv.capturePage !== "function") {
      flashToast("当前页面尚未就绪，暂无法截图");
      return;
    }
    setCapturing(true);
    try {
      const image = await wv.capturePage();
      const dataUrl = image?.toDataURL?.() ?? "";
      const comma = dataUrl.indexOf(",");
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
      if (!dataBase64) {
        flashToast("截图失败，请稍后重试");
        return;
      }
      const rawTitle = (wv.getTitle?.() || pageTitle || getHostLabel(currentCanonicalUrl))
        .replace(/[\\/:*?"<>|]/g, "-")
        .slice(0, 32);
      onAttachImageToChat({
        id: `webcap-${Date.now().toString(36)}`,
        kind: "image",
        name: `网页截图-${rawTitle || "page"}.png`,
        mimeType: "image/png",
        dataBase64,
      });
      flashToast("已截取网页并附入对话输入框");
    } catch {
      flashToast("网页截图失败");
    } finally {
      setCapturing(false);
    }
  }

  const filteredHistory = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    if (!q) return history;
    return history.filter(
      (h) => h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q)
    );
  }, [history, historyFilter]);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const [narrowToolbar, setNarrowToolbar] = useState(false);

  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const sync = () => setNarrowToolbar(el.clientWidth < 520);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const foldRightTools = narrowToolbar && Boolean(committedUrl);

  return (
    <div className="rb-root" style={{ display: active ? "flex" : "none" }}>
      <div className="rp-subtoolbar rb-toolbar" ref={toolbarRef} role="toolbar" aria-label="内置浏览器工具栏">
        <div className="vl-capsule-view rb-nav-capsule" role="group" aria-label="浏览器导航">
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!canGoBack}
            title="后退"
            aria-label="后退"
            onClick={() => webviewRef.current?.goBack()}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!canGoForward}
            title="前进"
            aria-label="前进"
            onClick={() => webviewRef.current?.goForward()}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={!committedUrl}
            title={loading ? "停止加载" : "刷新"}
            aria-label={loading ? "停止加载" : "刷新"}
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
          {loading ? <Loader2 size={13} className="spin vl-capsule-search-icon" /> : <Globe size={13} className="vl-capsule-search-icon" />}
          <input
            className="rb-address-input"
            aria-label="网页地址或搜索词"
            placeholder="输入网址或搜索词…"
            value={addressInput}
            onChange={(e) => setAddressInput(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
          />
          {committedUrl && (
            <button
              type="button"
              className={`rb-star-btn ${isBookmarked ? "starred" : ""}`}
              title={isBookmarked ? "取消收藏此网页" : "收藏此网页"}
              aria-label={isBookmarked ? "取消收藏此网页" : "收藏此网页"}
              onClick={toggleBookmark}
            >
              <Star size={12} fill={isBookmarked ? "currentColor" : "none"} />
            </button>
          )}
        </form>

        <div className="rp-subtoolbar-actions rb-popover-host">
          {committedUrl && onSendPageToChat && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              disabled={extracting}
              title="提取网页正文 / 选中内容发给 AI"
              aria-label="提取网页内容发给 AI"
              onClick={() => void handleExtractPageToChat()}
            >
              {extracting ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
            </button>
          )}
          {!foldRightTools && committedUrl && onAttachImageToChat && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              disabled={capturing}
              title="截取当前网页并作为图片附件加入输入框"
              aria-label="截取当前网页"
              onClick={() => void handleCapturePageToChat()}
            >
              {capturing ? <Loader2 size={13} className="spin" /> : <Camera size={13} />}
            </button>
          )}
          {!foldRightTools && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon${openPopover === "bookmarks" ? " is-active" : ""}`}
              title="收藏夹"
              aria-label="收藏夹"
              onClick={() => setOpenPopover((cur) => (cur === "bookmarks" ? null : "bookmarks"))}
            >
              <Bookmark size={13} />
            </button>
          )}
          {!foldRightTools && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral vl-capsule-icon${openPopover === "history" ? " is-active" : ""}`}
              title="浏览历史"
              aria-label="浏览历史"
              onClick={() => setOpenPopover((cur) => (cur === "history" ? null : "history"))}
            >
              <History size={13} />
            </button>
          )}
          {!foldRightTools && committedUrl && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="在系统默认浏览器中打开"
              aria-label="在系统默认浏览器中打开"
              onClick={() => void window.veloom.files.openExternalUrl(addressInput || committedUrl)}
            >
              <ExternalLink size={13} />
            </button>
          )}
          {foldRightTools && (
            <EditorMenu label="更多浏览器操作">
              {onAttachImageToChat && (
                <button type="button" disabled={capturing} onClick={() => void handleCapturePageToChat()}>
                  <Camera size={14} />截取当前网页发给 AI
                </button>
              )}
              <button type="button" onClick={() => setOpenPopover((cur) => (cur === "bookmarks" ? null : "bookmarks"))}>
                <Bookmark size={14} />网页收藏夹 ({bookmarks.length})
              </button>
              <button type="button" onClick={() => setOpenPopover((cur) => (cur === "history" ? null : "history"))}>
                <History size={14} />浏览历史 ({history.length})
              </button>
              {committedUrl && (
                <button type="button" onClick={() => void window.veloom.files.openExternalUrl(addressInput || committedUrl)}>
                  <ExternalLink size={14} />在系统浏览器打开
                </button>
              )}
            </EditorMenu>
          )}

          {openPopover === "bookmarks" && (
            <div className="rb-popover">
              <div className="rb-popover-head">
                <strong>网页收藏夹 ({bookmarks.length})</strong>
              </div>
              <div className="rb-popover-list">
                {bookmarks.length === 0 ? (
                  <div className="rb-popover-empty">暂无收藏，点击地址栏星标即可收藏当前网页。</div>
                ) : (
                  bookmarks.map((bm) => (
                    <div key={bm.url} className="rb-popover-item">
                      <button
                        type="button"
                        className="rb-popover-link"
                        onClick={() => navigateTo(bm.url)}
                        title={bm.url}
                      >
                        <span className="rb-popover-title">{bm.title}</span>
                        <span className="rb-popover-url">{getHostLabel(bm.url)}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="移除收藏"
                        onClick={() => removeBookmark(bm.url)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {openPopover === "history" && (
            <div className="rb-popover">
              <div className="rb-popover-head">
                <strong>浏览历史 ({history.length})</strong>
                {history.length > 0 && (
                  <button type="button" className="mm-status-link" onClick={clearHistory}>
                    清空
                  </button>
                )}
              </div>
              {history.length > 4 && (
                <div className="rb-popover-search">
                  <input
                    className="text-input mm-input"
                    style={{ width: "100%" }}
                    placeholder="筛选历史记录…"
                    value={historyFilter}
                    onChange={(e) => setHistoryFilter(e.target.value)}
                  />
                </div>
              )}
              <div className="rb-popover-list">
                {filteredHistory.length === 0 ? (
                  <div className="rb-popover-empty">暂无浏览记录</div>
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

      {toastMsg && <div className="draft-feedback">{toastMsg}</div>}

      {errorMsg && (
        <div className="disk-conflict-banner">
          <span>{errorMsg}</span>
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onClick={() => webviewRef.current?.reload()}
          >
            重试
          </button>
        </div>
      )}

      {!committedUrl ? (
        <div className="rb-start-page">
          <div className="rb-start-card">
            <div className="rb-start-icon">
              <Globe size={22} />
            </div>
            <h3>内置工作台浏览器</h3>
            <p>
              采用 Electron 独立沙箱分区，支持访问公网网页与本地 <code>localhost</code> 开发预览；支持一键提取网页正文、网页截图附入对话输入框、本地收藏夹与历史记录。
            </p>
            <form
              className="rb-start-form"
              onSubmit={(e) => {
                e.preventDefault();
                navigateTo(addressInput);
              }}
            >
              <input
                className="text-input"
                style={{ flex: 1 }}
                placeholder="输入 URL（如 localhost:5173 或 github.com）…"
                value={addressInput}
                onChange={(e) => setAddressInput(e.target.value)}
                autoFocus
              />
              <button type="submit" className="btn-primary">
                前往
              </button>
            </form>

            {bookmarks.length > 0 && (
              <div className="rb-start-section">
                <div className="rb-start-section-label">我的收藏</div>
                <div className="rb-bookmarks">
                  {bookmarks.slice(0, 8).map((bm) => (
                    <button
                      key={bm.url}
                      type="button"
                      className="rb-bookmark-btn"
                      onClick={() => navigateTo(bm.url)}
                    >
                      <span className="rb-bm-label">{bm.title}</span>
                      <span className="rb-bm-desc">{getHostLabel(bm.url)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="rb-start-section">
              <div className="rb-start-section-label">快捷入口</div>
              <div className="rb-bookmarks">
                {QUICK_BOOKMARKS.map((bm) => (
                  <button
                    key={bm.url}
                    type="button"
                    className="rb-bookmark-btn"
                    onClick={() => navigateTo(bm.url)}
                  >
                    <span className="rb-bm-label">{bm.label}</span>
                    <span className="rb-bm-desc">{bm.desc}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="rb-webview-wrap">
          <webview
            ref={(el) => {
              webviewRef.current = el as unknown as ElectronWebviewElement | null;
            }}
            className="rb-webview"
            src={committedUrl}
            partition="persist:veloom-browser"
            allowpopups
          />
        </div>
      )}
    </div>
  );
}
