import React from "react";
import {
  FileDiff,
  Layers,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { LoomDocSummaryCard, LoomOverview } from "../../../shared/src/Types.js";

/** EverCalc GuideTitle CompassGlyph — ring + filled NE needle on currentColor. */
export function GuideCompassGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path
        d="M8 14C11.3137 14 14 11.3137 14 8C14 4.68629 11.3137 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14Z"
        stroke="currentColor"
      />
      <path
        d="M10.6101 5.39014L8.99014 8.99014L5.39014 10.6101L7.01014 7.01014L10.6101 5.39014Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** EverCalc GuideArtworkFiles — dual-tone warm amber folder (26px box with native optical inset). */
function GuideArtworkFiles({ size = 26, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" className={className}>
      <path
        d="M10.7603 27.922H24.6817C26.3441 27.922 27.1753 27.922 27.8102 27.5984C28.3687 27.3139 28.8228 26.8598 29.1074 26.3012C29.4309 25.6663 29.4309 24.8351 29.4309 23.1727V15.4936"
        stroke="#FFCD78"
        strokeWidth="1.97886"
      />
      <path
        d="M13.1597 8.07812C13.4182 8.07818 13.6727 8.14336 13.8989 8.26855L16.7554 9.84961C16.9817 9.97485 17.2369 10.041 17.4956 10.041H26.106C26.9492 10.0412 27.6323 10.7251 27.6323 11.5684V24.5371C27.6323 25.3805 26.9483 26.0645 26.105 26.0645H8.09619C7.25281 26.0645 6.56884 25.3805 6.56885 24.5371V9.60449C6.56909 8.76133 7.25297 8.07812 8.09619 8.07812H13.1597ZM9.81592 14.5508V16.5293H24.3999V14.5508H9.81592Z"
        fill="#FFBC4D"
      />
    </svg>
  );
}

/** EverCalc GuideArtworkBrowser — sky-blue globe (26px box with native optical inset). */
function GuideArtworkBrowser({ size = 26, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true" className={className}>
      <path
        d="M17.9995 28.1465C23.6034 28.1465 28.1461 23.6038 28.1461 18C28.1461 12.3963 23.6034 7.85352 17.9995 7.85352C12.3958 7.85352 7.85303 12.3963 7.85303 18C7.85303 23.6038 12.3958 28.1465 17.9995 28.1465Z"
        stroke="#539CFA"
        strokeWidth="2"
      />
      <path d="M8.57764 18H27.4211" stroke="#539CFA" strokeWidth="2" strokeLinecap="square" />
      <path
        d="M17.999 28.1467C20.0576 28.1467 21.6228 23.6039 21.6228 18C21.6228 12.3963 20.0576 7.85352 17.999 7.85352"
        stroke="#539CFA"
        strokeWidth="2"
      />
      <path
        d="M17.9992 28.1467C15.9407 28.1467 14.3755 23.6039 14.3755 18C14.3755 12.3963 15.9407 7.85352 17.9992 7.85352"
        stroke="#539CFA"
        strokeWidth="2"
      />
    </svg>
  );
}

interface RightWorkbenchGuideProps {
  tabId: string;
  active: boolean;
  pendingDraftsCount: number;
  loom2Docs: LoomDocSummaryCard[];
  loomEnabled: boolean;
  loomOverview: LoomOverview | null;
  onOpenFiles: (replaceGuideId: string) => void;
  onOpenCatalog: (replaceGuideId: string) => void;
  onOpenBrowser: (url: string, replaceGuideId: string) => void;
  onOpenSearch: (replaceGuideId: string) => void;
  onOpenChanges: (subTab: "git" | "drafts", replaceGuideId: string) => void;
  onOpenTerminal: (replaceGuideId: string) => void;
  onOpenLoom2Doc: (docId: string, title: string, replaceGuideId: string) => void;
  onOpenLoomFile: (relativePath: string, title: string, replaceGuideId: string) => void;
}

export function RightWorkbenchGuide({
  tabId,
  active,
  pendingDraftsCount,
  loom2Docs,
  loomEnabled,
  loomOverview,
  onOpenFiles,
  onOpenCatalog,
  onOpenBrowser,
  onOpenSearch,
  onOpenChanges,
  onOpenTerminal,
  onOpenLoom2Doc,
  onOpenLoomFile,
}: RightWorkbenchGuideProps) {
  return (
    <div
      className="rp-pane-slot rp-guide"
      style={{ display: active ? "flex" : "none" }}
    >
      <div className="rp-guide-inner">
        <span className="rp-guide-hero" aria-hidden="true">
          <GuideCompassGlyph size={56} />
        </span>
        <div className="rp-guide-list">
          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenFiles(tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="files">
              <GuideArtworkFiles size={26} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">本地文件</span>
              <span className="rp-guide-desc">
                浏览与管理项目目录
              </span>
            </span>
          </button>

          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenCatalog(tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="catalog">
              <Layers size={19} strokeWidth={1.9} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">内容索引</span>
              <span className="rp-guide-desc">
                按类型查找文档、导图和脉络
              </span>
            </span>
          </button>

          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenBrowser("", tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="browser">
              <GuideArtworkBrowser size={26} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">内置浏览器</span>
              <span className="rp-guide-desc">
                打开网页或本地服务
              </span>
            </span>
          </button>

          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenSearch(tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="search">
              <Search size={19} strokeWidth={2} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">全文搜索</span>
              <span className="rp-guide-desc">
                跨文件检索代码、配置与文档正文
              </span>
            </span>
          </button>

          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenChanges(pendingDraftsCount > 0 ? "drafts" : "git", tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="changes">
              <FileDiff size={19} strokeWidth={1.9} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">变更审阅</span>
              <span className="rp-guide-desc">
                查看 Git Diff 与待审 AI 修订草稿
              </span>
            </span>
          </button>

          <button
            type="button"
            className="rp-guide-entry"
            onClick={() => onOpenTerminal(tabId)}
          >
            <span className="rp-guide-icon" data-guide-kind="terminal">
              <Terminal size={19} strokeWidth={2} />
            </span>
            <span className="rp-guide-texts">
              <span className="rp-guide-title">内置终端</span>
              <span className="rp-guide-desc">
                在项目目录运行命令与查看实时日志
              </span>
            </span>
          </button>

          {loom2Docs.length > 0 ? (
            <button
              type="button"
              className="rp-guide-entry"
              onClick={() => onOpenLoom2Doc(loom2Docs[0].docId, loom2Docs[0].title, tabId)}
            >
              <span className="rp-guide-icon" data-guide-kind="loom">
                <Sparkles size={19} strokeWidth={1.9} />
              </span>
              <span className="rp-guide-texts">
                <span className="rp-guide-title">空间脉络</span>
                <span className="rp-guide-desc">
                  对照查阅与修订已沉淀的脉络文档
                </span>
              </span>
            </button>
          ) : loomEnabled && loomOverview ? (
            <button
              type="button"
              className="rp-guide-entry"
              onClick={() => onOpenLoomFile("SUMMARY.md", "脉络摘要 (L3)", tabId)}
            >
              <span className="rp-guide-icon" data-guide-kind="loom">
                <Sparkles size={19} strokeWidth={1.9} />
              </span>
              <span className="rp-guide-texts">
                <span className="rp-guide-title">脉络记忆</span>
                <span className="rp-guide-desc">
                  阅读当前脉络总纲
                </span>
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
