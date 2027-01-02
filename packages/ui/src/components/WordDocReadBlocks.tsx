import type { WordBlockPreview } from "@veloom/shared";
import { Sparkles, X } from "lucide-react";
import type React from "react";
import { useT } from "../app/UseLocale.js";
import {
  type FloatingSelectionAnchor,
  FloatingSelectionBar,
  getWindowSelectionAnchor,
} from "./FloatingSelectionBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { buildWordDocScope, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";

export interface WordSelectionBlockContext {
  index: number;
  end: number;
  type: WordBlockPreview["type"];
}

export function WordDocReadBlocks({
  blocks,
  locatedBlockId,
  locatedElRef,
  activeSearchBlockId,
}: {
  blocks: WordBlockPreview[];
  locatedBlockId: string | null;
  locatedElRef: React.RefObject<HTMLDivElement | null>;
  activeSearchBlockId: string | null;
}) {
  const { t } = useT();
  if (blocks.length === 0) {
    return <div className="space-empty">{t("sf.office.wordEmpty")}</div>;
  }
  return (
    <>
      {blocks.map((block) => {
        const isLocated = locatedBlockId === block.id;
        const isSearchHit = activeSearchBlockId === block.id;
        return (
          <div
            key={block.id}
            ref={isLocated ? locatedElRef : undefined}
            data-word-block-id={block.id}
            data-word-block-index={block.index}
            data-word-block-type={block.type}
            className={`word-block${isLocated ? " is-located" : ""}${isSearchHit ? ` ${editStyles.wordBlockSearchHit}` : ""}`}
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
      })}
    </>
  );
}

export function WordDocSelectionFloatingBar({
  boundaryRef,
  wordPhrase,
  wordSelectionCtx,
  anchorLabel,
  relativePath,
  getFallbackAnchor,
  onAskAi,
  onAskAiScoped,
  onClearSelection,
}: {
  boundaryRef: React.RefObject<HTMLDivElement | null>;
  wordPhrase: string;
  wordSelectionCtx: WordSelectionBlockContext | null;
  anchorLabel: string;
  relativePath: string;
  getFallbackAnchor: () => FloatingSelectionAnchor | null;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onClearSelection: () => void;
}) {
  const { t } = useT();
  return (
    <FloatingSelectionBar
      boundaryRef={boundaryRef}
      repositionKey={`${wordSelectionCtx?.index ?? "multi"}:${wordPhrase.length}`}
      ariaLabel={t("cm.quote.toolbarAria")}
      getAnchor={() => getWindowSelectionAnchor() ?? getFallbackAnchor()}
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
            if (onAskAiScoped) {
              onAskAiScoped(
                buildWordDocScope({
                  blockIndex: wordSelectionCtx?.index,
                  endParagraph: wordSelectionCtx?.end,
                  blockType: wordSelectionCtx?.type,
                  selectedText: wordPhrase,
                })
              );
              return;
            }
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
          onClick={onClearSelection}
          title={t("sf.common.clearAnchor")}
          aria-label={t("sf.common.clearAnchor")}
        >
          <X size={13} />
        </button>
      </div>
    </FloatingSelectionBar>
  );
}
