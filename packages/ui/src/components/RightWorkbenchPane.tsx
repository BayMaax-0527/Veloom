import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Compass,
  FileImage,
  FileText,
  FolderTree,
  GitBranch,
  Globe,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Plus,
  RefreshCw,
  SendHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import type {
  CanvasDraftRecord,
  FileEntry,
  LoomOverview,
  PromptAttachment,
} from "../../../shared/src/types.js";
import { DocumentPreviewTab } from "./DocumentPreviewTab.js";
import { confirmAction } from "./ConfirmDialog.js";
import { MarkdownEditor } from "./LazyDocumentEditors.js";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { RightBrowserTab } from "./RightBrowserTab.js";
import { RightContentCatalog } from "./RightContentCatalog.js";
import { WorkspaceFileTree } from "./WorkspaceFileTree.js";

type RightTabItem =
  | { id: string; kind: "guide"; title: string }
  | { id: "catalog"; kind: "catalog"; title: string }
  | { id: "files"; kind: "files"; title: string }
  | { id: string; kind: "browser"; title: string; initialUrl: string; currentUrl: string }
  | {
      id: string;
      kind: "preview";
      title: string;
      entry: FileEntry;
      initialMode: MarkdownEditorMode;
      dirty?: boolean;
    }
  | {
      id: string;
      kind: "loom_note";
      loomId: string;
      title: string;
      relativePath: string;
      dirty?: boolean;
    };

export interface WorkbenchTabs {
  tabs: RightTabItem[];
  activeTabId: string;
}

