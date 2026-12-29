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
import { useT } from "../../app/UseLocale.js";
import { MD_FONT_SIZES, MD_HIGHLIGHT_COLORS, MD_TEXT_COLORS } from "./RichFormattingPure.js";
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
  const { t } = useT();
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
            title={t("mr.insert.hereHint")}
            aria-label={t("mr.insert.here")}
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
                label={t("mr.selection.aiRewriteSelection")}
                source={t("mr.selection.rewriteSource", { title: documentTitle || t("mr.doc.untitled") })}
                scope={t("mr.selection.rewriteScope")}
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
                aria-label={t("mr.selection.toolbarAria")}
                aria-keyshortcuts="Alt+F10"
                onKeyDown={onFloatKeyNav}
              >
                <div className="vl-selection-row">
                  {!isNarrowFloat && (
                    <>
                      <div
                        className="vl-selection-group"
                        role="group"
                        aria-label={t("mr.selection.groupParagraphSize")}
                      >
                        <div className="vl-rich-menu-wrap">
                          <button
                            type="button"
                            className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "paragraph" ? " active" : ""}`}
                            disabled={inTable}
                            title={t("mr.format.paragraphStyle")}
                            aria-label={t("mr.format.paragraphStyle")}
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
                                  <span>{t(opt.labelKey)}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="vl-rich-menu-wrap">
                          <button
                            type="button"
                            className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "size" ? " active" : ""}`}
                            title={t("mr.format.fontSize")}
                            aria-label={t("mr.format.fontSize")}
                            onMouseDown={preventFocusLoss}
                            onClick={() => setFloatMenu((m) => (m === "size" ? null : "size"))}
                          >
                            {isWideFloat ? (
                              <>
                                <span>{currentSize || t("mr.format.fontSize")}</span>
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
                                <span>{t("mr.format.defaultFontSize")}</span>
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

                  <div
                    className="vl-selection-group"
                    role="group"
                    aria-label={t("mr.selection.groupTextFormat")}
                  >
                    <button
                      type="button"
                      className={`vl-selection-btn ${formats.bold ? "active" : ""}`}
                      title={t("mr.format.bold")}
                      aria-label={t("mr.format.bold")}
                      aria-pressed={formats.bold}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("bold")}
                    >
                      <Bold size={15} />
                    </button>
                    <button
                      type="button"
                      className={`vl-selection-btn ${formats.italic ? "active" : ""}`}
                      title={t("mr.format.italic")}
                      aria-label={t("mr.format.italic")}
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
                        title={t("mr.format.strikethrough")}
                        aria-label={t("mr.format.strikethrough")}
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
                      title={t("mr.format.underline")}
                      aria-label={t("mr.format.underline")}
                      aria-pressed={formats.underline}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("underline")}
                    >
                      <Underline size={15} />
                    </button>
                    <button
                      type="button"
                      className="vl-selection-btn"
                      title={t("mr.insert.link")}
                      aria-label={t("mr.insert.link")}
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

                  <div
                    className="vl-selection-group"
                    role="group"
                    aria-label={t("mr.selection.groupColorAlign")}
                  >
                    {!isNarrowFloat && (
                      <div className="vl-rich-menu-wrap">
                        <button
                          type="button"
                          className={`vl-selection-btn${floatMenu === "color" ? " active" : ""}`}
                          title={t("mr.format.textColor")}
                          aria-label={t("mr.format.textColor")}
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
                              <span>{t("mr.common.default")}</span>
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
                                <span>{t(c.nameKey)}</span>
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
                        title={t("mr.format.highlight")}
                        aria-label={t("mr.format.highlight")}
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
                            <span>{t("mr.format.noHighlight")}</span>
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
                              <span>{t(c.nameKey)}</span>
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
                          title={t("mr.align.label")}
                          aria-label={t("mr.align.label")}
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
                                  <span>{t(a.labelKey)}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <span className="vl-selection-divider" aria-hidden="true" />

                  <div className="vl-selection-group" role="group" aria-label={t("mr.selection.groupMoreAi")}>
                    <div className="vl-rich-menu-wrap">
                      <button
                        type="button"
                        className={`vl-selection-btn${floatMenu === "more" ? " active" : ""}`}
                        title={t("mr.selection.moreActions")}
                        aria-label={t("mr.selection.moreActions")}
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
                              <span>{t("mr.format.strikethrough")}</span>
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
                            <span>{t("mr.format.inlineCode")}</span>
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
                            <span>{t("mr.block.bulletList")}</span>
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
                            <span>{t("mr.block.numberList")}</span>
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
                            <span>{t("mr.format.painter")}</span>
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
                            <span>{t("mr.format.clear")}</span>
                          </button>
                          <div className="vl-rich-menu-sep" />
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              const text = selectionSnap.text;
                              setFloatMenu(null);
                              void captureSelectedTextAsTodo(text, documentTitle);
                            }}
                          >
                            <ListTodo size={13} />
                            <span>{t("mr.selection.saveAsTodo")}</span>
                          </button>
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              const text = selectionSnap.text;
                              setFloatMenu(null);
                              void captureSelectedTextToLoom(text, documentTitle);
                            }}
                          >
                            <Inbox size={13} />
                            <span>{t("mr.selection.sendToLoom")}</span>
                          </button>
                          {onAskHere && (
                            <button
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                const text = selectionSnap.text;
                                setFloatMenu(null);
                                onAskHere(text);
                              }}
                            >
                              <MessageCircle size={13} />
                              <span>{t("mr.header.askHere")}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {hasAskAiForSelection && (
                      <button
                        type="button"
                        className={isNarrowFloat ? "vl-selection-btn" : "vl-selection-ai-btn"}
                        title={t("mr.selection.aiRewriteSelection")}
                        aria-label={t("mr.selection.aiRewriteSelection")}
                        onMouseDown={preventFocusLoss}
                        onClick={() => {
                          setFloatMenu(null);
                          setRewriteMode(true);
                        }}
                      >
                        <Sparkles size={14} />
                        {!isNarrowFloat && <span>{t("mr.selection.aiRewrite")}</span>}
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
            <div className="vl-rich-menu-head">{t("mr.insert.quickBlock")}</div>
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
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
