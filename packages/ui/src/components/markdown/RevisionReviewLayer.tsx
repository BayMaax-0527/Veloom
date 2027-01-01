import type { CanvasDraftRecord } from "@veloom/shared";
import { Check, CheckCheck, FileDiff, RotateCcw, Send, Sparkles, X } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../app/UseLocale.js";
import { MarkdownView } from "../MarkdownView.js";
import {
  computeInlineWordDiff,
  isFormatOnlyRevision,
  locateRevisionSnippet,
  type ManualRevision,
} from "./Revisions.js";
import { parseRichMarkdownAst } from "./RichFormattingPure.js";

interface RevisionReviewLayerProps {
  hostRef: React.RefObject<HTMLDivElement | null>;
  body: string;
  viewMode?: string;
  revisionActive?: boolean;
  revisions: readonly ManualRevision[];
  onResolve: (change: ManualRevision, accept: boolean) => void;
  onAcceptAll: () => void;
  onRejectAll: () => void;
  onExitRevision: () => void;
  aiDrafts?: readonly CanvasDraftRecord[];
  browseAiSignal?: number;
  hideAiBanner?: boolean;
  onAcceptAiDraft?: (draft: CanvasDraftRecord) => Promise<void> | void;
  onRejectAiDraft?: (draftId: string) => Promise<void> | void;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

interface PositionedMark {
  key: string;
  top: number;
  kind: "manual" | "ai";
  entries: ManualRevision[];
  aiDrafts: CanvasDraftRecord[];
}

const POPOVER_WIDTH = 384;
const POPOVER_EST_HEIGHT = 248;

const manualHighlightsByInstance = new Map<symbol, Range[]>();
const aiHighlightsByInstance = new Map<symbol, Range[]>();

function syncSharedHighlights(token: symbol, manualRanges: Range[], aiRanges: Range[]) {
  if (manualRanges.length > 0) manualHighlightsByInstance.set(token, manualRanges);
  else manualHighlightsByInstance.delete(token);
  if (aiRanges.length > 0) aiHighlightsByInstance.set(token, aiRanges);
  else aiHighlightsByInstance.delete(token);

  if (!globalThis.CSS?.highlights || typeof Highlight === "undefined") return;
  const allManual = Array.from(manualHighlightsByInstance.values()).flat();
  if (allManual.length > 0) {
    CSS.highlights.set("veloom-revision", new Highlight(...allManual));
  } else {
    CSS.highlights.delete("veloom-revision");
  }
  const allAi = Array.from(aiHighlightsByInstance.values()).flat();
  if (allAi.length > 0) {
    CSS.highlights.set("veloom-ai-proposal", new Highlight(...allAi));
  } else {
    CSS.highlights.delete("veloom-ai-proposal");
  }
}

function computePopoverPos(anchorLeft: number, anchorTop: number): { left: number; top: number } {
  const margin = 12;
  const maxLeft = Math.max(margin, window.innerWidth - POPOVER_WIDTH - margin);
  const maxTop = Math.max(margin, window.innerHeight - POPOVER_EST_HEIGHT - margin);
  return {
    left: Math.max(margin, Math.min(maxLeft, anchorLeft)),
    top: Math.max(margin, Math.min(maxTop, anchorTop)),
  };
}

function findTextRangeInRoot(root: HTMLElement, rawNeedle: string): Range | undefined {
  const candidates = [
    rawNeedle.trim(),
    rawNeedle
      .split(/\r?\n/)
      .map((s) => s.replace(/^[#>*\-\d.\s]+/, "").trim())
      .find((s) => s.length >= 4) ?? "",
  ].filter(Boolean);

  if (candidates.length === 0) return undefined;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node = walker.nextNode() as Text | null;
  while (node) {
    if (node.data.length > 0) textNodes.push(node);
    node = walker.nextNode() as Text | null;
  }
  const fullText = textNodes.map((n) => n.data).join("");

  for (const needle of candidates) {
    const start = fullText.indexOf(needle);
    if (start < 0) continue;
    const end = start + needle.length;
    const range = document.createRange();
    let cursor = 0;
    let started = false;
    for (const part of textNodes) {
      const next = cursor + part.length;
      if (!started && cursor <= start && start < next) {
        range.setStart(part, start - cursor);
        started = true;
      }
      if (started && cursor < end && end <= next) {
        range.setEnd(part, end - cursor);
        return range;
      }
      cursor = next;
    }
  }
  return undefined;
}

function buildRevisionRange(
  blockEl: HTMLElement,
  blockStartOffset: number,
  body: string,
  entry: ManualRevision
): Range | undefined {
  const { offset, insertedText } = locateRevisionSnippet(entry);
  const needle = insertedText.trim();
  const range = document.createRange();
  if (!needle) {
    range.selectNodeContents(blockEl);
    return range;
  }

  const walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node = walker.nextNode() as Text | null;
  while (node) {
    textNodes.push(node);
    node = walker.nextNode() as Text | null;
  }
  const fullText = textNodes.map((n) => n.data).join("");
  const prior = body.slice(blockStartOffset, offset);
  const occurrence = prior.split(needle).length - 1;
  let start = fullText.indexOf(needle);
  for (let i = 0; start >= 0 && i < occurrence; i += 1) {
    start = fullText.indexOf(needle, start + needle.length);
  }
  if (start < 0) {
    range.selectNodeContents(blockEl);
    return range;
  }

  const end = start + needle.length;
  let cursor = 0;
  for (const part of textNodes) {
    const next = cursor + part.length;
    if (cursor <= start && start < next) range.setStart(part, start - cursor);
    if (cursor < end && end <= next) {
      range.setEnd(part, end - cursor);
      return range;
    }
    cursor = next;
  }
  range.selectNodeContents(blockEl);
  return range;
}

function RevisionDetailCard({
  entry,
  onResolve,
  onClose,
}: {
  entry: ManualRevision;
  onResolve: (accept: boolean) => void;
  onClose?: () => void;
}) {
  const { t } = useT();
  const formatOnly = useMemo(
    () => isFormatOnlyRevision(entry.original, entry.replacement),
    [entry.original, entry.replacement]
  );
  const chunks = useMemo(
    () => (formatOnly ? [] : computeInlineWordDiff(entry.original, entry.replacement)),
    [formatOnly, entry.original, entry.replacement]
  );

  return (
    <div className="vl-rev-detail">
      <div className="vl-rev-detail-head">
        <span className="vl-rev-detail-title">
          {formatOnly ? t("mr.rev.formatRevision") : t("mr.rev.textRevision")}
        </span>
        {onClose && (
          <button
            type="button"
            className="vl-rev-close-btn"
            aria-label={t("mr.common.close")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {formatOnly ? (
        <div className="vl-rev-format-compare">
          <div className="vl-rev-fmt-label">{t("mr.rev.originalFormat")}</div>
          <div className="vl-rev-fmt-box">
            <MarkdownView content={entry.original} />
          </div>
          <div className="vl-rev-fmt-label">{t("mr.rev.modifiedFormat")}</div>
          <div className="vl-rev-fmt-box">
            <MarkdownView content={entry.replacement} />
          </div>
        </div>
      ) : (
        <div className="vl-rev-diff-text">
          {chunks.map((chunk, idx) =>
            chunk.added ? (
              <ins key={idx}>{chunk.value}</ins>
            ) : chunk.removed ? (
              <del key={idx}>{chunk.value}</del>
            ) : (
              <span key={idx}>{chunk.value}</span>
            )
          )}
        </div>
      )}

      <div className="vl-rev-detail-foot">
        <div className="vl-rev-detail-foot-start" />
        <div className="vl-rev-detail-btns">
          <button
            type="button"
            className="vl-modal-text-btn is-danger vl-rev-btn-reject"
            title={t("mr.rev.keepOriginalTitle")}
            onClick={() => onResolve(false)}
          >
            {t("mr.rev.keepOriginal")}
          </button>
          <button
            type="button"
            className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
            title={t("mr.rev.acceptChangeTitle")}
            onClick={() => onResolve(true)}
          >
            <Check size={13} />
            <span>{t("mr.common.accept")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function AiDraftDetailCard({
  draft,
  onAccept,
  onReject,
  onRefine,
  onClose,
}: {
  draft: CanvasDraftRecord;
  onAccept: () => void;
  onReject: () => void;
  onRefine?: (instruction: string) => void;
  onClose?: () => void;
}) {
  const { t } = useT();
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineText, setRefineText] = useState("");
  const chunks = useMemo(
    () => (draft.originalText ? computeInlineWordDiff(draft.originalText, draft.replacement) : []),
    [draft.originalText, draft.replacement]
  );

  return (
    <div className="vl-rev-detail ai">
      <div className="vl-rev-detail-head">
        <span className="vl-rev-detail-title">
          <Sparkles size={13} aria-hidden="true" />
          <span>{t("mr.rev.aiSuggestion")}</span>
        </span>
        {onClose && (
          <button
            type="button"
            className="vl-rev-close-btn"
            aria-label={t("mr.common.close")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {draft.rationale && <p className="vl-ai-draft-rationale">{draft.rationale}</p>}

      {draft.originalText ? (
        <div className="vl-rev-diff-text">
          {chunks.map((chunk, idx) =>
            chunk.added ? (
              <ins key={idx}>{chunk.value}</ins>
            ) : chunk.removed ? (
              <del key={idx}>{chunk.value}</del>
            ) : (
              <span key={idx}>{chunk.value}</span>
            )
          )}
        </div>
      ) : (
        <div className="vl-rev-diff-text">
          <ins>{draft.replacement.slice(0, 900)}</ins>
          {draft.replacement.length > 900 ? "…" : ""}
        </div>
      )}

      {refineOpen && onRefine && (
        <div className="vl-ai-refine-row">
          <input
            className="vl-ai-refine-input"
            placeholder={t("mr.rev.refinePlaceholder")}
            value={refineText}
            autoFocus
            onChange={(e) => setRefineText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && refineText.trim() && !e.nativeEvent.isComposing) {
                onRefine(refineText.trim());
                setRefineText("");
                setRefineOpen(false);
              }
            }}
          />
          <button
            type="button"
            className="vl-ai-refine-send"
            title={t("mr.rev.sendRefine")}
            aria-label={t("mr.rev.sendRefine")}
            disabled={!refineText.trim()}
            onClick={() => {
              if (!refineText.trim()) return;
              onRefine(refineText.trim());
              setRefineText("");
              setRefineOpen(false);
            }}
          >
            <Send size={12} />
          </button>
        </div>
      )}

      <div className="vl-rev-detail-foot">
        <div className="vl-rev-detail-foot-start">
          {onRefine && (
            <button
              type="button"
              className={`vl-modal-text-btn vl-rev-btn-refine${refineOpen ? " is-active" : ""}`}
              title={t("mr.rev.refineTitle")}
              aria-expanded={refineOpen}
              onClick={() => setRefineOpen((v) => !v)}
            >
              {t("mr.rev.refineBtn")}
            </button>
          )}
        </div>
        <div className="vl-rev-detail-btns">
          <button
            type="button"
            className="vl-modal-text-btn is-danger vl-rev-btn-reject"
            title={t("mr.rev.rejectAiTitle")}
            onClick={onReject}
          >
            {t("mr.common.reject")}
          </button>
          <button
            type="button"
            className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
            title={t("mr.rev.acceptAiTitle")}
            onClick={onAccept}
          >
            <Check size={13} />
            <span>{t("mr.common.accept")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function RevisionReviewLayer({
  hostRef,
  body,
  viewMode,
  revisionActive = true,
  revisions,
  onResolve,
  onAcceptAll,
  onRejectAll,
  onExitRevision,
  aiDrafts = [],
  browseAiSignal = 0,
  hideAiBanner = false,
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: RevisionReviewLayerProps) {
  const { t } = useT();
  const [marks, setMarks] = useState<PositionedMark[]>([]);
  async function acceptDraft(draft: CanvasDraftRecord, close = false) {
    try {
      await onAcceptAiDraft?.(draft);
      if (close) setOpenKey(null);
    } catch {
      // The editor has shown the error. Leave the suggestion available for review.
    }
  }
  async function rejectDraft(draftId: string, close = false) {
    try {
      await onRejectAiDraft?.(draftId);
      if (close) setOpenKey(null);
    } catch {
      // The editor has shown the error. Leave the suggestion available for review.
    }
  }
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const buttonMapRef = useRef(new Map<string, HTMLButtonElement>());
  const handledBrowseRef = useRef(0);
  const lastAiIndexRef = useRef(-1);

  useEffect(() => {
    setHostEl(hostRef.current);
  }, [hostRef]);

  useEffect(() => {
    if (!drawerOpen && !aiDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrawerOpen(false);
        setAiDrawerOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen, aiDrawerOpen]);

  const toggleAiDrawer = () => {
    setAiDrawerOpen((v) => {
      const next = !v;
      if (next) setDrawerOpen(false);
      return next;
    });
  };
  const toggleManualDrawer = () => {
    setDrawerOpen((v) => {
      const next = !v;
      if (next) setAiDrawerOpen(false);
      return next;
    });
  };

  const anchoredDraftIds = useMemo(
    () => new Set(marks.filter((m) => m.kind === "ai").flatMap((m) => m.aiDrafts.map((d) => d.draftId))),
    [marks]
  );
  const unanchoredDrafts = useMemo(
    () => aiDrafts.filter((d) => !anchoredDraftIds.has(d.draftId)),
    [aiDrafts, anchoredDraftIds]
  );
  const showAiBanner = aiDrafts.length > 0 && (!hideAiBanner || unanchoredDrafts.length > 0);

  useEffect(() => {
    if (!browseAiSignal || browseAiSignal === handledBrowseRef.current) return;
    handledBrowseRef.current = browseAiSignal;
    const aiMarks = marks.filter((m) => m.kind === "ai");
    const hasUnanchored = unanchoredDrafts.length > 0;
    const cycleCount = aiMarks.length + (hasUnanchored ? 1 : 0);
    if (cycleCount > 0) {
      const nextIdx = (lastAiIndexRef.current + 1) % cycleCount;
      lastAiIndexRef.current = nextIdx;
      if (nextIdx < aiMarks.length) {
        const target = aiMarks[nextIdx];
        const btn = buttonMapRef.current.get(target.key);
        if (btn) {
          btn.scrollIntoView({ behavior: "smooth", block: "center" });
          window.requestAnimationFrame(() => {
            const rect = btn.getBoundingClientRect();
            setOpenKey(target.key);
            setPopoverPos(computePopoverPos(rect.right - POPOVER_WIDTH, rect.bottom + 8));
          });
          return;
        }
      }
      setOpenKey(null);
      setDrawerOpen(false);
      setAiDrawerOpen(true);
      return;
    }
    if (aiDrafts.length > 0) {
      setAiDrawerOpen((v) => {
        const next = !v;
        if (next) setDrawerOpen(false);
        return next;
      });
    }
  }, [browseAiSignal, marks, aiDrafts.length, unanchoredDrafts.length]);

  // Compute DOM highlight ranges & margin marker positions inside .vl-mdx-page
  useEffect(() => {
    const instanceToken = Symbol("revision-review-layer");
    const host = hostRef.current;
    if (!host) return;
    const scroller =
      host.querySelector<HTMLElement>(".mdxeditor-root-contenteditable") ??
      host.querySelector<HTMLElement>(".mde-preview") ??
      host.querySelector<HTMLElement>(".cm-scroller");
    const page =
      host.querySelector<HTMLElement>(".vl-mdx-page") ??
      host.querySelector<HTMLElement>(".mde-preview .vl-markdown") ??
      host.querySelector<HTMLElement>(".cm-content");
    if (!scroller || !page) {
      setMarks([]);
      syncSharedHighlights(instanceToken, [], []);
      return;
    }

    const blocks = parseRichMarkdownAst(body).children;
    const drawnManualRanges = new Map<string, Range[]>();
    const drawnAiRanges = new Map<string, Range[]>();
    let raf = 0;

    const measure = () => {
      raf = 0;
      const scrollerRect = scroller.getBoundingClientRect();
      const grouped = new Map<string, PositionedMark>();
      drawnManualRanges.clear();
      drawnAiRanges.clear();

      if (revisionActive) {
        for (const rev of revisions) {
          const { offset } = locateRevisionSnippet(rev);
          const firstAfter = blocks.findIndex((b) => (b.position?.end.offset ?? 0) > offset);
          const idx = firstAfter >= 0 ? firstAfter : Math.max(0, blocks.length - 1);
          const el = (page.children[Math.min(idx, page.children.length - 1)] ?? page) as HTMLElement;
          const blockStart = blocks[idx]?.position?.start.offset ?? 0;
          const range = buildRevisionRange(el, blockStart, body, rev);
          const blockTop = el.getBoundingClientRect().top;
          const rangeTop = range?.getClientRects()[0]?.top;
          const top = Math.round((rangeTop ?? blockTop) - scrollerRect.top + scroller.scrollTop);
          const key = `rev-${idx}-${Math.round((rangeTop ?? blockTop) - blockTop)}`;
          const existing = grouped.get(key);
          if (existing) existing.entries.push(rev);
          else grouped.set(key, { key, top, kind: "manual", entries: [rev], aiDrafts: [] });
          if (range) {
            const list = drawnManualRanges.get(key) ?? [];
            list.push(range);
            drawnManualRanges.set(key, list);
          }
        }
      }

      for (const draft of aiDrafts) {
        const range = draft.originalText ? findTextRangeInRoot(page, draft.originalText) : undefined;
        const rangeTop = range?.getClientRects()[0]?.top;
        if (range && rangeTop !== undefined) {
          const top = Math.round(rangeTop - scrollerRect.top + scroller.scrollTop);
          const key = `ai-${draft.draftId}`;
          grouped.set(key, { key, top, kind: "ai", entries: [], aiDrafts: [draft] });
          drawnAiRanges.set(key, [range]);
        }
      }

      const manualRanges = Array.from(drawnManualRanges.values()).flat();
      const aiRanges = Array.from(drawnAiRanges.values()).flat();
      syncSharedHighlights(instanceToken, manualRanges, aiRanges);

      const next = [...grouped.values()].sort((a, b) => a.top - b.top);
      setMarks(next);
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };

    const ro = new ResizeObserver(schedule);
    ro.observe(page);
    ro.observe(scroller);
    const mo = new MutationObserver(schedule);
    mo.observe(page, { childList: true, subtree: true, characterData: true });

    const onTextClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as Element | null;
      if (
        !target?.closest(".vl-mdx-page, .mde-preview .vl-markdown, .cm-content") ||
        target.closest("a, button, input")
      )
        return;
      if (!document.getSelection()?.isCollapsed) return;
      const allDrawn = [...drawnAiRanges.entries(), ...drawnManualRanges.entries()];
      for (const [key, ranges] of allDrawn) {
        const hit = ranges.some((r) =>
          Array.from(r.getClientRects()).some(
            (rect) =>
              rect.left <= e.clientX &&
              e.clientX <= rect.right &&
              rect.top <= e.clientY &&
              e.clientY <= rect.bottom
          )
        );
        if (hit) {
          const btn = buttonMapRef.current.get(key);
          const rect = btn?.getBoundingClientRect();
          setOpenKey(key);
          setPopoverPos(
            computePopoverPos((rect?.left ?? e.clientX) - POPOVER_WIDTH + 48, (rect?.bottom ?? e.clientY) + 8)
          );
          return;
        }
      }
    };

    page.addEventListener("click", onTextClick);
    measure();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      page.removeEventListener("click", onTextClick);
      syncSharedHighlights(instanceToken, [], []);
    };
  }, [hostRef, body, viewMode, revisionActive, revisions, aiDrafts]);

  // Auto-open AI drawer only when top toolbar capsule isn't handling entry
  useEffect(() => {
    if (aiDrafts.length === 0) {
      setAiDrawerOpen(false);
      return;
    }
    if (hideAiBanner) return;
    const anchoredCount = marks.filter((m) => m.kind === "ai").length;
    if (anchoredCount === 0) {
      setAiDrawerOpen(true);
    }
  }, [aiDrafts.length, marks, hideAiBanner]);

  // Close popover on outside click / Escape
  useEffect(() => {
    if (!openKey) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".vl-rev-popover, .vl-rev-marker-btn")) return;
      setOpenKey(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenKey(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [openKey]);

  const scroller =
    hostRef.current?.querySelector<HTMLElement>(".mdxeditor-root-contenteditable") ??
    hostRef.current?.querySelector<HTMLElement>(".mde-preview") ??
    hostRef.current?.querySelector<HTMLElement>(".cm-scroller");
  const activeMark = marks.find((m) => m.key === openKey);

  return (
    <>
      {/* Top AI Proposal Banner (always shown when unanchored/off-viewport drafts exist so none are trapped) */}
      {showAiBanner && (
        <div className="vl-rev-banner ai-banner">
          <div className="vl-rev-banner-left">
            <Sparkles size={13} />
            <span>
              <strong>{t("mr.rev.aiSuggestion")}</strong>
              {t("mr.rev.aiPendingSummary", { count: aiDrafts.length })}
            </span>
          </div>
          <div className="vl-rev-banner-actions">
            <button type="button" className="vl-modal-text-btn" onClick={toggleAiDrawer}>
              <span>
                {aiDrawerOpen ? t("mr.rev.collapseList") : t("mr.rev.expandList", { count: aiDrafts.length })}
              </span>
            </button>
            {onRejectAiDraft && (
              <button
                type="button"
                className="vl-modal-text-btn is-danger"
                onClick={async () => {
                  for (const d of [...aiDrafts]) {
                    try {
                      await onRejectAiDraft(d.draftId);
                    } catch {
                      break;
                    }
                  }
                }}
              >
                {t("mr.common.rejectAll")}
              </button>
            )}
            {onAcceptAiDraft && (
              <button
                type="button"
                className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
                onClick={async () => {
                  for (const d of [...aiDrafts]) {
                    try {
                      await onAcceptAiDraft(d);
                    } catch {
                      break;
                    }
                  }
                }}
              >
                <CheckCheck size={12} />
                <span>{t("mr.common.acceptAll")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Floating Anchored AI Drafts Card (portaled into editor body below banners) */}
      {aiDrawerOpen &&
        aiDrafts.length > 0 &&
        (() => {
          const drawerNode = (
            <div className="vl-rev-drawer" role="dialog" aria-label={t("mr.rev.aiSuggestion")}>
              {aiDrafts.map((draft, idx) => (
                <AiDraftDetailCard
                  key={draft.draftId}
                  draft={draft}
                  onClose={idx === 0 ? () => setAiDrawerOpen(false) : undefined}
                  onAccept={() => void acceptDraft(draft)}
                  onReject={() => void rejectDraft(draft.draftId)}
                  onRefine={onRefineAiDraft ? (ins) => onRefineAiDraft(draft, ins) : undefined}
                />
              ))}
            </div>
          );
          return hostEl ? createPortal(drawerNode, hostEl) : drawerNode;
        })()}

      {/* Top Manual Revision Mode Banner */}
      {revisionActive && (
        <div className="vl-rev-banner">
          <div className="vl-rev-banner-left">
            <FileDiff size={13} />
            <span>
              <strong>{t("mr.rev.modeTitle")}</strong>
              {revisions.length > 0
                ? t("mr.rev.manualPendingSummary", { count: revisions.length })
                : t("mr.rev.trackingSummary")}
            </span>
          </div>
          <div className="vl-rev-banner-actions">
            {revisions.length > 0 && (
              <>
                <button type="button" className="vl-modal-text-btn" onClick={toggleManualDrawer}>
                  <span>
                    {drawerOpen
                      ? t("mr.rev.collapseList")
                      : t("mr.rev.viewList", { count: revisions.length })}
                  </span>
                </button>
                <button
                  type="button"
                  className="vl-modal-text-btn is-danger"
                  title={t("mr.rev.revertAllTitle")}
                  onClick={onRejectAll}
                >
                  <RotateCcw size={11} />
                  <span>{t("mr.rev.revertAll")}</span>
                </button>
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
                  title={t("mr.rev.acceptAllTitle")}
                  onClick={onAcceptAll}
                >
                  <CheckCheck size={12} />
                  <span>{t("mr.common.acceptAll")}</span>
                </button>
              </>
            )}
            <button type="button" className="vl-modal-pill-btn vl-rev-btn-accept" onClick={onExitRevision}>
              {t("mr.rev.exitRevision")}
            </button>
          </div>
        </div>
      )}

      {/* Floating Manual Revision List Card (portaled into editor body below banners) */}
      {revisionActive &&
        drawerOpen &&
        revisions.length > 0 &&
        (() => {
          const drawerNode = (
            <div className="vl-rev-drawer" role="dialog" aria-label={t("mr.rev.modeTitle")}>
              {revisions.map((rev, idx) => (
                <RevisionDetailCard
                  key={rev.id}
                  entry={rev}
                  onClose={idx === 0 ? () => setDrawerOpen(false) : undefined}
                  onResolve={(accept) => onResolve(rev, accept)}
                />
              ))}
            </div>
          );
          return hostEl ? createPortal(drawerNode, hostEl) : drawerNode;
        })()}

      {/* Margin Markers inside Scroll Container */}
      {scroller &&
        marks.length > 0 &&
        createPortal(
          <div className="vl-rev-margin-layer" role="region" aria-label={t("mr.rev.marginLayerAria")}>
            {marks.map((mark) => (
              <button
                key={mark.key}
                ref={(el) => {
                  if (el) buttonMapRef.current.set(mark.key, el);
                  else buttonMapRef.current.delete(mark.key);
                }}
                type="button"
                className={`vl-rev-marker-btn ${mark.kind === "ai" ? "ai-mark" : ""} ${openKey === mark.key ? "active" : ""}`}
                style={{ top: mark.top }}
                title={
                  mark.kind === "ai"
                    ? t("mr.rev.reviewAiTitle")
                    : t("mr.rev.reviewHereCount", { count: mark.entries.length })
                }
                onClick={(e) => {
                  if (openKey === mark.key) {
                    setOpenKey(null);
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  setOpenKey(mark.key);
                  setPopoverPos(computePopoverPos(rect.right - POPOVER_WIDTH, rect.bottom + 8));
                }}
              >
                {mark.kind === "ai" ? (
                  <>
                    <Sparkles size={11} />
                    <span>AI</span>
                  </>
                ) : (
                  <>
                    <FileDiff size={12} />
                    {mark.entries.length > 1 && <span>{mark.entries.length}</span>}
                  </>
                )}
              </button>
            ))}
          </div>,
          scroller
        )}

      {/* Floating Per-Block Review Popover */}
      {activeMark &&
        popoverPos &&
        createPortal(
          <div
            className="vl-rev-popover"
            style={{ left: popoverPos.left, top: popoverPos.top }}
            role="dialog"
            aria-label={t("mr.rev.reviewDialogAria")}
          >
            {activeMark.kind === "ai"
              ? activeMark.aiDrafts.map((draft, idx) => (
                  <AiDraftDetailCard
                    key={draft.draftId}
                    draft={draft}
                    onClose={idx === 0 ? () => setOpenKey(null) : undefined}
                    onAccept={() => {
                      void acceptDraft(draft, true);
                    }}
                    onReject={() => {
                      void rejectDraft(draft.draftId, true);
                    }}
                    onRefine={
                      onRefineAiDraft
                        ? (ins) => {
                            onRefineAiDraft(draft, ins);
                            setOpenKey(null);
                          }
                        : undefined
                    }
                  />
                ))
              : activeMark.entries.map((entry, idx) => (
                  <RevisionDetailCard
                    key={entry.id}
                    entry={entry}
                    onClose={idx === 0 ? () => setOpenKey(null) : undefined}
                    onResolve={(accept) => {
                      onResolve(entry, accept);
                      setOpenKey(null);
                    }}
                  />
                ))}
          </div>,
          document.body
        )}
    </>
  );
}
