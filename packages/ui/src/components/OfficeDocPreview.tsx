import React, { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  FileText,
  Presentation,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import type {
  OfficePreviewData,
  PdfRegionRect,
  PptBlockPreview,
  WordBlockPreview,
} from "../../../shared/src/types.js";
import type { ComponentProps } from "react";
const LazyPdf = React.lazy(async () => ({ default: (await import("./PdfPreview.js")).PdfPreview }));

function PdfPreview(props: ComponentProps<typeof LazyPdf>) {
  return <React.Suspense fallback={<div className="dp-placeholder" role="status">正在加载 PDF…</div>}><LazyPdf {...props} /></React.Suspense>;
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
  data: OfficePreviewData;
  compact?: boolean;
  onAnchorChange: (anchor: OfficeAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
}

export function OfficeDocPreview({
  relativePath,
  data,
  compact = false,
  onAnchorChange,
  onAskAi,
}: Props) {
  const hasPdfLayer = Boolean(data.pdfBase64);
  const [viewMode, setViewMode] = useState<"pdf" | "structured">(
    data.kind === "pdf" || hasPdfLayer ? "pdf" : "structured"
  );

  // Word anchor state
  const [selectedWordBlock, setSelectedWordBlock] = useState<WordBlockPreview | null>(null);
  const [wordPhrase, setWordPhrase] = useState("");

  // PPT anchor state
  const [slideIdx, setSlideIdx] = useState(0);
  const [selectedSlideBlock, setSelectedSlideBlock] = useState<PptBlockPreview | null>(null);
  const [anchorWholeSlide, setAnchorWholeSlide] = useState(false);

  useEffect(() => {
    setViewMode(data.kind === "pdf" || Boolean(data.pdfBase64) ? "pdf" : "structured");
    setSelectedWordBlock(null);
    setWordPhrase("");
    setSlideIdx(0);
    setSelectedSlideBlock(null);
    setAnchorWholeSlide(false);
    onAnchorChange(null);
  }, [relativePath, data, onAnchorChange]);

  // Pure PDF file
  if (data.kind === "pdf" && data.pdfBase64) {
    return (
      <PdfPreview
        relativePath={relativePath}
        pdfBase64={data.pdfBase64}
        compact={compact}
        onAnchorChange={(a) =>
          onAnchorChange(
            a
              ? {
                  kind: "pdf",
                  pageNumber: a.pageNumber,
                  regionRect: a.regionRect,
                  selectedText: a.extractedText,
                }
              : null
          )
        }
        onAskAi={onAskAi}
      />
    );
  }

  // Optional dual-mode switcher when LibreOffice produced a PDF alongside structured blocks
  const modeBar =
    hasPdfLayer && data.kind !== "pdf" ? (
      <div className="office-mode-bar">
        <div className="mde-mode-group">
          <button
            type="button"
            className={`mde-mode-btn ${viewMode === "pdf" ? "active" : ""}`}
            onClick={() => setViewMode("pdf")}
          >
            <span>版式预览 (PDF)</span>
          </button>
          <button
            type="button"
            className={`mde-mode-btn ${viewMode === "structured" ? "active" : ""}`}
            onClick={() => setViewMode("structured")}
          >
            <span>{data.kind === "word" ? "段落结构" : "幻灯片结构"}</span>
          </button>
        </div>
        <span className="sched-hint">已由本机 LibreOffice 渲染排版</span>
      </div>
    ) : null;

  if (viewMode === "pdf" && data.pdfBase64) {
    return (
      <div className="office-wrap">
        {modeBar}
        <PdfPreview
          relativePath={relativePath}
          pdfBase64={data.pdfBase64}
          compact={compact}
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
        />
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
      <div className="office-wrap">
        {modeBar}
        <div className="pdf-hint-bar">
          <FileText size={11} />
          <span>单击任意段落/表格锚定整块，或划选任意句子定点唤起 AI 修改</span>
        </div>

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
    <div className="office-wrap">
      {modeBar}

      <div className="pdf-toolbar">
        <div className="mm-toolbar-group">
          <button
            type="button"
            className="mde-fmt-btn"
            disabled={slideIdx <= 0}
            onClick={() => goSlide(slideIdx - 1)}
            title="上一页幻灯片"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="pdf-page-indicator">
            第 {currentSlide ? currentSlide.slideNumber : 0} / {slides.length} 页
          </span>
          <button
            type="button"
            className="mde-fmt-btn"
            disabled={slideIdx >= slides.length - 1}
            onClick={() => goSlide(slideIdx + 1)}
            title="下一页幻灯片"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="mm-toolbar-right">
          {currentSlide && (
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={handleAnchorSlide}
              title="将整页幻灯片设为 AI 锚点"
            >
              <FileCheck2 size={12} />
              <span>锚定本页</span>
            </button>
          )}
        </div>
      </div>

      <div className="pdf-hint-bar">
        <Presentation size={11} />
        <span>点击幻灯片内的任意内容模块，即可将该页与该模块精准锚定给 AI 修改</span>
      </div>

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
            <div
              className={`ppt-slide-card ${anchorWholeSlide ? "anchored" : ""}`}
              style={{ aspectRatio: String(data.aspectRatio ?? 16 / 9) }}
            >
              {currentSlide.blocks.length === 0 ? (
                <div className="space-empty">本页暂无文本或表格内容（可能为纯图片页）</div>
              ) : (
                <div className="ppt-slide-blocks">
                  {currentSlide.blocks.map((block, bIdx) => {
                    const isSelected = selectedSlideBlock?.id === block.id;
                    return (
                      <div
                        key={block.id}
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
                        ) : (
                          <div className="ppt-block-text">{block.text}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {currentSlide.notes && (
              <div className="ppt-notes-card">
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
    </div>
  );
}
