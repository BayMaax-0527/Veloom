import {
  AlignLeft,
  Bold,
  Check,
  CheckSquare,
  ChevronDown,
  Code,
  Code2,
  Eraser,
  Heading,
  Highlighter,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  PaintRoller,
  Palette,
  Paperclip,
  Redo2,
  Strikethrough,
  Table2,
  Type,
  Underline,
  Undo2,
  X,
} from "lucide-react";
import type React from "react";
import { createPortal } from "react-dom";
import { useT } from "../../app/UseLocale.js";
import { EditorToolStrip } from "../EditorTools.js";
import { MD_FONT_SIZES, MD_HIGHLIGHT_COLORS, MD_TEXT_COLORS } from "./RichFormattingPure.js";
import {
  ALIGN_OPTIONS,
  type OpenDropdown,
  PARAGRAPH_OPTIONS,
  RICH_TOOL_PRIORITY,
  type SelectionFormatFlags,
} from "./RichMarkdownConfig.js";

export interface RichMarkdownTopToolbarProps {
  toolbarHost: HTMLDivElement | null;
  openMenu: OpenDropdown;
  setOpenMenu: React.Dispatch<React.SetStateAction<OpenDropdown>>;
  inTable: boolean;
  currentParagraphId: string;
  currentParagraphLabel: string;
  currentSize: string;
  formats: SelectionFormatFlags;
  activeColor?: (typeof MD_TEXT_COLORS)[number];
  activeHighlight?: (typeof MD_HIGHLIGHT_COLORS)[number];
  listType: string;
  painting: boolean;
  onOpenAttachmentPicker?: () => void;
  applyCommand: (cmd: string) => void;
  openLinkDialog: () => void;
  openImageDialog?: () => void;
  insertTable: (payload: { rows: number; columns: number }) => void;
  insertCodeBlock: (payload: { language: string }) => void;
  insertHr: () => void;
}

