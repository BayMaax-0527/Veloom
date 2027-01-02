import type { SearchLocation } from "@veloom/shared";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  parseLinkedAudioPaths,
  parseTimestampToSeconds,
  removeLiveDictationLine,
  upsertLiveDictationLine,
} from "@veloom/shared/DocDictationHelpers.js";
import { useT } from "../../app/UseLocale.js";
import type { MarkdownEditorMode } from "./MarkdownEditorHelpers.js";
import type {
  AudioAnchorRect,
  MarkdownDocAudioBarHandle,
  MarkdownDocAudioPlayerState,
} from "./MarkdownDocAudioBar.js";
import type { RichMarkdownSurfaceHandle } from "./RichMarkdownSurface.js";
import { useDocDictation } from "./UseDocDictation.js";

const INLINE_TIMESTAMP_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
const MANUAL_SCROLL_GRACE_MS = 3000;

function isElementHiddenInDom(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (!el.isConnected) return true;
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    if (cur.hidden) return true;
    if (cur.style.display === "none" || cur.style.visibility === "hidden") return true;
    if (typeof window !== "undefined") {
      const style = window.getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") return true;
    }
  }
  return false;
}

function findTimestampAtOffset(
  text: string,
  offset: number
): { sec: number; start: number; end: number } | null {
  INLINE_TIMESTAMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null = null;
  while ((m = INLINE_TIMESTAMP_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (offset >= start && offset <= end) {
      const sec = parseTimestampToSeconds(m[1]!);
      if (sec !== null) return { sec, start, end };
    }
  }
  return null;
}

export interface UseMarkdownEditorDictationOptions {
  isMarkdown: boolean;
  managed: boolean;
  mode: MarkdownEditorMode;
  isRichMode: boolean;
  isVisible?: boolean;
  draft: string;
  documentFilePath?: string;
  projectRoot?: string;
  audioLocation?: Extract<SearchLocation, { kind: "audio" }>;
  audioSeq?: number;
  onEnsurePreviewMode?: () => void;
  currentDraftRef: React.MutableRefObject<string>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  previewRef: React.RefObject<HTMLDivElement | null>;
  bodyHostRef: React.RefObject<HTMLDivElement | null>;
  richRef: React.RefObject<RichMarkdownSurfaceHandle | null>;
  audioBarRef: React.RefObject<MarkdownDocAudioBarHandle | null>;
  audioPlayerState: MarkdownDocAudioPlayerState;
  setLocalDraft: (next: string) => void;
  onFlushAutoSave?: () => void;
  flashToast: (msg: string, duration?: number) => void;
}

const RICH_TYPING_IDLE_GRACE_MS = 1200;

export function useMarkdownEditorDictation({
  isMarkdown,
  managed,
  mode,
  isRichMode,
  isVisible = true,
  draft,
  documentFilePath,
  projectRoot,
  audioLocation,
  audioSeq,
  onEnsurePreviewMode,
  currentDraftRef,
  textareaRef,
  previewRef,
  bodyHostRef,
  richRef,
  audioBarRef,
  audioPlayerState,
  setLocalDraft,
  onFlushAutoSave,
  flashToast,
}: UseMarkdownEditorDictationOptions) {
  const { t } = useT();
  const linkedAudioPaths = useMemo(
    () => (isMarkdown ? parseLinkedAudioPaths(draft) : []),
    [isMarkdown, draft]
  );

  // Tracks the in-progress live "typed" line in the document so partial speech updates in place.
  const liveLineRef = useRef<string | null>(null);
  const imeComposingRef = useRef(false);
  const lastRichKeydownAtRef = useRef(0);
  const richFlushTimerRef = useRef<number | null>(null);
  const deferredPartialRef = useRef<{ text: string; offsetSec: number } | null>(null);
  const deferredQueueRef = useRef<Array<{ kind: "partial" | "segment"; text: string; offsetSec: number }>>(
    []
  );
  const isRichModeRef = useRef(isRichMode);
  isRichModeRef.current = isRichMode;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const isRichSurfaceFocused = useCallback((): boolean => {
    if (!isRichModeRef.current || typeof document === "undefined") return false;
    const active = document.activeElement;
    if (!active) return false;
    const richRoot = bodyHostRef.current?.querySelector(".vl-mdx-page");
    return Boolean(richRoot?.contains(active));
  }, [bodyHostRef]);

  const applyDictationDraft = useCallback(
    (next: string) => {
      const ta = textareaRef.current;
      const preserveCaret =
        Boolean(ta) &&
        (modeRef.current === "edit" || modeRef.current === "split") &&
        document.activeElement === ta;
      const prevSelStart = ta?.selectionStart ?? 0;
      const prevSelEnd = ta?.selectionEnd ?? 0;
      const prevScroll = ta?.scrollTop ?? 0;
      setLocalDraft(next);
      if (preserveCaret && ta) {
        requestAnimationFrame(() => {
          if (textareaRef.current !== ta) return;
          ta.setSelectionRange(
            Math.min(prevSelStart, ta.value.length),
            Math.min(prevSelEnd, ta.value.length)
          );
          ta.scrollTop = prevScroll;
        });
      }
    },
    [setLocalDraft, textareaRef]
  );

  const applyDictationEntry = useCallback(
    (kind: "partial" | "segment", text: string, offsetSec: number) => {
      const { markdown, line } = upsertLiveDictationLine(
        currentDraftRef.current,
        liveLineRef.current,
        text,
        offsetSec,
        t("mr.dictation.sectionTitle")
      );
      liveLineRef.current = kind === "partial" ? line : null;
      applyDictationDraft(markdown);
    },
    [applyDictationDraft, currentDraftRef, t]
  );

  const flushDeferredDictation = useCallback(
    (includeDeferredPartial = false) => {
      if (richFlushTimerRef.current !== null) {
        window.clearTimeout(richFlushTimerRef.current);
        richFlushTimerRef.current = null;
      }
      if (deferredQueueRef.current.length > 0) {
        const items = deferredQueueRef.current.splice(0);
        for (const item of items) {
          applyDictationEntry(item.kind, item.text, item.offsetSec);
        }
      }
      if (includeDeferredPartial && deferredPartialRef.current) {
        const pending = deferredPartialRef.current;
        deferredPartialRef.current = null;
        applyDictationEntry("partial", pending.text, pending.offsetSec);
      }
    },
    [applyDictationEntry]
  );

  useEffect(() => {
    return () => {
      if (richFlushTimerRef.current !== null) {
        window.clearTimeout(richFlushTimerRef.current);
        richFlushTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const host = bodyHostRef.current;
    if (!host) return;
    const onCompStart = () => {
      imeComposingRef.current = true;
    };
    const onCompEnd = () => {
      imeComposingRef.current = false;
      if (!isRichSurfaceFocused()) {
        flushDeferredDictation(true);
      } else {
        flushDeferredDictation(false);
      }
    };
    const onKeyDown = () => {
      if (isRichSurfaceFocused()) {
        lastRichKeydownAtRef.current = Date.now();
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const richRoot = host.querySelector(".vl-mdx-page");
      const nextTarget = e.relatedTarget as Node | null;
      if (richRoot && (!nextTarget || !richRoot.contains(nextTarget))) {
        flushDeferredDictation(true);
      }
    };
    host.addEventListener("compositionstart", onCompStart, true);
    host.addEventListener("compositionend", onCompEnd, true);
    host.addEventListener("keydown", onKeyDown, true);
    host.addEventListener("focusout", onFocusOut, true);
    return () => {
      host.removeEventListener("compositionstart", onCompStart, true);
      host.removeEventListener("compositionend", onCompEnd, true);
      host.removeEventListener("keydown", onKeyDown, true);
      host.removeEventListener("focusout", onFocusOut, true);
    };
  }, [bodyHostRef, flushDeferredDictation, isRichSurfaceFocused]);

  const dictation = useDocDictation({
    enabled: Boolean(isMarkdown && !managed && documentFilePath && projectRoot),
    documentFilePath,
    projectRoot,
    getDraft: () => currentDraftRef.current,
    applyDraftUpdate: applyDictationDraft,
    onFlushAutoSave,
    onPartial: ({ text, offsetSec }) => {
      if (imeComposingRef.current || isRichSurfaceFocused()) {
        deferredPartialRef.current = { text, offsetSec };
        return;
      }
      deferredPartialRef.current = null;
      applyDictationEntry("partial", text, offsetSec);
    },
    onSegment: ({ text, offsetSec }) => {
      deferredPartialRef.current = null;
      if (imeComposingRef.current) {
        deferredQueueRef.current.push({ kind: "segment", text, offsetSec });
        return;
      }
      if (isRichSurfaceFocused() && Date.now() - lastRichKeydownAtRef.current < RICH_TYPING_IDLE_GRACE_MS) {
        deferredQueueRef.current.push({ kind: "segment", text, offsetSec });
        if (richFlushTimerRef.current !== null) window.clearTimeout(richFlushTimerRef.current);
        richFlushTimerRef.current = window.setTimeout(() => {
          richFlushTimerRef.current = null;
          if (!imeComposingRef.current) flushDeferredDictation(false);
        }, RICH_TYPING_IDLE_GRACE_MS + 50);
        return;
      }
      applyDictationEntry("segment", text, offsetSec);
    },
    onPauseOrStop: () => {
      imeComposingRef.current = false;
      deferredPartialRef.current = null;
      flushDeferredDictation(false);
      liveLineRef.current = null;
    },
    onCancel: () => {
      imeComposingRef.current = false;
      deferredPartialRef.current = null;
      deferredQueueRef.current = [];
      if (richFlushTimerRef.current !== null) {
        window.clearTimeout(richFlushTimerRef.current);
        richFlushTimerRef.current = null;
      }
      if (liveLineRef.current) {
        const cleaned = removeLiveDictationLine(currentDraftRef.current, liveLineRef.current);
        liveLineRef.current = null;
        if (cleaned !== currentDraftRef.current) {
          applyDictationDraft(cleaned);
        }
      }
    },
    onNotice: (msg) => flashToast(msg, 3200),
  });

  const prevModeRef = useRef<MarkdownEditorMode>(mode);
  const lastManualScrollAtRef = useRef(0);
  const activeRowRef = useRef<HTMLElement | null>(null);

  // Stop & close any open audio playback UI when switching between preview and edit modes.
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      audioBarRef.current?.closePlayer();
    }
  }, [mode, audioBarRef]);

  // Track manual scrolling in preview so row-level follow never fights the user.
  useEffect(() => {
    const el = previewRef.current;
    if (!el || mode !== "preview") return;
    const markManual = () => {
      lastManualScrollAtRef.current = Date.now();
    };
    el.addEventListener("wheel", markManual, { passive: true });
    el.addEventListener("touchmove", markManual, { passive: true });
    el.addEventListener("pointerdown", markManual, { passive: true });
    return () => {
      el.removeEventListener("wheel", markManual);
      el.removeEventListener("touchmove", markManual);
      el.removeEventListener("pointerdown", markManual);
    };
  }, [previewRef, mode]);

  // Preview mode: highlight the current transcript row and smoothly follow along while playing.
  useEffect(() => {
    const clearActiveRow = () => {
      if (activeRowRef.current) {
        activeRowRef.current.classList.remove("vl-doc-ts-row-active");
        activeRowRef.current = null;
      }
    };
    if (mode !== "preview" || audioPlayerState.viewMode !== "card" || linkedAudioPaths.length === 0) {
      clearActiveRow();
      return;
    }
    const container = previewRef.current;
    if (!container) return;

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-doc-ts-sec]"));
    if (buttons.length === 0) {
      clearActiveRow();
      return;
    }

    let matchedRow: HTMLElement | null = null;
    const nowSec = audioPlayerState.currentTime;
    for (const btn of buttons) {
      const sec = Number(btn.dataset.docTsSec);
      if (!Number.isFinite(sec)) continue;
      if (sec <= nowSec + 0.15) {
        matchedRow = (btn.closest("li, p, tr, blockquote") as HTMLElement | null) ?? btn.parentElement;
      } else {
        break;
      }
    }

    if (matchedRow === activeRowRef.current) return;
    clearActiveRow();
    if (!matchedRow) return;
    matchedRow.classList.add("vl-doc-ts-row-active");
    activeRowRef.current = matchedRow;

    if (audioPlayerState.playing && Date.now() - lastManualScrollAtRef.current > MANUAL_SCROLL_GRACE_MS) {
      const box = container.getBoundingClientRect();
      const rowBox = matchedRow.getBoundingClientRect();
      if (rowBox.top < box.top + 36 || rowBox.bottom > box.bottom - 36) {
        matchedRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }
  }, [
    mode,
    audioPlayerState.viewMode,
    audioPlayerState.playing,
    audioPlayerState.currentTime,
    linkedAudioPaths.length,
    previewRef,
  ]);

  // Clear row highlight on unmount.
  useEffect(() => {
    return () => {
      activeRowRef.current?.classList.remove("vl-doc-ts-row-active");
      activeRowRef.current = null;
    };
  }, []);

  // External audio citation jump: switch to preview (when safe), highlight & scroll to the matching [MM:SS] row,
  // and position the audio bar at `seconds` PAUSED (waiting for manual Play).
  const handledAudioJumpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!audioLocation || linkedAudioPaths.length === 0 || dictation.phase !== "idle") return;
    const key = `${audioLocation.seconds}:${audioSeq ?? 0}`;
    if (handledAudioJumpKeyRef.current === key) return;
    if (mode !== "preview") {
      onEnsurePreviewMode?.();
      return;
    }
    handledAudioJumpKeyRef.current = key;
    audioBarRef.current?.seekInCardAt(audioLocation.seconds);
    const rafId = requestAnimationFrame(() => {
      const container = previewRef.current;
      if (!container) return;
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button[data-doc-ts-sec]"));
      let matchedRow: HTMLElement | null = null;
      for (const btn of buttons) {
        const sec = Number(btn.dataset.docTsSec);
        if (!Number.isFinite(sec)) continue;
        if (sec <= audioLocation.seconds + 0.5) {
          matchedRow = (btn.closest("li, p, tr, blockquote") as HTMLElement | null) ?? btn.parentElement;
        } else {
          break;
        }
      }
      if (!matchedRow && buttons[0]) {
        matchedRow =
          (buttons[0].closest("li, p, tr, blockquote") as HTMLElement | null) ?? buttons[0].parentElement;
      }
      if (matchedRow) {
        if (activeRowRef.current && activeRowRef.current !== matchedRow) {
          activeRowRef.current.classList.remove("vl-doc-ts-row-active");
        }
        matchedRow.classList.add("vl-doc-ts-row-active");
        activeRowRef.current = matchedRow;
        matchedRow.scrollIntoView?.({ block: "center", behavior: "smooth" });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    audioLocation,
    audioSeq,
    linkedAudioPaths.length,
    dictation.phase,
    mode,
    onEnsurePreviewMode,
    audioBarRef,
    previewRef,
  ]);

  // Automatically stop (or cancel if still starting) voice transcription upon exiting edit mode,
  // switching documents, or when any keep-alive container becomes hidden (right-pane tab switch,
  // right-pane collapse, or leaving Space .vl-preserved-page[hidden]).
  const prevDocPathRef = useRef<string | undefined>(documentFilePath);
  useEffect(() => {
    const docChanged = prevDocPathRef.current !== documentFilePath;
    prevDocPathRef.current = documentFilePath;
    if (!docChanged && mode !== "preview") return;
    if (dictation.phase === "recording" || dictation.phase === "paused") {
      void dictation.stop();
    } else if (dictation.phase === "starting") {
      void dictation.cancel();
    }
  }, [mode, documentFilePath, dictation]);

  useEffect(() => {
    if (dictation.phase === "idle" || dictation.phase === "finalizing") return;
    const stopIfHidden = () => {
      if (isVisible !== false && !isElementHiddenInDom(bodyHostRef.current)) return;
      if (dictation.phase === "recording" || dictation.phase === "paused") {
        void dictation.stop();
      } else if (dictation.phase === "starting") {
        void dictation.cancel();
      }
    };
    stopIfHidden();
    const host = bodyHostRef.current;
    if (!host || typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(() => stopIfHidden());
    for (
      let cur: HTMLElement | null = host;
      cur && cur !== document.documentElement;
      cur = cur.parentElement
    ) {
      mo.observe(cur, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
    }
    return () => mo.disconnect();
  }, [isVisible, dictation, bodyHostRef]);

  const handleToggleDictation = useCallback(() => {
    if (dictation.phase === "idle") {
      if (modeRef.current === "preview") return;
      if (isVisible === false || isElementHiddenInDom(bodyHostRef.current)) return;
      audioBarRef.current?.closePlayer();
      void dictation.start();
    } else {
      void dictation.stop();
    }
  }, [dictation, audioBarRef, isVisible, bodyHostRef]);

  const handleTimestampClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (linkedAudioPaths.length === 0 || dictation.phase !== "idle") return;
      const target = event.target as HTMLElement | null;

      // 1. Preview mode: clicking a rendered `[MM:SS]` button opens/reuses the full card & plays immediately.
      const btn = target?.closest<HTMLButtonElement>("button[data-doc-ts-sec]");
      if (btn && !btn.closest("[contenteditable='true']")) {
        if (window.getSelection()?.toString()) return;
        const sec = Number(btn.dataset.docTsSec);
        if (Number.isFinite(sec) && sec >= 0) {
          audioBarRef.current?.playInCardAt(sec);
        }
        return;
      }

      // 2. Edit mode (Rich or Source): clicking on a `[MM:SS]` token pops the nearby mini capsule WITHOUT auto-playing.
      if (modeRef.current === "preview") return;

      let editHit: { sec: number; rect: AudioAnchorRect } | null = null;
      const editableHost = target?.closest("[contenteditable='true']");
      if (editableHost) {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.anchorNode && sel.anchorNode.nodeType === Node.TEXT_NODE) {
          const text = sel.anchorNode.textContent ?? "";
          const match = findTimestampAtOffset(text, sel.anchorOffset);
          if (match) {
            const range = document.createRange();
            range.setStart(sel.anchorNode, match.start);
            range.setEnd(sel.anchorNode, match.end);
            const r = range.getBoundingClientRect();
            editHit = {
              sec: match.sec,
              rect:
                r.width > 0 || r.height > 0
                  ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right }
                  : {
                      top: event.clientY - 10,
                      bottom: event.clientY + 10,
                      left: event.clientX,
                      right: event.clientX,
                    },
            };
          }
        }
      } else if (target instanceof HTMLTextAreaElement && target.selectionStart === target.selectionEnd) {
        const pos = target.selectionStart ?? 0;
        const val = target.value;
        const lineStart = val.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
        const lineEndRaw = val.indexOf("\n", pos);
        const lineEnd = lineEndRaw === -1 ? val.length : lineEndRaw;
        const match = findTimestampAtOffset(val.slice(lineStart, lineEnd), pos - lineStart);
        if (match) {
          editHit = {
            sec: match.sec,
            rect: {
              top: event.clientY - 10,
              bottom: event.clientY + 10,
              left: event.clientX,
              right: event.clientX,
            },
          };
        }
      }

      if (editHit) {
        audioBarRef.current?.openMiniAt(editHit.sec, editHit.rect);
      } else if (audioPlayerState.viewMode === "mini") {
        audioBarRef.current?.closePlayer();
      }
    },
    [linkedAudioPaths.length, dictation.phase, audioBarRef, audioPlayerState.viewMode]
  );

  const handleBodyBlurCapture = useCallback(() => {
    if (!richRef.current?.getHostElement()?.contains(document.activeElement)) {
      imeComposingRef.current = false;
      flushDeferredDictation();
    }
  }, [flushDeferredDictation, richRef]);

  return {
    dictation,
    linkedAudioPaths,
    handleToggleDictation,
    handleTimestampClick,
    handleBodyBlurCapture,
  };
}
