import type React from "react";
import { createPortal } from "react-dom";
import {
  AlignLeft,
  Bold,
  ChevronDown,
  Code,
  Ellipsis,
  Eraser,
  Heading,
  Highlighter,
  Inbox,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  MessageCircle,
  PaintRoller,
  Palette,
  Plus,
  Sparkles,
  Strikethrough,
  Type,
  Underline,
} from "lucide-react";
import { MD_FONT_SIZES, MD_HIGHLIGHT_COLORS, MD_TEXT_COLORS } from "./RichFormatting.js";
import {
  ALIGN_OPTIONS,
  PARAGRAPH_OPTIONS,
  SLASH_INSERT_OPTIONS,
  type EmptyLineCaret,
  type FloatDropdown,
  type SelectionFormatFlags,
  type SelectionSnapshot,
} from "./RichMarkdownConfig.js";
import { captureSelectedTextAsTodo, captureSelectedTextToLoom } from "./MarkdownEditorHelpers.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import { InlineAiRewritePopover } from "../InlineAiRewritePopover.js";

export interface RichMarkdownSelectionOverlayProps {
  isolateResources?: boolean;
  documentTitle: string;
  emptyCaret: EmptyLineCaret | null;
  slashPoint: { x: number; y: number } | null;
  setSlashPoint: (pt: { x: number; y: number } | null) => void;
  selectionSnap: SelectionSnapshot | null;
  setSelectionSnap: (snap: SelectionSnapshot | null) => void;
  rewriteMode: boolean;
  setRewriteMode: (value: boolean) => void;
  floatStyle?: React.CSSProperties;
  floatBarRef: React.RefObject<HTMLDivElement | null>;
  selectionLayout: "wide" | "compact" | "narrow";
  floatMenu: FloatDropdown;
  setFloatMenu: React.Dispatch<React.SetStateAction<FloatDropdown>>;
  inTable: boolean;
  currentParagraphId: string;
  currentParagraphLabel: string;
  currentSize: string;
  formats: SelectionFormatFlags;
  activeColor?: (typeof MD_TEXT_COLORS)[number];
  activeHighlight?: (typeof MD_HIGHLIGHT_COLORS)[number];
  submittedAnchor: { left: number; top: number } | null;
  setSubmittedAnchor: (anchor: { left: number; top: number } | null) => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onBrowseAiChanges?: () => void;
  onOpenInlineAiReply?: () => void;
  onAskHere?: (selectedText: string) => void;
  hasAskAiForSelection: boolean;
  applyCommand: (cmd: string) => void;
  openLinkDialog: () => void;
  runSlashInsert: (id: string) => void;
  onInlineRewriteSubmit: (instruction: string) => void;
  onFloatKeyNav: (e: React.KeyboardEvent<HTMLDivElement>) => void;
}

