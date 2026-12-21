import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  FileText,
  Layers,
  Presentation,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import type {
  OfficePreviewData,
  SearchLocation,
  PdfRegionRect,
  PptBlockPreview,
  WordBlockPreview,
} from "../../../shared/src/Types.js";
import type { ComponentProps } from "react";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { PptSlideCanvas, PptSlideThumbSwatch } from "./PptSlideCanvas.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
const LazyPdf = React.lazy(async () => ({ default: (await import("./PdfPreview.js")).PdfPreview }));

function PdfPreview(props: ComponentProps<typeof LazyPdf>) {
  return (
    <React.Suspense
      fallback={
        <div className="dp-placeholder" role="status">
          正在加载 PDF…
        </div>
      }
    >
      <LazyPdf {...props} />
    </React.Suspense>
  );
}

export interface OfficeAnchorPayload {
  kind: "pdf" | "word" | "ppt";
  pageNumber?: number;
  regionRect?: PdfRegionRect;
  paragraphIndex?: number;
  slideNumber?: number;
  slideBlockId?: string;
  selectedText?: string;
}

interface Props {
  relativePath: string;
  fileName?: string;
  filePath?: string;
  data: OfficePreviewData;
  location?: SearchLocation;
  compact?: boolean;
  onBack?: () => void;
  backLabel?: string;
  fileActions?: React.ReactNode;
  onAnchorChange: (anchor: OfficeAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
  onAskHere?: () => void;
}

export function OfficeDocPreview({
  relativePath,
  fileName,
  filePath,
  data,
  location,
  compact = false,
  onBack,
  backLabel = "返回文件列表",
  fileActions,
  onAnchorChange,
  onAskAi,
  onAskHere,
}: Props) {
  const displayName = fileName || relativePath.split("/").pop() || relativePath;
  const hasPdfLayer = Boolean(data.pdfBase64);
  const canUsePdfLayout = hasPdfLayer && !data.pdfCjkDegraded;
  const defaultNonPdfMode: "canvas" | "structured" =
    data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0 ? "canvas" : "structured";
  const [viewMode, setViewMode] = useState<"pdf" | "canvas" | "structured">(
    data.kind === "pdf" || canUsePdfLayout ? "pdf" : defaultNonPdfMode
  );

  // Word anchor state
  const [selectedWordBlock, setSelectedWordBlock] = useState<WordBlockPreview | null>(null);
  const [wordPhrase, setWordPhrase] = useState("");

  // PPT anchor state
  const [slideIdx, setSlideIdx] = useState(0);
  const [selectedSlideBlock, setSelectedSlideBlock] = useState<PptBlockPreview | null>(null);
  const [anchorWholeSlide, setAnchorWholeSlide] = useState(false);

  const selectedElement = useRef<HTMLDivElement>(null);
  const notifyAnchor = useEffectEvent(onAnchorChange);
  useEffect(() => {
    const word =
      location?.kind === "word" ? data.wordBlocks?.find((b) => b.index === location.block) : undefined;
    const slide =
      location?.kind === "ppt" ? data.pptSlides?.find((s) => s.slideNumber === location.slide) : undefined;
    const block = location?.kind === "ppt" ? slide?.blocks.find((b) => b.id === location.blockId) : undefined;
    setViewMode(
      word
        ? "structured"
        : slide
          ? "canvas"
          : data.kind === "pdf" || (data.pdfBase64 && !data.pdfCjkDegraded)
            ? "pdf"
            : data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0
              ? "canvas"
              : "structured"
    );
    setSelectedWordBlock(word ?? null);
    setWordPhrase("");
    setSlideIdx(slide ? (data.pptSlides ?? []).indexOf(slide) : 0);
    setSelectedSlideBlock(block ?? null);
    setAnchorWholeSlide(Boolean(slide && !block));
    if (word) notifyAnchor({ kind: "word", paragraphIndex: word.index, selectedText: word.text });
    else if (slide)
      notifyAnchor({
        kind: "ppt",
        slideNumber: slide.slideNumber,
        slideBlockId: block?.id,
        selectedText: block?.text ?? slide.notes,
      });
    else notifyAnchor(null);
    const frame = requestAnimationFrame(() => selectedElement.current?.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [relativePath, data, location]);

  // Pure PDF file or LibreOffice PDF layout mode — single unified capsule header owned by PdfPreview
  if ((data.kind === "pdf" || viewMode === "pdf") && data.pdfBase64) {
    const structuredLabel = data.kind === "word" ? "段落" : "结构";
    const docKindLabel = data.kind === "word" ? "Word 版式" : data.kind === "ppt" ? "PPT 版式" : "PDF";
    const modeSwitchItem: ToolbarActionItem | undefined =
      hasPdfLayer && data.kind !== "pdf"
        ? {
            id: `${data.kind}-mode-switch`,
            label: `切换到${data.kind === "word" ? "段落结构" : "幻灯片结构"}`,
            icon: <Layers size={14} />,
            priority: 15,
            onSelect: () => setViewMode("structured"),
            control: (
              <ViewFilterStrip
                ariaLabel="视图模式"
                groupKey={`office-mode:${relativePath}`}
                items={[
                  {
                    id: "pdf",
                    label: "版式",
                    title: "按原版式渲染 (PDF)",
                    active: true,
                    onSelect: () => setViewMode("pdf"),
                  },
                  {
                    id: "structured",
                    label: structuredLabel,
                    title: data.kind === "word" ? "按段落结构阅读与锚定" : "按页面结构阅读与锚定",
                    active: false,
                    onSelect: () => setViewMode("structured"),
                  },
                ]}
              />
            ),
          }
        : undefined;
    return (
      <PdfPreview
        relativePath={relativePath}
        fileName={displayName}
        filePath={filePath}
        pdfBase64={data.pdfBase64}
        docKindLabel={docKindLabel}
        modeSwitchItem={modeSwitchItem}
        location={location?.kind === "pdf" ? location : undefined}
        compact={compact}
        onBack={onBack}
        backLabel={backLabel}
        fileActions={fileActions}
        onAnchorChange={(a) =>
          onAnchorChange(
            a
              ? {
                  kind: data.kind,
                  pageNumber: a.pageNumber,
                  regionRect: a.regionRect,
                  selectedText: a.extractedText,
                }
              : null
          )
        }
        onAskAi={onAskAi}
        onAskHere={onAskHere}
      />
    );
  }

  if (data.kind === "pdf") {
    return (
      <div className={`office-wrap${compact ? " compact" : ""}`}>
        <div className="space-empty">
          {data.warnings?.length ? data.warnings.join(" ") : "无法加载该 PDF 预览内容。"}
        </div>
      </div>
    );
  }

  // Word (.docx / .doc) Structured Reading Sheet with Paragraph / Table / Phrase Anchor
  if (data.kind === "word") {
    const blocks = data.wordBlocks ?? [];

    function selectWordBlock(block: WordBlockPreview) {
      setSelectedWordBlock(block);
      setWordPhrase("");
      onAnchorChange({
        kind: "word",
        paragraphIndex: block.index,
        selectedText: block.text,
      });
    }

    function handleWordMouseUp() {
      const phrase = window.getSelection()?.toString().trim() ?? "";
      if (phrase) {
        setWordPhrase(phrase);
        onAnchorChange({
          kind: "word",
          paragraphIndex: selectedWordBlock?.index,
          selectedText: phrase,
        });
      }
    }

    const activeText = wordPhrase || selectedWordBlock?.text || "";
    const anchorLabel = wordPhrase
      ? `已划词 ${wordPhrase.length} 字${selectedWordBlock ? `（第 ${selectedWordBlock.index} 块）` : ""}`
      : selectedWordBlock
        ? `已锚定第 ${selectedWordBlock.index} ${selectedWordBlock.type === "table" ? "块（表格）" : "段"}`
        : "";

    return (
      <div className={`office-wrap${compact ? " compact" : ""}`}>
        <header className="editor-header office-single-header" role="toolbar" aria-label="Word 文档工具栏">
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
          </div>
          <div className="editor-header-actions">
            {(() => {
              const wordItems: ToolbarActionItem[] = [
                ...(hasPdfLayer
                  ? [
                      {
                        id: "word-mode",
                        label: "切换版式预览 (PDF)",
                        icon: <Layers size={14} />,
                        priority: 15,
                        onSelect: () => setViewMode("pdf"),
                        control: (
                          <ViewFilterStrip
                            ariaLabel="视图模式"
                            groupKey={`office-mode:${relativePath}`}
                            items={[
                              {
                                id: "pdf",
                                label: "版式",
                                title: "按原版式渲染 (PDF)",
                                active: false,
                                onSelect: () => setViewMode("pdf"),
                              },
                              {
                                id: "structured",
                                label: "段落",
                                title: "按段落结构阅读与锚定",
                                active: true,
                                onSelect: () => setViewMode("structured"),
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
                        label: "在此询问",
                        icon: <Sparkles size={14} />,
                        display: "pill" as const,
                        priority: 10,
                        onSelect: onAskHere,
                      },
                    ]
                  : []),
              ];
              return (
                <ResponsiveToolbarActions
                  items={wordItems}
                  menuLabel="更多文档操作"
                  extraMenuChildren={fileActions}
                />
              );
            })()}
          </div>
        </header>

        {data.warnings && data.warnings.length > 0 && (
          <div className="draft-feedback">{data.warnings.join(" ")}</div>
        )}

        <div className="word-scroll" onMouseUp={handleWordMouseUp}>
          <div className={`word-sheet ${compact ? "compact" : ""}`}>
            {blocks.length === 0 ? (
              <div className="space-empty">文档内容为空或未能解析出文本段落。</div>
            ) : (
              blocks.map((block) => {
                const isSelected = selectedWordBlock?.id === block.id;
                return (
                  <div
                    key={block.id}
                    ref={isSelected ? selectedElement : undefined}
                    className={`word-block ${isSelected ? "selected" : ""}`}
                    onClick={() => selectWordBlock(block)}
                  >
                    <span className="word-block-idx">
                      {block.type === "table" ? `T${block.index}` : `P${block.index}`}
                    </span>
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

        {activeText && (
          <div className="selection-bar">
            <span className="pdf-anchor-summary">
              <strong>{anchorLabel}</strong>
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                onClick={() => {
                  const loc = selectedWordBlock
                    ? `第 ${selectedWordBlock.index} ${selectedWordBlock.type === "table" ? "块表格" : "段"}`
                    : "选中内容";
                  onAskAi(
                    `针对 Word 文档 \`${relativePath}\` 的 ${loc}：\n> ${activeText.slice(0, 500)}\n\n请帮我润色优化或直接修改原文档对应位置：`
                  );
                }}
              >
                <Sparkles size={12} />
                <span>定点让 AI 修改</span>
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={() => {
                  setSelectedWordBlock(null);
                  setWordPhrase("");
                  onAnchorChange(null);
                }}
                title="清除锚点"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        <footer className="vl-viewer-statusbar">
          <span className="vl-viewer-statusbar-left">
            <FileText size={12} />
            <span>Word 文档 · {blocks.length} 个内容块</span>
          </span>
          <span className="vl-viewer-statusbar-right">
            {viewMode === "canvas" && !hasPdfLayer
              ? "内置版式预览 · 可安装 LibreOffice 插件增强"
              : "只读预览"}
          </span>
        </footer>
      </div>
    );
  }

  // PowerPoint (.pptx) Slide Stage + Block Anchor + Notes
  const slides = data.pptSlides ?? [];
  const currentSlide = slides[slideIdx] ?? slides[0];

  function goSlide(next: number) {
    const clamped = Math.max(0, Math.min(slides.length - 1, next));
    setSlideIdx(clamped);
    setSelectedSlideBlock(null);
    setAnchorWholeSlide(false);
    onAnchorChange(null);
  }

  function handleSelectSlideBlock(block: PptBlockPreview) {
    if (!currentSlide) return;
    setSelectedSlideBlock(block);
    setAnchorWholeSlide(false);
    onAnchorChange({
      kind: "ppt",
      slideNumber: currentSlide.slideNumber,
      slideBlockId: block.id,
      regionRect: block.box,
      selectedText: block.text,
    });
  }

  function handleAnchorSlide() {
    if (!currentSlide) return;
    setSelectedSlideBlock(null);
    setAnchorWholeSlide(true);
    const fullText = currentSlide.blocks.map((b) => b.text).join("\n\n");
    onAnchorChange({
      kind: "ppt",
      slideNumber: currentSlide.slideNumber,
      selectedText: fullText,
    });
  }

  return (
    <div className={`office-wrap${compact ? " compact" : ""}`}>
      <header className="editor-header office-single-header" role="toolbar" aria-label="幻灯片工具栏">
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
            <Presentation size={14} />
            <strong>{displayName}</strong>
          </span>
        </div>

        <div className="editor-header-actions">
          {(() => {
            const pptItems: ToolbarActionItem[] = [
              {
                id: "ppt-nav",
                label: `幻灯片 (${currentSlide ? currentSlide.slideNumber : 0} / ${slides.length})`,
                icon: <ChevronRight size={14} />,
                priority: 5,
                control: (
                  <div className="vl-capsule-view pdf-page-capsule" role="group" aria-label="幻灯片翻页">
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      disabled={slideIdx <= 0}
                      onClick={() => goSlide(slideIdx - 1)}
                      title="上一页幻灯片"
                      aria-label="上一页幻灯片"
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span className="dp-zoom-label">
                      {currentSlide ? currentSlide.slideNumber : 0} / {slides.length}
                    </span>
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      disabled={slideIdx >= slides.length - 1}
                      onClick={() => goSlide(slideIdx + 1)}
                      title="下一页幻灯片"
                      aria-label="下一页幻灯片"
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>
                ),
                submenu: [
                  {
                    id: "ppt-prev",
                    label: "上一页幻灯片",
                    icon: <ChevronLeft size={14} />,
                    disabled: slideIdx <= 0,
                    onSelect: () => goSlide(slideIdx - 1),
                  },
                  {
                    id: "ppt-next",
                    label: "下一页幻灯片",
                    icon: <ChevronRight size={14} />,
                    disabled: slideIdx >= slides.length - 1,
                    onSelect: () => goSlide(slideIdx + 1),
                  },
                ],
              },
              ...(onAskHere
                ? [
                    {
                      id: "ask-here",
                      label: "在此询问",
                      icon: <Sparkles size={14} />,
                      display: "pill" as const,
                      priority: 10,
                      onSelect: onAskHere,
                    },
                  ]
                : []),
              ...(slides.length > 0
                ? [
                    {
                      id: "ppt-view-mode",
                      label: viewMode === "structured" ? "切换到版式预览" : "切换到结构大纲",
                      icon: <Layers size={14} />,
                      priority: 15,
                      control: (
                        <ViewFilterStrip
                          ariaLabel="演示文稿预览模式"
                          groupKey={`office-mode:${relativePath}`}
                          items={[
                            {
                              id: canUsePdfLayout ? "pdf" : "canvas",
                              label: "版式",
                              title: canUsePdfLayout
                                ? "按原版式渲染 (LibreOffice PDF)"
                                : "按幻灯片样式与排版预览",
                              active: viewMode !== "structured",
                              onSelect: () => setViewMode(canUsePdfLayout ? "pdf" : "canvas"),
                            },
                            {
                              id: "structured",
                              label: "结构",
                              title: "按页面文本结构阅读与锚定",
                              active: viewMode === "structured",
                              onSelect: () => setViewMode("structured"),
                            },
                          ]}
                        />
                      ),
                      onSelect: () =>
                        setViewMode(
                          viewMode === "structured" ? (canUsePdfLayout ? "pdf" : "canvas") : "structured"
                        ),
                    },
                  ]
                : []),
              ...(currentSlide
                ? [
                    {
                      id: "ppt-anchor-slide",
                      label: "锚定本页发给 AI",
                      icon: <FileCheck2 size={14} />,
                      menuOnly: true,
                      onSelect: handleAnchorSlide,
                    },
                  ]
                : []),
            ];

            return (
              <ResponsiveToolbarActions
                items={pptItems}
                menuLabel="更多幻灯片操作"
                extraMenuChildren={fileActions}
              />
            );
          })()}
        </div>
      </header>

      {data.warnings && data.warnings.length > 0 && (
        <div className="draft-feedback">{data.warnings.join(" ")}</div>
      )}

      {/* Filmstrip slide picker */}
      {slides.length > 1 && (
        <div className="ppt-filmstrip">
          {slides.map((s, idx) => (
            <button
              type="button"
              key={s.slideNumber}
              className={`ppt-thumb ${idx === slideIdx ? "active" : ""}`}
              onClick={() => goSlide(idx)}
              title={s.title}
            >
              <PptSlideThumbSwatch slide={s} />
              <span className="ppt-thumb-num">{s.slideNumber}</span>
              <span className="ppt-thumb-title">{s.title}</span>
            </button>
          ))}
        </div>
      )}

      <div className="ppt-stage-scroll">
        {!currentSlide ? (
          <div className="space-empty">未解析出幻灯片内容。</div>
        ) : (
          <>
            {viewMode === "canvas" ? (
              <PptSlideCanvas
                slide={currentSlide}
                aspectRatio={data.aspectRatio ?? 16 / 9}
                selectedBlockId={selectedSlideBlock?.id ?? null}
                anchoredWholeSlide={anchorWholeSlide}
                selectedBlockRef={selectedElement}
                onSelectBlock={handleSelectSlideBlock}
              />
            ) : (
              <div
                className={`ppt-slide-card ${anchorWholeSlide ? "anchored" : ""}`}
                style={{ aspectRatio: String(data.aspectRatio ?? 16 / 9) }}
              >
                {(() => {
                  const structuredBlocks = currentSlide.blocks.filter(
                    (b) => !b.decorative && (b.text.trim() || b.kind === "table" || b.kind === "image")
                  );
                  if (structuredBlocks.length === 0) {
                    return <div className="space-empty">本页暂无文本或表格内容</div>;
                  }
                  return (
                    <div className="ppt-slide-blocks">
                      {structuredBlocks.map((block, bIdx) => {
                        const isSelected = selectedSlideBlock?.id === block.id;
                        return (
                          <div
                            key={block.id}
                            ref={isSelected ? selectedElement : undefined}
                            className={`ppt-block kind-${block.kind} ${isSelected ? "selected" : ""}`}
                            onClick={() => handleSelectSlideBlock(block)}
                          >
                            <span className="ppt-block-tag">#{bIdx + 1}</span>
                            {block.kind === "table" && block.rows ? (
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
                            ) : block.kind === "image" && block.imageDataUrl ? (
                              <img
                                src={block.imageDataUrl}
                                alt={block.text || "幻灯片图片"}
                                style={{ maxWidth: "100%", maxHeight: 240, objectFit: "contain" }}
                              />
                            ) : (
                              <div className="ppt-block-text">{block.text}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            )}

            {currentSlide.notes && (
              <div className="ppt-notes-card" ref={anchorWholeSlide ? selectedElement : undefined}>
                <div className="ppt-notes-head">
                  <StickyNote size={12} />
                  <span>演讲者备注（第 {currentSlide.slideNumber} 页）</span>
                </div>
                <div className="ppt-notes-body">{currentSlide.notes}</div>
              </div>
            )}
          </>
        )}
      </div>

      {currentSlide && (selectedSlideBlock || anchorWholeSlide) && (
        <div className="selection-bar">
          <span className="pdf-anchor-summary">
            <strong>
              第 {currentSlide.slideNumber} 页
              {selectedSlideBlock ? ` · 模块 ${selectedSlideBlock.id}` : "（整页）"}
            </strong>
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                const targetDesc = selectedSlideBlock
                  ? `第 ${currentSlide.slideNumber} 页幻灯片中的模块（${selectedSlideBlock.kind === "title" ? "标题" : selectedSlideBlock.kind === "table" ? "表格" : "正文块"}）`
                  : `第 ${currentSlide.slideNumber} 页整页幻灯片（标题：${currentSlide.title}）`;
                const excerpt = selectedSlideBlock
                  ? selectedSlideBlock.text
                  : currentSlide.blocks.map((b) => b.text).join("\n");
                onAskAi(
                  `针对演示文稿 \`${relativePath}\` 的 ${targetDesc}：\n> ${excerpt.slice(0, 500)}\n\n请帮我优化文案结构或修改原 PPT 对应页面：`
                );
              }}
            >
              <Sparkles size={12} />
              <span>定点优化该页</span>
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => {
                setSelectedSlideBlock(null);
                setAnchorWholeSlide(false);
                onAnchorChange(null);
              }}
              title="清除锚点"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <Presentation size={12} />
          <span>
            演示文稿 · 第 {currentSlide ? currentSlide.slideNumber : 0} / {slides.length} 页
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {viewMode === "canvas" && !hasPdfLayer ? "内置版式预览 · 可安装 LibreOffice 插件增强" : "只读预览"}
        </span>
      </footer>
    </div>
  );
}
