import { ArrowDown, ArrowUp, Check, GripVertical, Plus, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { isWordBlockDirty, type WordDraftBlock, type WordHeadingLevel } from "./WordEditHelpers.js";

function AutoHeightWordTextarea({
  className,
  value,
  placeholder,
  onFocus,
  onChange,
}: {
  className: string;
  value: string;
  placeholder: string;
  onFocus: () => void;
  onChange: (next: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  const syncHeight = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  };

  useLayoutEffect(() => {
    syncHeight();
  }, [value, className]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncHeight());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <textarea
      ref={ref}
      className={className}
      rows={1}
      value={value}
      placeholder={placeholder}
      onFocus={onFocus}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export interface WordBlockEditorProps {
  blocks: WordDraftBlock[];
  focusedBlockUid: string | null;
  activeSearchBlockUid?: string | null;
  onFocusBlock: (uid: string) => void;
  onUpdateText: (uid: string, text: string) => void;
  onChangeLevel: (uid: string, level: WordHeadingLevel) => void;
  onUpdateTableCell: (uid: string, rowIdx: number, colIdx: number, value: string) => void;
  onInsertTableRow?: (uid: string, afterRowIdx?: number) => void;
  onDeleteTableRow?: (uid: string, rowIdx: number) => void;
  onMoveParagraph?: (uid: string, direction: "up" | "down") => void;
  onInsertAfter: (afterIdx: number | null, level?: WordHeadingLevel) => void;
  onDeleteBlock: (uid: string) => void;
}

export function WordBlockEditor({
  blocks,
  focusedBlockUid,
  activeSearchBlockUid = null,
  onFocusBlock,
  onUpdateText,
  onChangeLevel,
  onUpdateTableCell,
  onInsertTableRow,
  onDeleteTableRow,
  onMoveParagraph,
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
        const isSearchHit = activeSearchBlockUid === block.uid;
        const menuOpen = openMenuUid === block.uid;
        const canMove = block.type !== "table" && block.type !== "list" && Boolean(onMoveParagraph);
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
            }${isSearchHit ? ` ${editStyles.wordBlockSearchHit}` : ""}`}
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
                {canMove && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bIdx === 0}
                      className={editStyles.stripMenuItem}
                      onClick={() => {
                        onMoveParagraph?.(block.uid, "up");
                        setOpenMenuUid(null);
                      }}
                    >
                      <span>{t("sf.officeEdit.docx.moveUp")}</span>
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bIdx >= blocks.length - 1}
                      className={editStyles.stripMenuItem}
                      onClick={() => {
                        onMoveParagraph?.(block.uid, "down");
                        setOpenMenuUid(null);
                      }}
                    >
                      <span>{t("sf.officeEdit.docx.moveDown")}</span>
                      <ArrowDown size={12} />
                    </button>
                  </>
                )}
                {block.type === "table" && onInsertTableRow && (
                  <button
                    type="button"
                    role="menuitem"
                    className={editStyles.stripMenuItem}
                    onClick={() => {
                      onInsertTableRow(block.uid);
                      setOpenMenuUid(null);
                    }}
                  >
                    <span>{t("sf.officeEdit.docx.appendTableRow")}</span>
                    <Plus size={12} />
                  </button>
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
              <div className={`md-table-wrap ${editStyles.wordTableWrap}`}>
                <table className={`md-table ${editStyles.wordEditTable}`}>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => {
                          const CellTag = ri === 0 ? "th" : "td";
                          return (
                            <CellTag key={ci}>
                              <input
                                type="text"
                                size={1}
                                className={editStyles.wordTableInput}
                                value={cell}
                                onFocus={() => onFocusBlock(block.uid)}
                                onChange={(e) => onUpdateTableCell(block.uid, ri, ci, e.target.value)}
                              />
                            </CellTag>
                          );
                        })}
                        {(onInsertTableRow || onDeleteTableRow) && (
                          <td className={editStyles.wordTableRowOpsCell}>
                            <div className={editStyles.wordTableRowOps}>
                              {onInsertTableRow && (
                                <button
                                  type="button"
                                  className={editStyles.wordTableRowOpBtn}
                                  title={t("sf.officeEdit.docx.insertTableRowBelow")}
                                  aria-label={t("sf.officeEdit.docx.insertTableRowBelow")}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => onInsertTableRow(block.uid, ri)}
                                >
                                  <Plus size={11} />
                                </button>
                              )}
                              {onDeleteTableRow && (
                                <button
                                  type="button"
                                  className={`${editStyles.wordTableRowOpBtn} ${editStyles.wordTableRowOpBtnDanger}`}
                                  disabled={(block.rows?.length ?? 0) <= 1}
                                  title={t("sf.officeEdit.docx.deleteTableRow")}
                                  aria-label={t("sf.officeEdit.docx.deleteTableRow")}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => onDeleteTableRow(block.uid, ri)}
                                >
                                  <Trash2 size={11} />
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <AutoHeightWordTextarea
                className={`${editStyles.wordSeamlessTextarea}${levelClass}`}
                value={block.text}
                placeholder={
                  block.type === "list"
                    ? t("sf.officeEdit.docx.listPlaceholder")
                    : t("sf.officeEdit.docx.paraPlaceholder")
                }
                onFocus={() => onFocusBlock(block.uid)}
                onChange={(next) => onUpdateText(block.uid, next)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