export function RichMarkdownSelectionOverlay({
  isolateResources,
  documentTitle,
  emptyCaret,
  slashPoint,
  setSlashPoint,
  selectionSnap,
  setSelectionSnap,
  rewriteMode,
  setRewriteMode,
  floatStyle,
  floatBarRef,
  selectionLayout,
  floatMenu,
  setFloatMenu,
  inTable,
  currentParagraphId,
  currentParagraphLabel,
  currentSize,
  formats,
  activeColor,
  activeHighlight,
  submittedAnchor,
  setSubmittedAnchor,
  inlineAiStatus,
  onBrowseAiChanges,
  onOpenInlineAiReply,
  onAskHere,
  hasAskAiForSelection,
  applyCommand,
  openLinkDialog,
  runSlashInsert,
  onInlineRewriteSubmit,
  onFloatKeyNav,
}: RichMarkdownSelectionOverlayProps) {
  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();
  const isWideFloat = selectionLayout === "wide";
  const isNarrowFloat = selectionLayout === "narrow";

  return (
    <>
      {/* Empty-line Left '+' Quick Insert Handle */}
      {emptyCaret &&
        !slashPoint &&
        createPortal(
          <button
            type="button"
            className="vl-empty-plus-btn"
            style={{ position: "fixed", left: emptyCaret.x, top: emptyCaret.y, zIndex: 1180 }}
            title="在此插入块（或按 /）"
            aria-label="在此插入"
            onMouseDown={preventFocusLoss}
            onClick={() => setSlashPoint({ x: emptyCaret.menuX, y: emptyCaret.menuY })}
          >
            <Plus size={13} />
          </button>,
          document.body
        )}

      {/* Floating Selection Toolbar or Anchored Inline AI Rewrite Popover (EverCalc final parity) */}
      {selectionSnap &&
        floatStyle &&
        (rewriteMode
          ? createPortal(
              <InlineAiRewritePopover
                label="AI 改写选区"
                source={`${documentTitle || "未命名文档"} · 当前编辑草稿`}
                scope="改写范围 · 所选文字"
                excerpt={selectionSnap.text}
                style={floatStyle}
                onSubmit={onInlineRewriteSubmit}
                onDismiss={() => {
                  setRewriteMode(false);
                  selectionSnap.editable.focus({ preventScroll: true });
                }}
              />,
              document.body
            )
          : createPortal(
              <div
                ref={floatBarRef}
                className="vl-selection-float"
                data-layout={selectionLayout}
                style={floatStyle}
                role="toolbar"
                aria-label="选区格式与 AI 改写"
                aria-keyshortcuts="Alt+F10"
                onKeyDown={onFloatKeyNav}
              >
                <div className="vl-selection-row">
                  {!isNarrowFloat && (
                    <>
                      <div className="vl-selection-group" role="group" aria-label="段落样式和字号">
                        <div className="vl-rich-menu-wrap">
                          <button
                            type="button"
                            className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "paragraph" ? " active" : ""}`}
                            disabled={inTable}
                            title="段落样式"
                            aria-label="段落样式"
                            onMouseDown={preventFocusLoss}
                            onClick={() => setFloatMenu((m) => (m === "paragraph" ? null : "paragraph"))}
                          >
                            {isWideFloat ? (
                              <>
                                <span>{currentParagraphLabel}</span>
                                <ChevronDown size={11} />
                              </>
                            ) : (
                              <Heading size={15} />
                            )}
                          </button>
                          {floatMenu === "paragraph" && (
                            <div className="vl-rich-popover">
                              {PARAGRAPH_OPTIONS.map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  className={`vl-rich-menu-item ${currentParagraphId === opt.id ? "active" : ""}`}
                                  onMouseDown={preventFocusLoss}
                                  onClick={() => {
                                    applyCommand(opt.id);
                                    setFloatMenu(null);
                                  }}
                                >
                                  <span>{opt.label}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="vl-rich-menu-wrap">
                          <button
                            type="button"
                            className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "size" ? " active" : ""}`}
                            title="字号"
                            aria-label="字号"
                            onMouseDown={preventFocusLoss}
                            onClick={() => setFloatMenu((m) => (m === "size" ? null : "size"))}
                          >
                            {isWideFloat ? (
                              <>
                                <span>{currentSize || "字号"}</span>
                                <ChevronDown size={11} />
                              </>
                            ) : (
                              <Type size={15} />
                            )}
                          </button>
                          {floatMenu === "size" && (
                            <div className="vl-rich-popover">
                              <button
                                type="button"
                                className={`vl-rich-menu-item ${!currentSize ? "active" : ""}`}
                                onMouseDown={preventFocusLoss}
                                onClick={() => {
                                  applyCommand("size-default");
                                  setFloatMenu(null);
                                }}
                              >
                                <span>默认字号</span>
                              </button>
                              {MD_FONT_SIZES.map((sz) => (
                                <button
                                  key={sz}
                                  type="button"
                                  className={`vl-rich-menu-item ${currentSize === String(sz) ? "active" : ""}`}
                                  onMouseDown={preventFocusLoss}
                                  onClick={() => {
                                    applyCommand(`size-${sz}`);
                                    setFloatMenu(null);
                                  }}
                                >
                                  <span>{sz} px</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                      <span className="vl-selection-divider" aria-hidden="true" />
                    </>
                  )}

                  <div className="vl-selection-group" role="group" aria-label="文字格式">
                    <button
                      type="button"
                      className={`vl-selection-btn ${formats.bold ? "active" : ""}`}
                      title="加粗"
                      aria-label="加粗"
                      aria-pressed={formats.bold}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("bold")}
                    >
                      <Bold size={15} />
                    </button>
                    <button
                      type="button"
                      className={`vl-selection-btn ${formats.italic ? "active" : ""}`}
                      title="斜体"
                      aria-label="斜体"
                      aria-pressed={formats.italic}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("italic")}
                    >
                      <Italic size={15} />
                    </button>
                    {!isNarrowFloat && (
                      <button
                        type="button"
                        className={`vl-selection-btn ${formats.strikethrough ? "active" : ""}`}
                        title="删除线"
                        aria-label="删除线"
                        aria-pressed={formats.strikethrough}
                        onMouseDown={preventFocusLoss}
                        onClick={() => applyCommand("strikethrough")}
                      >
                        <Strikethrough size={15} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`vl-selection-btn ${formats.underline ? "active" : ""}`}
                      title="下划线"
                      aria-label="下划线"
                      aria-pressed={formats.underline}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("underline")}
                    >
                      <Underline size={15} />
                    </button>
                    <button
                      type="button"
                      className="vl-selection-btn"
                      title="插入链接"
                      aria-label="插入链接"
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        setSelectionSnap(null);
                        openLinkDialog();
                      }}
                    >
                      <Link2 size={15} />
                    </button>
                  </div>

                  <span className="vl-selection-divider" aria-hidden="true" />

                  <div className="vl-selection-group" role="group" aria-label="颜色与对齐">
                    {!isNarrowFloat && (
                      <div className="vl-rich-menu-wrap">
                        <button
                          type="button"
                          className={`vl-selection-btn${floatMenu === "color" ? " active" : ""}`}
                          title="文字颜色"
                          aria-label="文字颜色"
                          onMouseDown={preventFocusLoss}
                          onClick={() => setFloatMenu((m) => (m === "color" ? null : "color"))}
                        >
                          <Palette size={15} style={activeColor ? { color: activeColor.value } : undefined} />
                        </button>
                        {floatMenu === "color" && (
                          <div className="vl-rich-popover">
                            <button
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                applyCommand("color-default");
                                setFloatMenu(null);
                              }}
                            >
                              <Eraser size={12} />
                              <span>默认</span>
                            </button>
                            {MD_TEXT_COLORS.map((c) => (
                              <button
                                key={c.id}
                                type="button"
                                className="vl-rich-menu-item"
                                onMouseDown={preventFocusLoss}
                                onClick={() => {
                                  applyCommand(`color-${c.id}`);
                                  setFloatMenu(null);
                                }}
                              >
                                <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                                <span>{c.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="vl-rich-menu-wrap">
                      <button
                        type="button"
                        className={`vl-selection-btn ${activeHighlight || floatMenu === "highlight" ? "active" : ""}`}
                        title="文字高亮"
                        aria-label="文字高亮"
                        onMouseDown={preventFocusLoss}
                        onClick={() => setFloatMenu((m) => (m === "highlight" ? null : "highlight"))}
                      >
                        <span
                          className="vl-selection-marker-chip"
                          style={activeHighlight ? { backgroundColor: activeHighlight.value } : undefined}
                        >
                          <Highlighter size={14} />
                        </span>
                      </button>
                      {floatMenu === "highlight" && (
                        <div className="vl-rich-popover">
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("marker-none");
                              setFloatMenu(null);
                            }}
                          >
                            <Eraser size={12} />
                            <span>无高亮</span>
                          </button>
                          {MD_HIGHLIGHT_COLORS.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                applyCommand(`marker-${c.id}`);
                                setFloatMenu(null);
                              }}
                            >
                              <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                              <span>{c.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {!isNarrowFloat && (
                      <div className="vl-rich-menu-wrap">
                        <button
                          type="button"
                          className={`vl-selection-btn${floatMenu === "align" ? " active" : ""}`}
                          disabled={inTable}
                          title="对齐方式"
                          aria-label="对齐方式"
                          onMouseDown={preventFocusLoss}
                          onClick={() => setFloatMenu((m) => (m === "align" ? null : "align"))}
                        >
                          <AlignLeft size={15} />
                        </button>
                        {floatMenu === "align" && (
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
                                    setFloatMenu(null);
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
                    )}
                  </div>

                  <span className="vl-selection-divider" aria-hidden="true" />

                  <div className="vl-selection-group" role="group" aria-label="更多与 AI">
                    <div className="vl-rich-menu-wrap">
                      <button
                        type="button"
                        className={`vl-selection-btn${floatMenu === "more" ? " active" : ""}`}
                        title="更多选区操作"
                        aria-label="更多选区操作"
                        onMouseDown={preventFocusLoss}
                        onClick={() => setFloatMenu((m) => (m === "more" ? null : "more"))}
                      >
                        <Ellipsis size={15} />
                      </button>
                      {floatMenu === "more" && (
                        <div className="vl-rich-popover is-align-end">
                          {isNarrowFloat && (
                            <button
                              type="button"
                              className={`vl-rich-menu-item ${formats.strikethrough ? "active" : ""}`}
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                applyCommand("strikethrough");
                                setFloatMenu(null);
                              }}
                            >
                              <Strikethrough size={13} />
                              <span>删除线</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className={`vl-rich-menu-item ${formats.code ? "active" : ""}`}
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("code");
                              setFloatMenu(null);
                            }}
                          >
                            <Code size={13} />
                            <span>行内代码</span>
                          </button>
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            disabled={inTable}
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("list-bullet");
                              setFloatMenu(null);
                            }}
                          >
                            <List size={13} />
                            <span>无序列表</span>
                          </button>
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            disabled={inTable}
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("list-number");
                              setFloatMenu(null);
                            }}
                          >
                            <ListOrdered size={13} />
                            <span>有序列表</span>
                          </button>
                          <div className="vl-rich-menu-sep" />
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("paint");
                              setFloatMenu(null);
                            }}
                          >
                            <PaintRoller size={13} />
                            <span>格式刷</span>
                          </button>
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("clear");
                              setFloatMenu(null);
                            }}
                          >
                            <Eraser size={13} />
                            <span>清除格式</span>
                          </button>
                          <div className="vl-rich-menu-sep" />
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              const t = selectionSnap.text;
                              setFloatMenu(null);
                              void captureSelectedTextAsTodo(t, documentTitle);
                            }}
                          >
                            <ListTodo size={13} />
                            <span>存为待办</span>
                          </button>
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              const t = selectionSnap.text;
                              setFloatMenu(null);
                              void captureSelectedTextToLoom(t, documentTitle);
                            }}
                          >
                            <Inbox size={13} />
                            <span>投入脉络</span>
                          </button>
                          {onAskHere && (
                            <button
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                const t = selectionSnap.text;
                                setFloatMenu(null);
                                onAskHere(t);
                              }}
                            >
                              <MessageCircle size={13} />
                              <span>在此询问</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {hasAskAiForSelection && (
                      <button
                        type="button"
                        className={isNarrowFloat ? "vl-selection-btn" : "vl-selection-ai-btn"}
                        title="AI 改写选区"
                        aria-label="AI 改写选区"
                        onMouseDown={preventFocusLoss}
                        onClick={() => {
                          setFloatMenu(null);
                          setRewriteMode(true);
                        }}
                      >
                        <Sparkles size={14} />
                        {!isNarrowFloat && <span>AI 改写</span>}
                      </button>
                    )}
                  </div>
                </div>
              </div>,
              document.body
            ))}

      {/* In-Place Selection AI Modification Status Capsule (EverCalc PR #279 faa7b0aa1) */}
      {submittedAnchor &&
        inlineAiStatus &&
        !selectionSnap &&
        createPortal(
          <div
            className="vl-doc-ai-local-anchor"
            style={{
              position: "fixed",
              left: submittedAnchor.left,
              top: submittedAnchor.top,
              zIndex: 1190,
            }}
          >
            <DocumentAiStatusCapsule
              status={inlineAiStatus}
              local
              onBrowseChanges={() => {
                setSubmittedAnchor(null);
                onBrowseAiChanges?.();
              }}
              onOpenReply={() => {
                onOpenInlineAiReply?.();
              }}
            />
          </div>,
          document.body
        )}

      {/* Empty-line '/' or '+' Quick Insert Popover */}
      {slashPoint &&
        createPortal(
          <div
            className="vl-rich-popover"
            data-vl-slash-menu="true"
            style={{ position: "fixed", left: slashPoint.x, top: slashPoint.y, zIndex: 1210 }}
          >
            <div className="vl-rich-menu-head">快速插入块</div>
            {SLASH_INSERT_OPTIONS.map((item) => {
              if (isolateResources && (item.id === "attachment" || item.id === "image")) return null;
              const IconComp = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="vl-rich-menu-item"
                  disabled={item.id === "table" && inTable}
                  onMouseDown={preventFocusLoss}
                  onClick={() => runSlashInsert(item.id)}
                >
                  <IconComp size={13} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
