import type React from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  parseLinkedAudioPaths,
  upsertLiveDictationLine,
} from "../../../../shared/src/DocDictationHelpers.js";
import { useT } from "../../app/UseLocale.js";
import type { MarkdownEditorMode } from "./MarkdownEditorHelpers.js";
import type { MarkdownDocAudioBarHandle } from "./MarkdownDocAudioBar.js";
import type { RichMarkdownSurfaceHandle } from "./RichMarkdownSurface.js";
import { useDocDictation } from "./UseDocDictation.js";

export interface UseMarkdownEditorDictationOptions {
  isMarkdown: boolean;
  managed: boolean;
  mode: MarkdownEditorMode;
  isRichMode: boolean;
  draft: string;
  documentFilePath?: string;
  projectRoot?: string;
  currentDraftRef: React.MutableRefObject<string>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  bodyHostRef: React.RefObject<HTMLDivElement | null>;
  richRef: React.RefObject<RichMarkdownSurfaceHandle | null>;
  audioBarRef: React.RefObject<MarkdownDocAudioBarHandle | null>;
  setLocalDraft: (next: string) => void;
  flashToast: (msg: string, duration?: number) => void;
}

export function useMarkdownEditorDictation({
  isMarkdown,
  managed,
  mode,
  isRichMode,
  draft,
  documentFilePath,
  projectRoot,
  currentDraftRef,
  textareaRef,
  bodyHostRef,
  richRef,
  audioBarRef,
  setLocalDraft,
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
  const deferredQueueRef = useRef<Array<{ kind: "partial" | "segment"; text: string; offsetSec: number }>>(
    []
  );
  const isRichModeRef = useRef(isRichMode);
  isRichModeRef.current = isRichMode;
  const modeRef = useRef(mode);
  modeRef.current = mode;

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

  const flushDeferredDictation = useCallback(() => {
    if (deferredQueueRef.current.length === 0) return;
    const items = deferredQueueRef.current.splice(0);
    for (const item of items) {
      applyDictationEntry(item.kind, item.text, item.offsetSec);
    }
  }, [applyDictationEntry]);

  useEffect(() => {
    const host = bodyHostRef.current;
    if (!host) return;
    const onCompStart = () => {
      imeComposingRef.current = true;
    };
    const onCompEnd = () => {
      imeComposingRef.current = false;
      flushDeferredDictation();
    };
    host.addEventListener("compositionstart", onCompStart, true);
    host.addEventListener("compositionend", onCompEnd, true);
    return () => {
      host.removeEventListener("compositionstart", onCompStart, true);
      host.removeEventListener("compositionend", onCompEnd, true);
    };
  }, [bodyHostRef, flushDeferredDictation]);

  const dictation = useDocDictation({
    enabled: Boolean(isMarkdown && !managed && documentFilePath && projectRoot),
    documentFilePath,
    projectRoot,
    getDraft: () => currentDraftRef.current,
    applyDraftUpdate: applyDictationDraft,
    onPartial: ({ text, offsetSec }) => {
      if (imeComposingRef.current) {
        deferredQueueRef.current.push({ kind: "partial", text, offsetSec });
        return;
      }
      applyDictationEntry("partial", text, offsetSec);
    },
    onSegment: ({ text, offsetSec }) => {
      if (imeComposingRef.current) {
        deferredQueueRef.current.push({ kind: "segment", text, offsetSec });
        return;
      }
      applyDictationEntry("segment", text, offsetSec);
    },
    onPauseOrStop: () => {
      imeComposingRef.current = false;
      flushDeferredDictation();
      liveLineRef.current = null;
    },
    onNotice: (msg) => flashToast(msg, 3200),
  });

  // Automatically stop (or cancel if still starting) voice transcription upon exiting edit mode.
  useEffect(() => {
    if (mode !== "preview") return;
    if (dictation.phase === "recording" || dictation.phase === "paused") {
      void dictation.stop();
    } else if (dictation.phase === "starting") {
      void dictation.cancel();
    }
  }, [mode, dictation]);

  const handleToggleDictation = useCallback(() => {
    if (dictation.phase === "idle") {
      if (modeRef.current === "preview") return;
      void dictation.start();
    } else {
      void dictation.stop();
    }
  }, [dictation]);

  const handleTimestampClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (linkedAudioPaths.length === 0 || dictation.phase !== "idle") return;
      if (window.getSelection()?.toString()) return;
      const target = event.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>("button[data-doc-ts-sec]");
      if (!btn || btn.closest("[contenteditable='true']")) return;
      const sec = Number(btn.dataset.docTsSec);
      if (Number.isFinite(sec) && sec >= 0) {
        audioBarRef.current?.seekTo(sec);
      }
    },
    [linkedAudioPaths.length, dictation.phase, audioBarRef]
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
