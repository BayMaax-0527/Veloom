import { Check, ChevronDown, Heading, Plus, Redo2, Search, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { EditorToolStrip } from "./EditorTools.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import type { WordDraftBlock, WordHeadingLevel } from "./WordEditHelpers.js";

const WORD_TOOL_PRIORITY = ["undo", "redo", "find", "style", "add-para", "add-heading"] as const;

export interface WordEditToolbarProps {
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  focusedBlock: WordDraftBlock | null;
  findOpen: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleFind: () => void;
  onChangeLevel: (uid: string, level: WordHeadingLevel) => void;
  onInsertPara: () => void;
  onInsertHeading: () => void;
}

export function WordEditToolbar({
  canUndo,
  canRedo,
  saving,
  focusedBlock,
  findOpen,
  onUndo,
  onRedo,
  onToggleFind,
  onChangeLevel,
  onInsertPara,
  onInsertHeading,
}: WordEditToolbarProps) {
  const { t } = useT();
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const styleMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!styleMenuOpen) return;
    const close = (e: PointerEvent) => {
      if (styleMenuRef.current && e.target instanceof Node && styleMenuRef.current.contains(e.target)) return;
      setStyleMenuOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setStyleMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onEsc);
    };
  }, [styleMenuOpen]);

  const levelChoices: Array<{ level: WordHeadingLevel; label: string }> = [
    { level: 0, label: t("sf.officeEdit.docx.levelBody") },
    { level: 1, label: t("sf.officeEdit.docx.levelH1") },
    { level: 2, label: t("sf.officeEdit.docx.levelH2") },
    { level: 3, label: t("sf.officeEdit.docx.levelH3") },
  ];

  const canStyleFocused = Boolean(
    focusedBlock && focusedBlock.type !== "table" && focusedBlock.type !== "list"
  );
  const activeStyleLabel =
    focusedBlock?.type === "table"
      ? t("sf.officeEdit.docx.tableBadge")
      : focusedBlock?.type === "list"
        ? t("sf.officeEdit.docx.listBadge")
        : (levelChoices.find((opt) => opt.level === (focusedBlock?.level ?? 0))?.label ??
          t("sf.officeEdit.docx.levelBody"));

  return (
    <EditorToolStrip
      label={t("sf.officeEdit.docx.toolbarAria")}
      priority={WORD_TOOL_PRIORITY}
      labeledThreshold={420}
    >
      <button
        type="button"
        data-tool-id="undo"
        className="mde-fmt-btn"
        disabled={!canUndo || saving}
        title={t("sf.officeEdit.undo")}
        aria-label={t("sf.officeEdit.undo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onUndo}
      >
        <Undo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="redo"
        className="mde-fmt-btn"
        disabled={!canRedo || saving}
        title={t("sf.officeEdit.redo")}
        aria-label={t("sf.officeEdit.redo")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRedo}
      >
        <Redo2 size={13} />
      </button>
      <button
        type="button"
        data-tool-id="find"
        className={`mde-fmt-btn${findOpen ? " active" : ""}`}
        aria-pressed={findOpen}
        title={t("sf.officeEdit.find.toggleTitle")}
        aria-label={t("sf.officeEdit.find.toggleTitle")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggleFind}
      >
        <Search size={13} />
      </button>

      <span className="mde-fmt-sep" />

      <div
        ref={styleMenuRef}
        data-tool-id="style"
        className={`vl-rich-menu-wrap ${editStyles.stripMenuWrap}`}
      >
        <button
          type="button"
          className={`mde-fmt-btn vl-fmt-pill${styleMenuOpen ? " active" : ""}`}
          disabled={!canStyleFocused || saving}
          title={t("sf.officeEdit.docx.paragraphStyle")}
          aria-label={t("sf.officeEdit.docx.paragraphStyle")}
          aria-haspopup="menu"
          aria-expanded={styleMenuOpen}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setStyleMenuOpen((v) => !v)}
        >
          <Heading size={12} />
          <span>{activeStyleLabel}</span>
          <ChevronDown size={11} />
        </button>
        {styleMenuOpen && focusedBlock && (
          <div className={`vl-rich-popover ${editStyles.stripPopover}`} role="menu">
            {levelChoices.map((opt) => (
              <button
                key={opt.level}
                type="button"
                role="menuitem"
                className={`vl-rich-menu-item ${editStyles.stripMenuItem}${
                  focusedBlock.level === opt.level ? ` ${editStyles.stripMenuItemActive}` : ""
                }`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChangeLevel(focusedBlock.uid, opt.level);
                  setStyleMenuOpen(false);
                }}
              >
                <span>{opt.label}</span>
                {focusedBlock.level === opt.level && <Check size={12} />}
              </button>
            ))}
          </div>
        )}
      </div>

      <span className="mde-fmt-sep" />

      <button
        type="button"
        data-tool-id="add-para"
        className="mde-fmt-btn vl-fmt-pill"
        disabled={saving}
        title={t("sf.officeEdit.docx.addPara")}
        aria-label={t("sf.officeEdit.docx.addPara")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onInsertPara}
      >
        <Plus size={13} />
        <span>{t("sf.officeEdit.docx.addPara")}</span>
      </button>
      <button
        type="button"
        data-tool-id="add-heading"
        className="mde-fmt-btn vl-fmt-pill"
        disabled={saving}
        title={t("sf.officeEdit.docx.addHeading")}
        aria-label={t("sf.officeEdit.docx.addHeading")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onInsertHeading}
      >
        <Heading size={13} />
        <span>{t("sf.officeEdit.docx.addHeading")}</span>
      </button>
    </EditorToolStrip>
  );
}
