import type React from "react";
import { createPortal } from "react-dom";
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
import { MD_FONT_SIZES, MD_HIGHLIGHT_COLORS, MD_TEXT_COLORS } from "./RichFormatting.js";
import {
  ALIGN_OPTIONS,
  PARAGRAPH_OPTIONS,
  RICH_TOOL_PRIORITY,
  type OpenDropdown,
  type SelectionFormatFlags,
} from "./RichMarkdownConfig.js";
import { EditorToolStrip } from "../EditorTools.js";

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
  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();

  return (
    <>
      {/* Top Rich Formatting Bar */}
      {toolbarHost &&
        createPortal(
          <EditorToolStrip
            className="vl-rich-toolbar"
            label="更多文字格式"
            priority={RICH_TOOL_PRIORITY}
            labeledThreshold={560}
          >
            <button
              type="button"
              data-tool-id="undo"
              className="mde-fmt-btn"
              title="撤销 (Cmd+Z)"
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("undo")}
            >
              <Undo2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="redo"
              className="mde-fmt-btn"
              title="重做 (Cmd+Shift+Z)"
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
                title="段落样式"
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
                      <span>{opt.label}</span>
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
                title="字号"
                onMouseDown={preventFocusLoss}
                onClick={() => setOpenMenu((m) => (m === "size" ? null : "size"))}
              >
                <Type size={12} />
                <span>{currentSize ? `${currentSize}` : "字号"}</span>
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
                    <span>默认字号</span>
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
              title="加粗 (Cmd+B)"
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("bold")}
            >
              <Bold size={13} />
            </button>
            <button
              type="button"
              data-tool-id="italic"
              className={`mde-fmt-btn ${formats.italic ? "active" : ""}`}
              title="斜体 (Cmd+I)"
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("italic")}
            >
              <Italic size={13} />
            </button>
            <button
              type="button"
              data-tool-id="underline"
              className={`mde-fmt-btn ${formats.underline ? "active" : ""}`}
              title="下划线 (Cmd+U)"
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("underline")}
            >
              <Underline size={13} />
            </button>
            <button
              type="button"
              data-tool-id="strikethrough"
              className={`mde-fmt-btn ${formats.strikethrough ? "active" : ""}`}
              title="删除线"
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand("strikethrough")}
            >
              <Strikethrough size={13} />
            </button>
            <button
              type="button"
              data-tool-id="code"
              className={`mde-fmt-btn ${formats.code ? "active" : ""}`}
              title="行内代码"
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
                title="文字颜色"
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
                    <span>默认颜色</span>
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
                      <span>{c.name}</span>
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
                title="文字高亮"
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
                    <span>无高亮</span>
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
                      <span>{c.name}高亮</span>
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
                title="对齐方式"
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
                        <span>{a.label}</span>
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
              title="无序列表"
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
              title="有序列表"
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
              title="任务清单"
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
              title="插入链接"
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
                title="插入附件 / 参考文件（项目内分类搜索或系统文件浏览）"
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
                title="插入图片（支持本地文件或项目相对路径）"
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
              title="插入表格"
              onMouseDown={preventFocusLoss}
              onClick={() => insertTable({ rows: 2, columns: 2 })}
            >
              <Table2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="codeblock"
              className="mde-fmt-btn"
              title="插入代码块"
              onMouseDown={preventFocusLoss}
              onClick={() => insertCodeBlock({ language: "text" })}
            >
              <Code2 size={13} />
            </button>
            <button
              type="button"
              data-tool-id="hr"
              className="mde-fmt-btn"
              title="插入分隔线"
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
              title={
                painting ? "格式刷已就绪：拖选目标文字即可应用（Esc 退出）" : "格式刷（先选中样本文字再点击）"
              }
              onMouseDown={preventFocusLoss}
              onClick={() => applyCommand(painting ? "cancel-paint" : "paint")}
            >
              <PaintRoller size={13} />
            </button>
            <button
              type="button"
              data-tool-id="clear"
              className="mde-fmt-btn"
              title="清除所选文字格式"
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
          格式刷已激活 · 拖选文字应用
          <button
            type="button"
            className="icon-btn-sm"
            onClick={() => applyCommand("cancel-paint")}
            title="取消格式刷"
          >
            <X size={11} />
          </button>
        </div>
      )}
    </>
  );
}
