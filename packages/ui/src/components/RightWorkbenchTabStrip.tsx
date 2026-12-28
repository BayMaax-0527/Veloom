import {
  BarChart3,
  Bot,
  ClipboardList,
  Eye,
  FileDiff,
  FileImage,
  FileText,
  FolderTree,
  GitBranch,
  Globe,
  Maximize,
  MessagesSquare,
  Minimize,
  PanelRight,
  Plus,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isChartFileName, isMindMapFileName } from "../../../shared/src/AttachmentTypes.js";
import { useT } from "../app/UseLocale.js";
import { IMAGE_EXTS, type RightTabItem } from "./RightWorkbenchTypes.js";

type StripTab = RightTabItem | { kind: "agent"; id: "agent"; title: string };
function TabIcon({ tab, loomiMode }: { tab: StripTab; loomiMode?: boolean }) {
  switch (tab.kind) {
    case "guide":
      return loomiMode ? <Sparkles size={13} /> : <Plus size={13} />;
    case "files":
      return <FolderTree size={13} />;
    case "changes":
      return <FileDiff size={13} />;
    case "terminal":
      return <Terminal size={13} />;
    case "browser":
      return <Globe size={13} />;
    case "agent":
      return <Sparkles size={13} />;
    case "artifact":
      return tab.lang === "veloom-chart" ? <BarChart3 size={13} /> : <Eye size={13} />;
    case "plan_preview":
      return <ClipboardList size={13} />;
    case "sidechat":
      return <MessagesSquare size={13} />;
    case "subagent":
      return <Bot size={13} />;
    case "preview": {
      if (isMindMapFileName(tab.entry.name)) {
        return <GitBranch size={13} />;
      }
      if (isChartFileName(tab.entry.name)) {
        return <BarChart3 size={13} />;
      }
      if (IMAGE_EXTS.has(tab.entry.ext)) return <FileImage size={13} />;
      return <FileText size={13} />;
    }
  }
}

interface RightWorkbenchTabStripProps {
  loomiMode?: boolean;
  tabs: StripTab[];
  activeTabId: string;
  visible: boolean;
  fullscreen: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenGuide?: () => void;
  onToggleFullscreen: () => void;
  onCollapse: () => void;
}

export function RightWorkbenchTabStrip({
  loomiMode,
  tabs,
  activeTabId,
  visible,
  fullscreen,
  onSelectTab,
  onCloseTab,
  onOpenGuide,
  onToggleFullscreen,
  onCollapse,
}: RightWorkbenchTabStripProps) {
  const { t } = useT();
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);

  const activeIdx = tabs.findIndex((tab) => tab.id === activeTabId);
  const focusableIdx = activeIdx >= 0 ? activeIdx : 0;

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      if (tabs.length === 0) return;
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx = (idx + 1) % tabs.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = tabs.length - 1;
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const current = tabs[idx];
        if (current) onSelectTab(current.id);
        return;
      }
      if (nextIdx === null) return;
      e.preventDefault();
      const targetTab = tabs[nextIdx];
      if (!targetTab) return;
      onSelectTab(targetTab.id);
      tabRefs.current[targetTab.id]?.focus();
    },
    [tabs, onSelectTab]
  );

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

  return (
    <div className="rp-tabstrip">
      <div
        ref={tabsScrollRef}
        className="rp-tabs-scroll"
        role="tablist"
        aria-label={t("dr.strip.tabListAria")}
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
          const isFocusable = idx === focusableIdx;
          const nextIsActive = tabs[idx + 1]?.id === activeTabId;
          const isSoleGuide = tabs.length === 1 && tab.kind === "guide";
          const canClose = !isSoleGuide;
          const displayTitle =
            tab.kind === "guide"
              ? loomiMode
                ? t("dr.matters")
                : t("dr.newTab")
              : tab.kind === "sidechat" && tab.title === "Sidechat"
                ? t("dr.guide.sidechat")
                : tab.title;
          const tabTitle =
            tab.kind === "sidechat"
              ? displayTitle
              : tab.kind === "agent" || tab.kind === "plan_preview" || tab.kind === "subagent"
                ? tab.title
                : tab.kind === "browser"
                  ? tab.currentUrl || t("dr.builtinBrowser")
                  : tab.kind === "preview"
                    ? tab.entry.relativePath
                    : tab.kind === "files"
                      ? t("dr.strip.filesTitle")
                      : loomiMode
                        ? t("dr.strip.loomiGuideTitle")
                        : t("dr.strip.startTitle");
          return (
            <div
              key={tab.id}
              className="rp-tab-slot"
              data-active={isActive ? "true" : undefined}
              data-before-active={nextIsActive ? "true" : undefined}
              data-last={idx === tabs.length - 1 ? "true" : undefined}
              data-quiet={isSoleGuide ? "true" : undefined}
            >
              <div
                className={`rp-tab ${isActive ? "active" : ""} ${isSoleGuide ? "quiet" : ""}`}
                onAuxClick={(e) => {
                  if (e.button === 1 && canClose) {
                    e.preventDefault();
                    onCloseTab(tab.id);
                  }
                }}
              >
                <button
                  ref={(el) => {
                    tabRefs.current[tab.id] = el;
                  }}
                  type="button"
                  role="tab"
                  tabIndex={isFocusable ? 0 : -1}
                  aria-selected={isActive}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    flex: 1,
                    minWidth: 0,
                    height: "100%",
                    textAlign: "left",
                    cursor: "inherit",
                  }}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  title={tabTitle}
                >
                  <span className="rp-tab-icon" data-tab-kind={tab.kind}>
                    <TabIcon tab={tab} loomiMode={loomiMode} />
                  </span>
                  <span className="rp-tab-title">{displayTitle}</span>
                </button>
                {canClose && (
                  <button
                    type="button"
                    className="rp-tab-close"
                    tabIndex={isFocusable ? 0 : -1}
                    title={t("dr.strip.closeTab", { title: displayTitle })}
                    aria-label={t("dr.strip.closeTab", { title: displayTitle })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {onOpenGuide && !tabs.some((item) => item.kind === "guide") && (
        <button
          type="button"
          className="rp-add-btn"
          title={loomiMode ? t("dr.strip.openMatters") : t("dr.strip.newTabBtn")}
          aria-label={loomiMode ? t("dr.strip.openMatters") : t("dr.strip.newTabBtn")}
          onClick={onOpenGuide}
        >
          {loomiMode ? <Sparkles size={14} strokeWidth={1.75} /> : <Plus size={14} strokeWidth={1.75} />}
        </button>
      )}

      <div className="rp-strip-controls">
        <button
          type="button"
          className="vl-icon-button"
          title={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
          aria-label={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
          onClick={onToggleFullscreen}
        >
          {fullscreen ? <Minimize size={16} strokeWidth={1.75} /> : <Maximize size={16} strokeWidth={1.75} />}
        </button>
        <button
          type="button"
          className="vl-icon-button"
          title={t("dr.pane.collapseRight")}
          aria-label={t("dr.pane.collapseRight")}
          onClick={onCollapse}
        >
          <PanelRight size={16} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
}
