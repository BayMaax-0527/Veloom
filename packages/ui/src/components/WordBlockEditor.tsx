import { Check, GripVertical, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { isWordBlockDirty, type WordDraftBlock, type WordHeadingLevel } from "./WordEditHelpers.js";

export interface WordBlockEditorProps {
  blocks: WordDraftBlock[];
  focusedBlockUid: string | null;
  onFocusBlock: (uid: string) => void;
  onUpdateText: (uid: string, text: string) => void;
  onChangeLevel: (uid: string, level: WordHeadingLevel) => void;
  onUpdateTableCell: (uid: string, rowIdx: number, colIdx: number, value: string) => void;
  onInsertAfter: (afterIdx: number | null, level?: WordHeadingLevel) => void;
  onDeleteBlock: (uid: string) => void;
}

/**
 * Seamless 780px Word inline block editor aligned 1:1 with Veloom's Markdown WYSIWYG stream:
 * - Zero card frames or permanent per-paragraph toolbars
 * - Left-margin `⋮⋮` block handle (BlockActionsOverlay pattern) for turn-into / insert / delete
 * - Subtle 2px left accent bar on dirty blocks
 */
export function WordBlockEditor({
  blocks,
  focusedBlockUid,
  onFocusBlock,
  onUpdateText,
  onChangeLevel,
  onUpdateTableCell,
  onInsertAfter,
  onDeleteBlock,
}: WordBlockEditorProps) {
  const { t } = useT();
  const [openMenuUid, setOpenMenuUid] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenuUid) return;
    const onPointerDown = (e: PointerEvent) => {
      if (hostRef.current && e.target instanceof Node) {
        const openMenu = hostRef.current.querySelector("[data-word-grip-menu='true']");
        const openBtn = hostRef.current.querySelector(`[data-word-grip-btn='${openMenuUid}']`);
        if (openMenu?.contains(e.target) || openBtn?.contains(e.target)) return;
      }
      setOpenMenuUid(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuUid(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuUid]);

  if (blocks.length === 0) {
    return <div className="space-empty">{t("sf.officeEdit.docx.emptyHint")}</div>;
  }

  const levelChoices: Array<{ level: WordHeadingLevel; label: string }> = [
    { level: 0, label: t("sf.officeEdit.docx.levelBody") },
    { level: 1, label: t("sf.officeEdit.docx.levelH1") },
    { level: 2, label: t("sf.officeEdit.docx.levelH2") },
    { level: 3, label: t("sf.officeEdit.docx.levelH3") },
  ];

  return (
    <div ref={hostRef}>
      {blocks.map((block, bIdx) => {
        const dirty = isWordBlockDirty(block);
        const focused = focusedBlockUid === block.uid;
        const menuOpen = openMenuUid === block.uid;
        const levelClass =
          block.level === 1
            ? ` ${editStyles.wordSeamlessH1}`
            : block.level === 2
              ? ` ${editStyles.wordSeamlessH2}`
              : block.level === 3
                ? ` ${editStyles.wordSeamlessH3}`
                : "";

        return (
          <div
            key={block.uid}
            data-word-draft-uid={block.uid}
            className={`${editStyles.wordBlockRow}${focused ? ` ${editStyles.wordBlockRowFocused}` : ""}${
              dirty ? ` ${editStyles.wordBlockDirty}` : ""
            }`}
          >
            <button
              type="button"
              data-word-grip-btn={block.uid}
              className={`${editStyles.wordGripBtn}${menuOpen ? ` ${editStyles.wordGripBtnOpen}` : ""}`}
              title={t("sf.officeEdit.docx.blockActions")}
              aria-label={t("sf.officeEdit.docx.blockActions")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onFocusBlock(block.uid);
                setOpenMenuUid((cur) => (cur === block.uid ? null : block.uid));
              }}
            >
              <GripVertical size={13} />
            </button>

            {menuOpen && (
              <div
                data-word-grip-menu="true"
                className={editStyles.wordGripMenu}
                role="menu"
                aria-label={t("sf.officeEdit.docx.blockActions")}
              >
                {block.type !== "table" && block.type !== "list" && (
                  <>
                    <div className={editStyles.stripMenuHeading}>{t("sf.officeEdit.docx.convertTo")}</div>
                    {levelChoices.map((opt) => (
                      <button
                        key={opt.level}
                        type="button"
                        role="menuitem"
                        className={`${editStyles.stripMenuItem}${
                          block.level === opt.level ? ` ${editStyles.stripMenuItemActive}` : ""
                        }`}
                        onClick={() => {
                          onChangeLevel(block.uid, opt.level);
                          setOpenMenuUid(null);
                        }}
                      >
                        <span>{opt.label}</span>
                        {block.level === opt.level && <Check size={12} />}
                      </button>
                    ))}
                    <div className={editStyles.stripMenuDivider} role="separator" />
                  </>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className={editStyles.stripMenuItem}
                  onClick={() => {
                    onInsertAfter(bIdx, 0);
                    setOpenMenuUid(null);
                  }}
                >
                  <span>{t("sf.officeEdit.docx.insertBelow")}</span>
                  <Plus size={12} />
                </button>
                {block.type !== "table" && (
                  <button
                    type="button"
                    role="menuitem"
                    className={`${editStyles.stripMenuItem} ${editStyles.stripMenuItemDanger}`}
                    onClick={() => {
                      onDeleteBlock(block.uid);
                      setOpenMenuUid(null);
                    }}
                  >
                    <span>{t("sf.officeEdit.docx.deleteBlock")}</span>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            )}

            {block.type === "table" && block.rows ? (
              <div className="md-table-wrap" style={{ margin: 0 }}>
                <table className="md-table">
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => {
                          const CellTag = ri === 0 ? "th" : "td";
                          return (
                            <CellTag key={ci}>
                              <input
                                type="text"
                                className={editStyles.wordTableInput}
                                value={cell}
                                onFocus={() => onFocusBlock(block.uid)}
                                onChange={(e) => onUpdateTableCell(block.uid, ri, ci, e.target.value)}
                              />
                            </CellTag>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <textarea
                className={`${editStyles.wordSeamlessTextarea}${levelClass}`}
                rows={Math.max(
                  1,
                  Math.min(12, block.text.split("\n").length + (block.type === "list" ? 1 : 0))
                )}
                value={block.text}
                placeholder={
                  block.type === "list"
                    ? t("sf.officeEdit.docx.listPlaceholder")
                    : t("sf.officeEdit.docx.paraPlaceholder")
                }
                onFocus={() => onFocusBlock(block.uid)}
                onChange={(e) => onUpdateText(block.uid, e.target.value)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