interface RightWorkbenchPaneProps {
  initialState?: WorkbenchTabs;
  onTabsChange: (state: WorkbenchTabs) => void;
  visible: boolean;
  projectRoot: string | null;
  projectName?: string | null;
  loomEnabled?: boolean;
  loomProfileId?: string | null;
  loomOverview?: LoomOverview | null;
  onRefreshLoom?: () => Promise<void> | void;
  onOpenLoomView?: (relativePath?: string, loomId?: string) => void;
  requestedFilePath?: string | null;
  onConsumeRequestedFile?: () => void;
  requestedWebUrl?: string | null;
  onConsumeRequestedWebUrl?: () => void;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onCollapse: () => void;
  drafts: CanvasDraftRecord[];
  onRefreshDrafts: () => Promise<void>;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onAttachImageToChat?: (attachment: PromptAttachment) => void;
  onOpenInSpace?: (filePath: string) => void;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

function createGuideTab(): Extract<RightTabItem, { kind: "guide" }> {
  return {
    id: `guide:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    kind: "guide",
    title: "新标签页",
  };
}

function createBrowserTabItem(url = ""): Extract<RightTabItem, { kind: "browser" }> {
  const id = `browser:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  let title = "内置浏览器";
  if (url) {
    try {
      title = new URL(url).hostname || "内置浏览器";
    } catch {
      title = "内置浏览器";
    }
  }
  return { id, kind: "browser", title, initialUrl: url, currentUrl: url };
}

function buildFileEntryFromPath(filePath: string, projectRoot: string): FileEntry {
  const normRoot = projectRoot.replace(/\/+$/, "");
  const rel = filePath.slice(normRoot.length).replace(/^\/+/, "");
  const name = rel.split("/").pop() || rel;
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
  return {
    name,
    path: filePath,
    relativePath: rel,
    isDirectory: false,
    size: 0,
    ext,
  };
}

function TabIcon({ tab }: { tab: RightTabItem }) {
  switch (tab.kind) {
    case "guide":
      return <Compass size={13} />;
    case "catalog":
      return <Layers size={13} />;
    case "files":
      return <FolderTree size={13} />;
    case "browser":
      return <Globe size={13} />;
    case "loom_note":
      return <Sparkles size={13} />;
    case "preview": {
      const lower = tab.entry.name.toLowerCase();
      if (lower.endsWith(".mindmap.json") || lower.endsWith(".vmap.json") || lower.endsWith(".mm.json")) {
        return <GitBranch size={13} />;
      }
      if (IMAGE_EXTS.has(tab.entry.ext)) return <FileImage size={13} />;
      return <FileText size={13} />;
    }
  }
}

interface LoomNoteRightTabProps {
  relativePath: string;
  title: string;
  loomProfileId?: string | null;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onSaved?: () => Promise<void> | void;
  onOpenLoomView?: (relPath: string) => void;
  onOpenCatalog: () => void;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
}

function LoomNoteRightTab({
  relativePath,
  title,
  loomProfileId,
  active,
  onDirtyChange,
  onSaved,
  onOpenLoomView,
  onOpenCatalog,
  onAskAiForSelection,
  onRegisterSendAction,
  onAttachFileToChat,
}: LoomNoteRightTabProps) {
  const [document, setDocument] = useState<{path: string; content: string; revision: string} | null>(null);
  const readRequest = useRef(0);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  const loadNote = useCallback(async () => {
    const request = ++readRequest.current;
    setLoading(true);
    setErrorText(null);
    try {
      const res = await window.veloom.loom.readFile(relativePath, loomProfileId ?? undefined);
      if (request === readRequest.current) setDocument(res);
    } catch (err) {
      if (request === readRequest.current) setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === readRequest.current) setLoading(false);
    }
  }, [relativePath, loomProfileId]);

  useEffect(() => {
    void loadNote();
    return () => { readRequest.current++; };
  }, [loadNote]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && document && onAttachFileToChat) {
      onRegisterSendAction(() => {
        onAttachFileToChat({
          id: "loom:" + document.path,
          kind: "loom_note",
          name: title || relativePath,
          path: document.path,
          relativePath,
        });
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, document, title, relativePath, onAttachFileToChat, onRegisterSendAction]);

  const loomFileActions = (
    <>
      {onOpenLoomView && (
        <button type="button" onClick={() => onOpenLoomView(relativePath)}>
          <Maximize2 size={14} />在「脉络」主视图打开
        </button>
      )}
      <button type="button" onClick={onOpenCatalog}>
        <Layers size={14} />返回内容索引
      </button>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            if (
              !dirty ||
              (await confirmAction({
                title: "重新读取脉络笔记？",
                description: "重新读取会放弃当前未保存的修改。",
                confirmLabel: "放弃并重载",
                tone: "danger",
              }))
            ) {
              await loadNote();
            }
          })();
        }}
      >
        <RefreshCw size={14} />从磁盘重新读取
      </button>
    </>
  );

  return (
    <div className="dp-root" style={{ display: active ? "flex" : "none" }}>
      {(loading || errorText || !document) && (
        <div className="rp-subtoolbar" role="toolbar" aria-label="脉络笔记操作">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={`脉络 · ${relativePath}`}>
            <Sparkles size={13} />
            <strong>{title || relativePath}</strong>
          </span>
        </div>
      )}

      <div className="dp-body">
        {loading ? (
          <div className="dp-placeholder">正在读取脉络笔记…</div>
        ) : errorText || !document ? (
          <div className="dp-placeholder">读取失败：{errorText}</div>
        ) : (
          <MarkdownEditor
            key={`loom:${loomProfileId ?? "default"}:${relativePath}`}
            value={document.content}
            documentTitle={title || relativePath}
            documentFilePath={document.path}
            isMarkdown
            compact
            initialMode="preview"
            separateFrontmatter={relativePath.startsWith("notes/")}
            fileActions={loomFileActions}
            onSave={async (nextContent) => {
              const request = readRequest.current;
              const saved = await window.veloom.loom.saveFile(document.path, nextContent, loomProfileId ?? undefined, document.revision);
              if (request !== readRequest.current) return;
              setDocument({ ...document, content: nextContent, revision: saved.revision });
              await onSaved?.();
            }}
            onDirtyChange={(nextDirty) => {
              setDirty(nextDirty);
              onDirtyChange(nextDirty);
            }}
            onAskAiForSelection={(selected, instruction) => {
              const req = instruction
                ? `请按以下要求整理/更新脉络笔记 \`${relativePath}\` 中的这段内容：${instruction}`
                : `请帮我梳理并优化脉络笔记 \`${relativePath}\` 中的这段内容：`;
              onAskAiForSelection(`${req}\n> ${selected.slice(0, 400)}`);
            }}
          />
        )}
      </div>
    </div>
  );
}

