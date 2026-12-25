import type React from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowLeft, FileText, Layers, Sparkles, X } from "lucide-react";
import type { WordBlockPreview } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import {
  FloatingSelectionBar,
  type FloatingSelectionAnchor,
  getWindowSelectionAnchor,
} from "./FloatingSelectionBar.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

export interface WordDocAnchorPayload {
  kind: "word";
  paragraphIndex?: number;
  selectedText?: string;
}

export interface WordDocPreviewProps {
  relativePath: string;
  displayName: string;
  filePath?: string;
  blocks: WordBlockPreview[];
  warnings?: string[];
  hasPdfLayer: boolean;
  compact?: boolean;
  locatedBlockId: string | null;
  onBack?: () => void;
  backLabel: string;
  fileActions?: React.ReactNode;
  onSwitchToPdf: () => void;
  onAnchorChange: (anchor: WordDocAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
  onAskHere?: () => void;
}

export function WordDocPreview({
  relativePath,
  displayName,
  filePath,
  blocks,
  warnings,
  hasPdfLayer,
  compact = false,
  locatedBlockId,
  onBack,
  backLabel,
  fileActions,
  onSwitchToPdf,
  onAnchorChange,
  onAskAi,
  onAskHere,
}: WordDocPreviewProps) {
  const { t } = useT();
  const [wordPhrase, setWordPhrase] = useState("");
  const [wordSelectionCtx, setWordSelectionCtx] = useState<{
    index: number;
    type: WordBlockPreview["type"];
  } | null>(null);
  const wordAnchorRectRef = useRef<FloatingSelectionAnchor | null>(null);
  const wordScrollRef = useRef<HTMLDivElement>(null);
  const locatedElRef = useRef<HTMLDivElement>(null);
  const notifyAnchor = useEffectEvent(onAnchorChange);

  useEffect(() => {
    setWordPhrase("");
    setWordSelectionCtx(null);
    wordAnchorRectRef.current = null;
    if (!locatedBlockId) return;
    const frame = requestAnimationFrame(() => locatedElRef.current?.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [relativePath, blocks, locatedBlockId]);

  const syncWordSelection = useEffectEvent(() => {
    const host = wordScrollRef.current;
    if (!host) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      wordAnchorRectRef.current = null;
      setWordPhrase((prev) => {
        if (!prev) return prev;
        setWordSelectionCtx(null);
        notifyAnchor(null);
        return "";
      });
      return;
    }
    const range = sel.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) return;
    const phrase = sel.toString().trim();
    if (!phrase) {
      wordAnchorRectRef.current = null;
      setWordPhrase((prev) => {
        if (!prev) return prev;
        setWordSelectionCtx(null);
        notifyAnchor(null);
        return "";
      });
      return;
    }
    const findBlockEl = (node: Node | null): HTMLElement | null => {
      const el = node instanceof HTMLElement ? node : node?.parentElement;
      return el?.closest<HTMLElement>("[data-word-block-index]") ?? null;
    };
    const startBlock = findBlockEl(range.startContainer);
    const endBlock = findBlockEl(range.endContainer);
    let ctx: { index: number; type: WordBlockPreview["type"] } | null = null;
    if (startBlock && startBlock === endBlock) {
      const idx = Number(startBlock.dataset.wordBlockIndex);
      const bType = startBlock.dataset.wordBlockType as WordBlockPreview["type"] | undefined;
      if (Number.isFinite(idx) && bType) ctx = { index: idx, type: bType };
    }
    wordAnchorRectRef.current = getWindowSelectionAnchor();
    setWordSelectionCtx(ctx);
    setWordPhrase(phrase);
    notifyAnchor({
      kind: "word",
      paragraphIndex: ctx?.index,
      selectedText: phrase,
    });
  });

  useEffect(() => {
    const onSelectionChange = () => syncWordSelection();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  const anchorLabel = wordPhrase
    ? wordSelectionCtx
      ? t("sf.office.wordPhraseInBlock", { count: wordPhrase.length, index: wordSelectionCtx.index })
      : t("sf.office.wordPhrase", { count: wordPhrase.length })
    : "";

  const wordItems: ToolbarActionItem[] = [
    ...(hasPdfLayer
      ? [
          {
            id: "word-mode",
            label: t("sf.office.switchToPdfLayout"),
            icon: <Layers size={14} />,
            priority: 15,
            onSelect: onSwitchToPdf,
            control: (
              <ViewFilterStrip
                ariaLabel={t("sf.common.viewMode")}
                groupKey={`office-mode:${relativePath}`}
                items={[
                  {
                    id: "pdf",
                    label: t("sf.office.layout"),
                    title: t("sf.office.renderPdfTitle"),
                    active: false,
                    onSelect: onSwitchToPdf,
                  },
                  {
                    id: "structured",
                    label: t("sf.office.paragraph"),
                    title: t("sf.office.wordOutlineTitle"),
                    active: true,
                    onSelect: () => {},
                  },
                ]}
              />
            ),
          },
        ]
      : []),
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: t("sf.common.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
  ];

  return (
    <div className={`office-wrap${compact ? " compact" : ""}`}>
      <header
        className="editor-header office-single-header"
        role="toolbar"
        aria-label={t("sf.office.wordToolbarAria")}
      >
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={backLabel}
              aria-label={backLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={filePath || relativePath}
          >
            <FileText size={14} />
            <strong>{displayName}</strong>
          </span>
          <span className="vl-right-header-meta">
            <FileText size={13} />
            <span>{t("sf.office.wordReadMeta", { count: blocks.length })}</span>
          </span>
        </div>
        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={wordItems}
            menuLabel={t("sf.office.moreDocActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      {warnings && warnings.length > 0 && <div className="draft-feedback">{warnings.join(" ")}</div>}

      <div
        className="word-scroll"
        ref={wordScrollRef}
        onMouseUp={syncWordSelection}
        onKeyUp={syncWordSelection}
      >
        <div className={`word-sheet ${compact ? "compact" : ""}`}>
          {blocks.length === 0 ? (
            <div className="space-empty">{t("sf.office.wordEmpty")}</div>
          ) : (
            blocks.map((block) => {
              const isLocated = locatedBlockId === block.id;
              return (
                <div
                  key={block.id}
                  ref={isLocated ? locatedElRef : undefined}
                  data-word-block-index={block.index}
                  data-word-block-type={block.type}
                  className={`word-block${isLocated ? " is-located" : ""}`}
                >
                  <div className="word-block-content">
                    {block.type === "heading" ? (
                      <div className={`word-heading level-${block.level ?? 1}`}>{block.text}</div>
                    ) : block.type === "table" && block.rows ? (
                      <div className="md-table-wrap" style={{ margin: 0 }}>
                        <table className="md-table">
                          <tbody>
                            {block.rows.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) =>
                                  ri === 0 ? <th key={ci}>{cell}</th> : <td key={ci}>{cell}</td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <div className="word-para">{block.text}</div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {wordPhrase && (
        <FloatingSelectionBar
          boundaryRef={wordScrollRef}
          repositionKey={`${wordSelectionCtx?.index ?? "multi"}:${wordPhrase.length}`}
          getAnchor={() => getWindowSelectionAnchor() ?? wordAnchorRectRef.current}
        >
          <span className="vl-doc-selection-float-label" title={anchorLabel}>
            {anchorLabel}
          </span>
          <span className="vl-doc-selection-float-sep" aria-hidden="true" />
          <div className="vl-doc-selection-float-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                const loc = wordSelectionCtx
                  ? wordSelectionCtx.type === "table"
                    ? t("sf.office.wordLocTable", { index: wordSelectionCtx.index })
                    : t("sf.office.wordLocPara", { index: wordSelectionCtx.index })
                  : t("sf.office.wordLocSelected");
                onAskAi(
                  t("sf.office.wordAskPrompt", {
                    path: relativePath,
                    location: loc,
                    excerpt: wordPhrase.slice(0, 500),
                  })
                );
              }}
            >
              <Sparkles size={12} />
              <span>{t("sf.common.askHere")}</span>
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => {
                window.getSelection()?.removeAllRanges();
                wordAnchorRectRef.current = null;
                setWordPhrase("");
                setWordSelectionCtx(null);
                onAnchorChange(null);
              }}
              title={t("sf.common.clearAnchor")}
            >
              <X size={13} />
            </button>
          </div>
        </FloatingSelectionBar>
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileText size={12} />
          <span>{t("sf.office.wordStatus", { count: blocks.length })}</span>
        </span>
        <span className="vl-viewer-statusbar-right">{t("sf.common.readOnlyPreview")}</span>
      </footer>
    </div>
  );
}