export function RichMarkdownTopToolbar({
  toolbarHost,
  openMenu,
  setOpenMenu,
  inTable,
  currentParagraphId,
  currentParagraphLabel,
  currentSize,
  formats,
  activeColor,
  activeHighlight,
  listType,
  painting,
  onOpenAttachmentPicker,
  applyCommand,
  openLinkDialog,
  openImageDialog,
  insertTable,
  insertCodeBlock,
  insertHr,
}: RichMarkdownTopToolbarProps) {
  const { t } = useT();
  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();

  return (
    <>
      {/* Top Rich Formatting Bar */}
      {toolbarHost &&
        createPortal(
          <EditorToolStrip
            className="vl-rich-toolbar"
            label={t("mr.rich.moreFormat")}
            priority={RICH_TOOL_PRIORITY}
            labeledThreshold={560}
          >
            <button
              type="button"
              data-tool-id="undo"
              className="mde-fmt-btn"
              title={t("mr.format.undoShortcut")}
              aria-label={t("mr.format.undoShortcut")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("undo")}
            >
              <Undo2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="redo"
              className="mde-fmt-btn"
              title={t("mr.format.redoShortcut")}
              aria-label={t("mr.format.redoShortcut")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("redo")}
            >
              <Redo2 size={13} />
            </button>

            <span className="mde-fmt-sep" />

            {/* Paragraph Style */}
            <div className="vl-rich-menu-wrap" data-tool-id="paragraph">
              <button
                type="button"
                className={`mde-fmt-btn vl-fmt-pill ${openMenu === "paragraph" ? "active" : ""}`}
                disabled={inTable}
                title={t("mr.format.paragraphStyle")}
                aria-label={t("mr.format.paragraphStyle")}
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "paragraph" ? null : "paragraph"))}
              >
                <Heading size={12} />
                <span>{currentParagraphLabel}</span>
                <ChevronDown size={11} />
              </button>
              {openMenu === "paragraph" && (
                <div className="vl-rich-popover">
                  {PARAGRAPH_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`vl-rich-menu-item ${currentParagraphId === opt.id ? "active" : ""}`}
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        applyCommand(opt.id);
                        setOpenMenu(null);
                      }}
                    >
                      <span>{t(opt.labelKey)}</span>
                      {currentParagraphId === opt.id && <Check size={12} />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Font Size */}
            <div className="vl-rich-menu-wrap" data-tool-id="size">
              <button
                type="button"
                className={`mde-fmt-btn vl-fmt-pill ${openMenu === "size" ? "active" : ""}`}
                title={t("mr.format.fontSize")}
                aria-label={t("mr.format.fontSize")}
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "size" ? null : "size"))}
              >
                <Type size={12} />
                <span>{currentSize ? `${currentSize}` : t("mr.format.fontSize")}</span>
                <ChevronDown size={11} />
              </button>
              {openMenu === "size" && (
                <div className="vl-rich-popover">
                  <button
                    type="button"
                    className={`vl-rich-menu-item ${!currentSize ? "active" : ""}`}
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      applyCommand("size-default");
                      setOpenMenu(null);
                    }}
                  >
                    <span>{t("mr.format.defaultFontSize")}</span>
                    {!currentSize && <Check size={12} />}
                  </button>
                  {MD_FONT_SIZES.map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`vl-rich-menu-item ${currentSize === String(sz) ? "active" : ""}`}
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        applyCommand(`size-${sz}`);
                        setOpenMenu(null);
                      }}
                    >
                      <span>{sz} px</span>
                      {currentSize === String(sz) && <Check size={12} />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="mde-fmt-sep" />

            {/* Inline Marks */}
            <button
              type="button"
              data-tool-id="bold"
              className={`mde-fmt-btn ${formats.bold ? "active" : ""}`}
              title={t("mr.format.boldShortcut")}
              aria-label={t("mr.format.boldShortcut")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("bold")}
            >
              <Bold size={13} />
            </button>
            <button
              type="button"
              data-tool-id="italic"
              className={`mde-fmt-btn ${formats.italic ? "active" : ""}`}
              title={t("mr.format.italicShortcut")}
              aria-label={t("mr.format.italicShortcut")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("italic")}
            >
              <Italic size={13} />
            </button>
            <button
              type="button"
              data-tool-id="underline"
              className={`mde-fmt-btn ${formats.underline ? "active" : ""}`}
              title={t("mr.format.underlineShortcut")}
              aria-label={t("mr.format.underlineShortcut")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("underline")}
            >
              <Underline size={13} />
            </button>
            <button
              type="button"
              data-tool-id="strikethrough"
              className={`mde-fmt-btn ${formats.strikethrough ? "active" : ""}`}
              title={t("mr.format.strikethrough")}
              aria-label={t("mr.format.strikethrough")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("strikethrough")}
            >
              <Strikethrough size={13} />
            </button>
            <button
              type="button"
              data-tool-id="code"
              className={`mde-fmt-btn ${formats.code ? "active" : ""}`}
              title={t("mr.format.inlineCode")}
              aria-label={t("mr.format.inlineCode")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("code")}
            >
              <Code size={13} />
            </button>

            {/* Text Color */}
            <div
              className="vl-rich-menu-wrap"
              data-tool-id="color"
              data-active={Boolean(activeColor) || undefined}
            >
              <button
                type="button"
                className={`mde-fmt-btn ${openMenu === "color" ? "active" : ""}`}
                title={t("mr.format.textColor")}
                aria-label={t("mr.format.textColor")}
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "color" ? null : "color"))}
              >
                <Palette size={13} style={activeColor ? { color: activeColor.value } : undefined} />
              </button>
              {openMenu === "color" && (
                <div className="vl-rich-popover">
                  <button
                    type="button"
                    className={`vl-rich-menu-item ${!activeColor ? "active" : ""}`}
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      applyCommand("color-default");
                      setOpenMenu(null);
                    }}
                  >
                    <Eraser size={12} />
                    <span>{t("mr.format.defaultColor")}</span>
                  </button>
                  {MD_TEXT_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`vl-rich-menu-item ${activeColor?.id === c.id ? "active" : ""}`}
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        applyCommand(`color-${c.id}`);
                        setOpenMenu(null);
                      }}
                    >
                      <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                      <span>{t(c.nameKey)}</span>
                      {activeColor?.id === c.id && <Check size={12} />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Highlight */}
            <div
              className="vl-rich-menu-wrap"
              data-tool-id="highlight"
              data-active={Boolean(activeHighlight) || undefined}
            >
              <button
                type="button"
                className={`mde-fmt-btn ${openMenu === "highlight" || activeHighlight ? "active" : ""}`}
                title={t("mr.format.highlight")}
                aria-label={t("mr.format.highlight")}
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "highlight" ? null : "highlight"))}
              >
                <Highlighter
                  size={13}
                  style={
                    activeHighlight
                      ? {
                          backgroundColor: activeHighlight.value,
                          color: "#292324",
                          borderRadius: 3,
                          padding: 1,
                        }
                      : undefined
                  }
                />
              </button>
              {openMenu === "highlight" && (
                <div className="vl-rich-popover">
                  <button
                    type="button"
                    className={`vl-rich-menu-item ${!activeHighlight ? "active" : ""}`}
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      applyCommand("marker-none");
                      setOpenMenu(null);
                    }}
                  >
                    <Eraser size={12} />
                    <span>{t("mr.format.noHighlight")}</span>
                  </button>
                  {MD_HIGHLIGHT_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`vl-rich-menu-item ${activeHighlight?.id === c.id ? "active" : ""}`}
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        applyCommand(`marker-${c.id}`);
                        setOpenMenu(null);
                      }}
                    >
                      <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                      <span>{t("mr.highlight.named", { color: t(c.nameKey) })}</span>
                      {activeHighlight?.id === c.id && <Check size={12} />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="mde-fmt-sep" />

            {/* Alignment */}
            <div className="vl-rich-menu-wrap" data-tool-id="align">
              <button
                type="button"
                className={`mde-fmt-btn ${openMenu === "align" ? "active" : ""}`}
                disabled={inTable}
                title={t("mr.align.label")}
                aria-label={t("mr.align.label")}
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "align" ? null : "align"))}
              >
                <AlignLeft size={13} />
              </button>
              {openMenu === "align" && (
                <div className="vl-rich-popover">
                  {ALIGN_OPTIONS.map((a) => {
                    const IconComp = a.icon;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className="vl-rich-menu-item"
                        onMouseDown={preventFocusLoss}
                        onClick={() => {
                          applyCommand(a.id);
                          setOpenMenu(null);
                        }}
                      >
                        <IconComp size={13} />
                        <span>{t(a.labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Lists */}
            <button
              type="button"
              data-tool-id="list-bullet"
              className={`mde-fmt-btn ${listType === "bullet" ? "active" : ""}`}
              disabled={inTable}
              title={t("mr.block.bulletList")}
              aria-label={t("mr.block.bulletList")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("list-bullet")}
            >
              <List size={13} />
            </button>
            <button
              type="button"
              data-tool-id="list-number"
              className={`mde-fmt-btn ${listType === "number" ? "active" : ""}`}
              disabled={inTable}
              title={t("mr.block.numberList")}
              aria-label={t("mr.block.numberList")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("list-number")}
            >
              <ListOrdered size={13} />
            </button>
            <button
              type="button"
              data-tool-id="list-check"
              className={`mde-fmt-btn ${listType === "check" ? "active" : ""}`}
              disabled={inTable}
              title={t("mr.block.taskList")}
              aria-label={t("mr.block.taskList")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("list-check")}
            >
              <CheckSquare size={13} />
            </button>

            <span className="mde-fmt-sep" />

            {/* Quick Inserts */}
            <button
              type="button"
              data-tool-id="link"
              className="mde-fmt-btn"
              title={t("mr.insert.link")}
              aria-label={t("mr.insert.link")}
              onMouseDown={preventFocusLoss}
              onClick={() => openLinkDialog()}
            >
              <Link2 size={13} />
            </button>
            {onOpenAttachmentPicker && (
              <button
                type="button"
                data-tool-id="attachment"
                className="mde-fmt-btn"
                title={t("mr.insert.attachmentHint")}
                aria-label={t("mr.insert.attachmentHint")}
                onMouseDown={preventFocusLoss}
                onClick={onOpenAttachmentPicker}
              >
                <Paperclip size={13} />
              </button>
            )}
            {openImageDialog && (
              <button
                type="button"
                data-tool-id="image"
                className="mde-fmt-btn"
                title={t("mr.insert.imageHint")}
                aria-label={t("mr.insert.imageHint")}
                onMouseDown={preventFocusLoss}
                onClick={() => openImageDialog()}
              >
                <ImagePlus size={13} />
              </button>
            )}
            <button
              type="button"
              data-tool-id="table"
              className="mde-fmt-btn"
              disabled={inTable}
              title={t("mr.insert.table")}
              aria-label={t("mr.insert.table")}
              onMouseDown={preventFocusLoss}
              onClick={() => insertTable({ rows: 2, columns: 2 })}
            >
              <Table2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="codeblock"
              className="mde-fmt-btn"
              title={t("mr.insert.codeBlock")}
              aria-label={t("mr.insert.codeBlock")}
              onMouseDown={preventFocusLoss}
              onClick={() => insertCodeBlock({ language: "text" })}
            >
              <Code2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="hr"
              className="mde-fmt-btn"
              title={t("mr.insert.divider")}
              aria-label={t("mr.insert.divider")}
              onMouseDown={preventFocusLoss}
              onClick={() => insertHr()}
            >
              <Minus size={13} />
            </button>

            <span className="mde-fmt-sep" />

            {/* Format Painter & Clear Format */}
            <button
              type="button"
              data-tool-id="paint"
              data-active={painting || undefined}
              className={`mde-fmt-btn ${painting ? "active" : ""}`}
              title={painting ? t("mr.rich.painterReady") : t("mr.rich.painterHint")}
              aria-label={painting ? t("mr.rich.painterReady") : t("mr.rich.painterHint")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand(painting ? "cancel-paint" : "paint")}
            >
              <PaintRoller size={13} />
            </button>
            <button
              type="button"
              data-tool-id="clear"
              className="mde-fmt-btn"
              title={t("mr.format.clearSelection")}
              aria-label={t("mr.format.clearSelection")}
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("clear")}
            >
              <Eraser size={13} />
            </button>
          </EditorToolStrip>,
          toolbarHost
        )}

      {painting && (
        <div className="vl-paint-pill">
          {t("mr.rich.painterActivePill")}
          <button
            type="button"
            className="icon-btn-sm"
            onClick={() => applyCommand("cancel-paint")}
            title={t("mr.rich.painterCancel")}
            aria-label={t("mr.rich.painterCancel")}
          >
            <X size={11} />
          </button>
        </div>
      )}
    </>
  );
}