export function RightWorkbenchPane({
  initialState,
  onTabsChange,
  visible,
  projectRoot,
  projectName,
  loomEnabled = false,
  loomProfileId = null,
  loomOverview = null,
  onRefreshLoom,
  onOpenLoomView,
  requestedFilePath,
  onConsumeRequestedFile,
  requestedWebUrl,
  onConsumeRequestedWebUrl,
  fileChangedSignal,
  fullscreen,
  onToggleFullscreen,
  onCollapse,
  drafts,
  onRefreshDrafts,
  onAskAiForSelection,
  onAttachFileToChat,
  onAttachImageToChat,
  onOpenInSpace,
}: RightWorkbenchPaneProps) {
  const [tabs, setTabs] = useState<RightTabItem[]>(() => initialState?.tabs.map(tab =>
    tab.kind === "browser" ? { ...tab, initialUrl: tab.currentUrl } : tab
  ) ?? [createGuideTab()]);
  const [activeTabId, setActiveTabId] = useState(() => initialState?.activeTabId ?? tabs[0]?.id ?? "");
  React.useLayoutEffect(() => {
    onTabsChange({ tabs, activeTabId });
  }, [tabs, activeTabId, onTabsChange]);
  const [draftFeedback, setDraftFeedback] = useState<string | null>(null);
  const [sendingToAi, setSendingToAi] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const tabSendActionRef = useRef<(() => Promise<boolean> | boolean) | null>(null);
  const sendFeedbackTimerRef = useRef<number | null>(null);

  const registerActiveTabSendAction = useCallback((fn: (() => Promise<boolean> | boolean) | null) => {
    tabSendActionRef.current = fn;
  }, []);

  useEffect(() => {
    setSendFeedback(null);
    tabSendActionRef.current = null;
  }, [activeTabId]);

  useEffect(() => {
    return () => {
      if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
    };
  }, []);

  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);

  // Sync horizontal overflow fade indicators on the dockkit tab strip
  const syncTabOverflow = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    setOverflowLeft(el.scrollLeft > 4);
    setOverflowRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    syncTabOverflow();
    const el = tabsScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncTabOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs, fullscreen, visible, syncTabOverflow]);

  // Keep active tab visible when tabs overflow horizontally
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el || !visible) return;
    const activeSlot = el.querySelector<HTMLElement>('.rp-tab-slot[data-active="true"]');
    if (activeSlot) {
      activeSlot.scrollIntoView({ inline: "nearest", block: "nearest" });
      syncTabOverflow();
    }
  }, [activeTabId, tabs.length, visible, syncTabOverflow]);

  // Expanding an empty rightbar installs the default Start Page (Guide) automatically
  useEffect(() => {
    if (visible && tabs.length === 0) {
      const g = createGuideTab();
      setTabs([g]);
      setActiveTabId(g.id);
    }
  }, [visible, tabs.length]);

  const openOrFocusGuide = useCallback(() => {
    setTabs((prev) => {
      const existing = prev.find((t) => t.kind === "guide");
      if (existing) {
        setActiveTabId(existing.id);
        return prev;
      }
      const g = createGuideTab();
      setActiveTabId(g.id);
      return [...prev, g];
    });
  }, []);

  const openOrFocusCatalog = useCallback((replaceGuideId?: string) => {
    setTabs((prev) => {
      const existing = prev.find((t) => t.kind === "catalog");
      if (existing) {
        setActiveTabId(existing.id);
        return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
      }
      const catTab: RightTabItem = { id: "catalog", kind: "catalog", title: "内容索引" };
      setActiveTabId(catTab.id);
      if (replaceGuideId) {
        return prev.map((t) => (t.id === replaceGuideId ? catTab : t));
      }
      return [...prev, catTab];
    });
  }, []);

  const openOrFocusFiles = useCallback((replaceGuideId?: string) => {
    setTabs((prev) => {
      const existing = prev.find((t) => t.kind === "files");
      if (existing) {
        setActiveTabId(existing.id);
        return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
      }
      const filesTab: RightTabItem = { id: "files", kind: "files", title: "本地文件" };
      setActiveTabId(filesTab.id);
      if (replaceGuideId) {
        return prev.map((t) => (t.id === replaceGuideId ? filesTab : t));
      }
      return [...prev, filesTab];
    });
  }, []);

  const openBrowserTab = useCallback((url = "", replaceGuideId?: string) => {
    const tab = createBrowserTabItem(url);
    setTabs((prev) => {
      if (replaceGuideId) {
        return prev.map((t) => (t.id === replaceGuideId ? tab : t));
      }
      return [...prev, tab];
    });
    setActiveTabId(tab.id);
  }, []);

  const openLoomFileInTab = useCallback(
    (relativePath: string, title?: string, replaceGuideId?: string) => {
      if (!loomProfileId) return;
      const tabId = JSON.stringify(["loom", loomProfileId, relativePath]);
      const cleanTitle = title || relativePath.replace(/^notes\//, "");
      setTabs((prev) => {
        const existing = prev.find((t) => t.id === tabId);
        if (existing) {
          setActiveTabId(existing.id);
          return replaceGuideId ? prev.filter((t) => t.id !== replaceGuideId) : prev;
        }
        const nextTab: RightTabItem = {
          id: tabId,
          kind: "loom_note",
          loomId: loomProfileId,
          title: cleanTitle,
          relativePath,
          dirty: false,
        };
        setActiveTabId(tabId);
        if (replaceGuideId) {
          return prev.map((t) => (t.id === replaceGuideId ? nextTab : t));
        }
        return [...prev, nextTab];
      });
    },
    [loomProfileId]
  );

  const openFileInTab = useCallback(
    (entry: FileEntry, mode: MarkdownEditorMode = "preview", replaceActiveGuide = false) => {
      if (entry.isDirectory) return;
      const tabId = `preview:${entry.path}`;
      setTabs((prev) => {
        const exists = prev.some((t) => t.id === tabId);
        if (exists) return prev;
        const nextTab: RightTabItem = {
          id: tabId,
          kind: "preview",
          title: entry.name,
          entry,
          initialMode: mode,
          dirty: false,
        };
        if (replaceActiveGuide && prev.length === 1 && prev[0].kind === "guide") {
          return [nextTab];
        }
        return [...prev, nextTab];
      });
      setActiveTabId(tabId);
    },
    []
  );

  // Open local file requested externally (chat diff card, deliverable card, file:// link)
  useEffect(() => {
    if (!requestedFilePath || !projectRoot) return;
    if (requestedFilePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
      openFileInTab(buildFileEntryFromPath(requestedFilePath, projectRoot), "preview", true);
    }
    onConsumeRequestedFile?.();
  }, [requestedFilePath, projectRoot, openFileInTab, onConsumeRequestedFile]);

  // Open web URL requested externally (chat https:// link or webview popup)
  useEffect(() => {
    if (!requestedWebUrl) return;
    const onlyGuideId = tabs.length === 1 && tabs[0].kind === "guide" ? tabs[0].id : undefined;
    openBrowserTab(requestedWebUrl, onlyGuideId);
    onConsumeRequestedWebUrl?.();
  }, [requestedWebUrl, openBrowserTab, onConsumeRequestedWebUrl]);

  function setTabDirty(tabId: string, dirty: boolean) {
    setTabs(previous => {
      const tab = previous.find(t => t.id === tabId);
      if (!tab || (tab.kind !== "preview" && tab.kind !== "loom_note") || Boolean(tab.dirty) === dirty) return previous;
      return previous.map(item => item === tab ? { ...tab, dirty } : item);
    });
  }

  async function closeTab(tabId: string) {
    const target = tabs.find((t) => t.id === tabId);
    if (!target) return;
    if (
      (target.kind === "preview" || target.kind === "loom_note") &&
      target.dirty &&
      !(await confirmAction({
        title: `关闭「${target.title}」？`,
        description: "当前标签页有尚未保存的修改，关闭后会丢失这些改动。",
        confirmLabel: "放弃并关闭",
        tone: "danger",
      }))
    ) {
      return;
    }

    const idx = tabs.findIndex((t) => t.id === tabId);
    const next = tabs.filter((t) => t.id !== tabId);
    setTabs(next);

    if (next.length === 0) {
      setActiveTabId("");
      onCollapse();
      return;
    }

    if (activeTabId === tabId) {
      const fallback = next[Math.max(0, idx - 1)] ?? next[0];
      setActiveTabId(fallback.id);
    }
  }

  const handleFileRenamed = useCallback(
    (oldPath: string, newPath: string, isDirectory: boolean) => {
      if (!projectRoot) return;
      const prefix = `${oldPath}/`;
      setTabs((prev) =>
        prev.map((t) => {
          if (t.kind !== "preview") return t;
          if (!isDirectory && t.entry.path === oldPath) {
            const nextEntry = buildFileEntryFromPath(newPath, projectRoot);
            const nextId = `preview:${newPath}`;
            if (activeTabId === t.id) setActiveTabId(nextId);
            return { ...t, id: nextId, title: nextEntry.name, entry: nextEntry };
          }
          if (isDirectory && t.entry.path.startsWith(prefix)) {
            const updatedPath = `${newPath}/${t.entry.path.slice(prefix.length)}`;
            const nextEntry = buildFileEntryFromPath(updatedPath, projectRoot);
            const nextId = `preview:${updatedPath}`;
            if (activeTabId === t.id) setActiveTabId(nextId);
            return { ...t, id: nextId, title: nextEntry.name, entry: nextEntry };
          }
          return t;
        })
      );
    },
    [projectRoot, activeTabId]
  );

  const handleFileDeleted = useCallback(
    (targetPath: string, isDirectory: boolean) => {
      const prefix = `${targetPath}/`;
      setTabs((prev) => {
        const next = prev.filter((t) => {
          if (t.kind !== "preview") return true;
          if (!isDirectory) return t.entry.path !== targetPath;
          return !t.entry.path.startsWith(prefix);
        });
        if (next.length === prev.length) return prev;
        if (next.length === 0) {
          const g = createGuideTab();
          setActiveTabId(g.id);
          return [g];
        }
        if (!next.some((t) => t.id === activeTabId)) {
          setActiveTabId(next[0].id);
        }
        return next;
      });
    },
    [activeTabId]
  );

  async function handleApplyDraft(draft: CanvasDraftRecord) {
    if (!projectRoot) return;
    const res = await window.veloom.files.applyDraft(draft.draftId, projectRoot);
    if (!res.ok) {
      setDraftFeedback(res.error || "采纳草稿失败");
      return;
    }
    setDraftFeedback(`已采纳修订并写回：${draft.targetId}`);
    await onRefreshDrafts();
    if (draft.filePath && draft.filePath.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
      openFileInTab(buildFileEntryFromPath(draft.filePath, projectRoot));
    }
  }

  async function handleRejectDraft(draftId: string) {
    if (!projectRoot) return;
    const res = await window.veloom.files.rejectDraft(draftId, projectRoot);
    if (!res.ok) {
      setDraftFeedback(res.error);
      return;
    }
    setDraftFeedback("已拒绝该修订草稿。");
    await onRefreshDrafts();
  }

  const pendingDrafts = drafts.filter((d) => d.status === "pending");
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activePreviewPath = activeTab?.kind === "preview" ? activeTab.entry.path : null;
  const activeLoomRelPath = activeTab?.kind === "loom_note" && activeTab.loomId === loomProfileId ? activeTab.relativePath : null;
  const externalDrafts = pendingDrafts.filter(
    (d) => !activePreviewPath || d.filePath !== activePreviewPath
  );

  return (
    <aside
      className={`right-pane ${fullscreen ? "fullscreen" : ""}`}
      data-collapsed={!visible ? "true" : undefined}
      aria-hidden={!visible || undefined}
    >
      {/* 48px Shell Top-Chrome Dockkit Tab Strip */}
      <div className="rp-tabstrip" role="tablist" aria-label="右侧工作台标签栏">
        <div
          ref={tabsScrollRef}
          className="rp-tabs-scroll"
          data-overflow-left={overflowLeft ? "true" : undefined}
          data-overflow-right={overflowRight ? "true" : undefined}
          onScroll={syncTabOverflow}
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && tabsScrollRef.current) {
              tabsScrollRef.current.scrollLeft += e.deltaY;
              syncTabOverflow();
            }
          }}
        >
          {tabs.map((tab, idx) => {
            const isActive = tab.id === activeTabId;
            const nextIsActive = tabs[idx + 1]?.id === activeTabId;
            const isDirty = (tab.kind === "preview" || tab.kind === "loom_note") && Boolean(tab.dirty);
            return (
              <div
                key={tab.id}
                className="rp-tab-slot"
                data-active={isActive ? "true" : undefined}
                data-before-active={nextIsActive ? "true" : undefined}
                data-last={idx === tabs.length - 1 ? "true" : undefined}
              >
                <div
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  className={`rp-tab ${isActive ? "active" : ""}`}
                  onClick={() => setActiveTabId(tab.id)}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeTab(tab.id);
                    }
                  }}
                  title={
                    tab.kind === "browser"
                      ? tab.currentUrl || "内置浏览器"
                      : tab.kind === "preview"
                        ? tab.entry.relativePath
                        : tab.kind === "loom_note"
                          ? `脉络 · ${tab.relativePath}`
                          : tab.kind === "catalog"
                            ? "项目内容索引"
                            : tab.kind === "files"
                              ? "工作区完整本地文件树"
                              : "右侧工作台新标签页"
                  }
                >
                  <span className="rp-tab-icon">
                    <TabIcon tab={tab} />
                  </span>
                  <span className="rp-tab-title">{tab.title}</span>
                  {isDirty && <span className="rp-tab-dirty" title="有未保存修改" />}
                  <button
                    type="button"
                    className="rp-tab-close"
                    aria-label={`关闭 ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="rp-add-btn"
          title="新建标签页"
          aria-label="新建标签页"
          onClick={openOrFocusGuide}
        >
          <Plus size={14} />
        </button>

        <div className="rp-strip-controls">
          <button
            type="button"
            className="vl-icon-button"
            title={fullscreen ? "恢复分栏" : "最大化右栏"}
            aria-label={fullscreen ? "恢复分栏" : "最大化右栏"}
            onClick={onToggleFullscreen}
          >
            {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button
            type="button"
            className="vl-icon-button"
            title="收起右侧栏"
            aria-label="收起右侧栏"
            onClick={onCollapse}
          >
            <PanelRightClose size={16} />
          </button>
        </div>
      </div>

      {/* Content Shell below the 48px Titlebar Seam */}
      <div className="rp-content-shell">
        {/* Pending MCP Edit Drafts Queue (for files not currently open in active preview tab) */}
        {externalDrafts.length > 0 && (
          <div className="draft-queue">
            {externalDrafts.map((draft) => (
              <div className="draft-card" key={draft.draftId}>
                <div className="draft-card-head">
                  <span>{draft.kind === "mindmap" ? "AI 导图修订草稿" : "AI 待审修订草稿"}</span>
                  <span className="tl-tool-loc" title={draft.filePath}>
                    {draft.targetId}
                  </span>
                </div>
                {draft.rationale && <div className="draft-rationale">{draft.rationale}</div>}
                {draft.kind !== "mindmap" && (
                  <div className="draft-diff">
                    {draft.originalText && (
                      <pre className="draft-diff-old">- {draft.originalText.slice(0, 420)}</pre>
                    )}
                    <pre className="draft-diff-new">+ {draft.replacement.slice(0, 600)}</pre>
                  </div>
                )}
                <div className="draft-actions">
                  {draft.filePath && projectRoot && draft.filePath.startsWith(projectRoot.replace(/\/$/, "") + "/") && (
                    <button
                      type="button"
                      className="btn-primary mm-tool-btn"
                      onClick={() => openFileInTab(buildFileEntryFromPath(draft.filePath, projectRoot))}
                    >
                      <span>在编辑器中审阅</span>
                    </button>
                  )}
                  {draft.kind !== "mindmap" && (
                    <button
                      type="button"
                      className="btn-ghost mm-tool-btn"
                      onClick={() => void handleApplyDraft(draft)}
                    >
                      <Check size={12} />
                      <span>直接采纳</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost mm-tool-btn"
                    onClick={() => void handleRejectDraft(draft.draftId)}
                  >
                    <X size={12} />
                    <span>拒绝</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {draftFeedback && <div className="draft-feedback">{draftFeedback}</div>}

        {/* Tab Content Host (keepMounted for live browser, preview editors, catalog, and file tree) */}
        <div className="rp-body">
          {tabs.map((tab) => {
            const isTabActive = visible && activeTabId === tab.id;

            if (tab.kind === "guide") {
              return (
                <div
                  key={tab.id}
                  className="rp-pane-slot rp-guide"
                  style={{ display: activeTabId === tab.id ? "flex" : "none" }}
                >
                  <div className="rp-guide-inner">
                    <h3 className="rp-guide-heading">打开工作内容</h3>
                    <div className="rp-guide-list">
                      <button
                        type="button"
                        className="rp-guide-entry"
                        onClick={() => openOrFocusCatalog(tab.id)}
                      >
                        <span className="rp-guide-icon">
                          <Layers size={18} />
                        </span>
                        <span className="rp-guide-texts">
                          <span className="rp-guide-title">内容索引</span>
                          <span className="rp-guide-desc">
                            按类型查找文档、导图和脉络
                          </span>
                        </span>
                        <ChevronRight size={15} className="rp-guide-arrow" />
                      </button>

                      <button
                        type="button"
                        className="rp-guide-entry"
                        onClick={() => openOrFocusFiles(tab.id)}
                      >
                        <span className="rp-guide-icon">
                          <FolderTree size={18} />
                        </span>
                        <span className="rp-guide-texts">
                          <span className="rp-guide-title">本地文件</span>
                          <span className="rp-guide-desc">
                            浏览与管理项目目录
                          </span>
                        </span>
                        <ChevronRight size={15} className="rp-guide-arrow" />
                      </button>

                      <button
                        type="button"
                        className="rp-guide-entry"
                        onClick={() => openBrowserTab("", tab.id)}
                      >
                        <span className="rp-guide-icon">
                          <Globe size={18} />
                        </span>
                        <span className="rp-guide-texts">
                          <span className="rp-guide-title">内置浏览器</span>
                          <span className="rp-guide-desc">
                            打开网页或本地服务
                          </span>
                        </span>
                        <ChevronRight size={15} className="rp-guide-arrow" />
                      </button>

                      {loomEnabled && loomOverview && (
                        <button
                          type="button"
                          className="rp-guide-entry"
                          onClick={() =>
                            openLoomFileInTab("SUMMARY.md", "脉络摘要 (L3)", tab.id)
                          }
                        >
                          <span className="rp-guide-icon">
                            <Sparkles size={18} />
                          </span>
                          <span className="rp-guide-texts">
                            <span className="rp-guide-title">脉络记忆</span>
                            <span className="rp-guide-desc">
                              阅读当前脉络总纲
                            </span>
                          </span>
                          <ChevronRight size={15} className="rp-guide-arrow" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            }

            if (tab.kind === "catalog") {
              return (
                <div
                  key={tab.id}
                  className="rp-pane-slot"
                  style={{ display: activeTabId === tab.id ? "flex" : "none" }}
                >
                  <RightContentCatalog
                    projectRoot={projectRoot}
                    projectName={projectName}
                    loomEnabled={loomEnabled}
                    loomOverview={loomOverview}
                    activeFilePath={activePreviewPath}
                    activeLoomRelPath={activeLoomRelPath}
                    fileChangedSignal={fileChangedSignal}
                    onOpenFile={openFileInTab}
                    onOpenLoomFile={(relPath, title) => openLoomFileInTab(relPath, title)}
                    onRefreshLoom={onRefreshLoom}
                    onAttachFileToChat={onAttachFileToChat}
                    onOpenFileTree={() => openOrFocusFiles()}
                  />
                </div>
              );
            }

            if (tab.kind === "files") {
              return (
                <div
                  key={tab.id}
                  className="rp-pane-slot"
                  style={{ display: activeTabId === tab.id ? "flex" : "none" }}
                >
                  <WorkspaceFileTree
                    projectRoot={projectRoot}
                    projectName={projectName}
                    activeFilePath={activePreviewPath}
                    fileChangedSignal={fileChangedSignal}
                    onOpenFile={openFileInTab}
                    onOpenInSpace={onOpenInSpace}
                    onAttachFileToChat={onAttachFileToChat}
                    onFileRenamed={handleFileRenamed}
                    onFileDeleted={handleFileDeleted}
                  />
                </div>
              );
            }

            if (tab.kind === "browser") {
              return (
                <RightBrowserTab
                  key={tab.id}
                  initialUrl={tab.initialUrl}
                  active={isTabActive}
                  onTitleChange={(nextTitle) => {
                    setTabs((prev) =>
                      prev.map((t) => (t.id === tab.id ? { ...t, title: nextTitle.slice(0, 28) } : t))
                    );
                  }}
                  onUrlChange={(nextUrl) => {
                    setTabs((prev) =>
                      prev.map((t) =>
                        t.id === tab.id && t.kind === "browser" ? { ...t, currentUrl: nextUrl } : t
                      )
                    );
                  }}
                  onSendPageToChat={onAskAiForSelection}
                  onAttachImageToChat={onAttachImageToChat}
                  onRegisterSendAction={isTabActive ? registerActiveTabSendAction : undefined}
                />
              );
            }

            if (tab.kind === "loom_note") {
              return (
                <LoomNoteRightTab
                  key={tab.id}
                  relativePath={tab.relativePath}
                  title={tab.title}
                  loomProfileId={tab.loomId}
                  active={isTabActive}
                  onDirtyChange={dirty => setTabDirty(tab.id, dirty)}
                  onSaved={tab.loomId === loomProfileId ? onRefreshLoom : undefined}
                  onOpenLoomView={onOpenLoomView ? (relPath) => onOpenLoomView(relPath, tab.loomId) : undefined}
                  onOpenCatalog={() => openOrFocusCatalog()}
                  onAskAiForSelection={onAskAiForSelection}
                  onAttachFileToChat={onAttachFileToChat}
                  onRegisterSendAction={isTabActive ? registerActiveTabSendAction : undefined}
                />
              );
            }

            if (tab.kind === "preview" && projectRoot) {
              const tabDrafts = pendingDrafts.filter((d) => d.filePath === tab.entry.path);
              return (
                <DocumentPreviewTab
                  key={tab.id}
                  projectRoot={projectRoot}
                  entry={tab.entry}
                  initialMode={tab.initialMode}
                  active={visible && activeTabId === tab.id}
                  fileChangedSignal={fileChangedSignal}
                  fileDrafts={tabDrafts}
                  onRefreshDrafts={onRefreshDrafts}
                  onDirtyChange={dirty => setTabDirty(tab.id, dirty)}
                  onOpenLocalFile={(p) => {
                    if (p.startsWith(projectRoot.replace(/\/$/, "") + "/")) {
                      openFileInTab(buildFileEntryFromPath(p, projectRoot));
                    }
                  }}
                  onOpenWebUrl={(url) => openBrowserTab(url)}
                  onOpenFileTree={() => openOrFocusFiles()}
                  onOpenCatalog={() => openOrFocusCatalog()}
                  onOpenInSpace={onOpenInSpace}
                  onAskAiForSelection={onAskAiForSelection}
                />
              );
            }

            return null;
          })}
        </div>

        {/* Unified EverCalc-style Left-Edge Floating "Send to AI" Pill (replaces inconsistent per-tab top AI buttons) */}
        {(() => {
          if (!activeTab) return null;
          const canSend =
            (activeTab.kind === "preview" && Boolean(onAttachFileToChat)) ||
            (activeTab.kind === "loom_note" && Boolean(onAttachFileToChat)) ||
            (activeTab.kind === "browser" &&
              Boolean(activeTab.currentUrl || activeTab.initialUrl) &&
              Boolean(onAskAiForSelection));
          if (!canSend) return null;

          const sendLabel =
            activeTab.kind === "browser" ? "提取网页发给 AI" : "将当前内容发给 AI";

          const handleSendCurrentTab = async () => {
            if (sendingToAi) return;
            setSendingToAi(true);
            try {
              let sent = false;
              if (activeTab.kind === "preview" && onAttachFileToChat) {
                onAttachFileToChat({
                  id: "file:" + activeTab.entry.path,
                  kind: "file",
                  name: activeTab.entry.name,
                  path: activeTab.entry.path,
                  relativePath: activeTab.entry.relativePath,
                });
                sent = true;
              } else if (tabSendActionRef.current) {
                sent = Boolean(await tabSendActionRef.current());
              }
              if (sent) {
                setSendFeedback("已带入当前对话");
                if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
                sendFeedbackTimerRef.current = window.setTimeout(() => {
                  setSendFeedback(null);
                }, 1800);
              }
            } finally {
              setSendingToAi(false);
            }
          };

          return (
            <div className="rp-send-ai">
              <button
                type="button"
                className="rp-send-ai-btn"
                title={sendFeedback ?? sendLabel}
                aria-label={sendLabel}
                disabled={sendingToAi}
                onClick={() => void handleSendCurrentTab()}
              >
                {sendingToAi ? (
                  <Loader2 size={15} className="spin" />
                ) : sendFeedback ? (
                  <Check size={15} />
                ) : (
                  <SendHorizontal size={15} className="rp-send-ai-icon" />
                )}
              </button>
              {sendFeedback && (
                <span className="rp-send-ai-toast" role="status">
                  {sendFeedback}
                </span>
              )}
            </div>
          );
        })()}
      </div>
    </aside>
  );
}
