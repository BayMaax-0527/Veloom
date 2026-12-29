import type { EditorView } from "@codemirror/view";
import { Sparkles, X } from "lucide-react";
import type React from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { FloatingSelectionBar, rectToFloatingAnchor } from "./FloatingSelectionBar.js";

export interface CodeSelectionAnchor {
  startLine: number;
  endLine: number;
  text: string;
}

export interface CodeFileDraftRecoveryBannerProps {
  savedAt: number;
  onRestore: () => void;
  onIgnore: () => void;
}

export function CodeFileDraftRecoveryBanner({
  savedAt,
  onRestore,
  onIgnore,
}: CodeFileDraftRecoveryBannerProps) {
  const { t } = useT();
  return (
    <div className="disk-conflict-banner">
      <span>{t("sf.code.recoverableDraft", { time: new Date(savedAt).toLocaleTimeString() })}</span>
      <div className="disk-conflict-actions">
        <button type="button" className="btn-primary mm-tool-btn" onClick={onRestore}>
          {t("sf.code.restoreDraft")}
        </button>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onIgnore}>
          {t("sf.common.ignore")}
        </button>
      </div>
    </div>
  );
}

export interface CodeFileSelectionBarProps {
  selectionAnchor: CodeSelectionAnchor;
  selectionInstruction: string;
  onInstructionChange: (value: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  hostRef: React.RefObject<HTMLDivElement | null>;
  viewRef: React.RefObject<EditorView | null>;
}

export function CodeFileSelectionBar({
  selectionAnchor,
  selectionInstruction,
  onInstructionChange,
  onSubmit,
  onClear,
  hostRef,
  viewRef,
}: CodeFileSelectionBarProps) {
  const { t } = useT();
  return (
    <FloatingSelectionBar
      className="is-input-open"
      ariaLabel={t("cm.quote.toolbarAria")}
      boundaryRef={hostRef}
      repositionKey={`${selectionAnchor.startLine}-${selectionAnchor.endLine}`}
      getAnchor={() => {
        const view = viewRef.current;
        const sel = view?.state.selection.main;
        const a = view && sel ? view.coordsAtPos(sel.from) : null;
        const b = view && sel ? view.coordsAtPos(sel.to) : null;
        if (a && b) {
          return {
            top: Math.min(a.top, b.top),
            bottom: Math.max(a.bottom, b.bottom),
            left: Math.min(a.left, b.left),
            right: Math.max(a.right, b.right),
          };
        }
        return rectToFloatingAnchor(hostRef.current?.getBoundingClientRect());
      }}
    >
      <span className="vl-doc-selection-float-label">
        {selectionAnchor.endLine > selectionAnchor.startLine
          ? t("sf.code.selectedLineRange", {
              start: selectionAnchor.startLine,
              end: selectionAnchor.endLine,
              count: selectionAnchor.endLine - selectionAnchor.startLine + 1,
            })
          : t("sf.code.selectedSingleLine", { start: selectionAnchor.startLine, count: 1 })}
      </span>
      <input
        type="text"
        className="vl-doc-selection-float-input"
        value={selectionInstruction}
        onChange={(e) => onInstructionChange(e.target.value)}
        placeholder={t("sf.code.selectionInputPlaceholder")}
        aria-label={t("sf.code.selectionInputAria")}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape") {
            onClear();
          }
        }}
      />
      <button type="button" className="btn-primary mm-tool-btn" onClick={onSubmit}>
        <Sparkles size={12} />
        <span>{t("sf.common.askAiTargetedEdit")}</span>
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        onClick={onClear}
        title={t("sf.common.clearAnchor")}
        aria-label={t("sf.common.clearAnchor")}
      >
        <X size={13} />
      </button>
    </FloatingSelectionBar>
  );
}
