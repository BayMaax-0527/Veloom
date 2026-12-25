import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  appendDictationSegmentToMarkdown,
  parseLinkedAudioPaths,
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
  const richBufferRef = useRef<Array<{ text: string; offsetSec: number }>>([]);
  const [bufferedSegmentPreview, setBufferedSegmentPreview] = useState<string | null>(null);
  const isRichModeRef = useRef(isRichMode);
  isRichModeRef.current = isRichMode;

  const applyDictationDraft = useCallback(
    (next: string) => {
      const ta = textareaRef.current;
      const preserveCaret =
        Boolean(ta) && (mode === "edit" || mode === "split") && document.activeElement === ta;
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
    [mode, setLocalDraft, textareaRef]
  );

  const flushRichDictationBuffer = useCallback(() => {
    if (richBufferRef.current.length === 0) return;
    const queued = richBufferRef.current.splice(0);
    setBufferedSegmentPreview(null);
    let next = currentDraftRef.current;
    for (const seg of queued) {
      next = appendDictationSegmentToMarkdown(next, seg.text, seg.offsetSec, t("mr.dictation.sectionTitle"));
    }
    applyDictationDraft(next);
  }, [applyDictationDraft, currentDraftRef, t]);

  useEffect(() => {
    if (!isRichMode) flushRichDictationBuffer();
  }, [isRichMode, flushRichDictationBuffer]);

  const dictation = useDocDictation({
    enabled: Boolean(isMarkdown && !managed && documentFilePath && projectRoot),
    documentFilePath,
    projectRoot,
    getDraft: () => currentDraftRef.current,
    applyDraftUpdate: applyDictationDraft,
    onSegment: ({ text, offsetSec }) => {
      const richFocused =
        isRichModeRef.current && Boolean(richRef.current?.getHostElement()?.contains(document.activeElement));
      if (richFocused) {
        // Buffer live transcript while user is actively typing/composing in Rich mode so cursor & IME never jump.
        richBufferRef.current.push({ text, offsetSec });
        setBufferedSegmentPreview(text);
        return;
      }
      const next = appendDictationSegmentToMarkdown(
        currentDraftRef.current,
        text,
        offsetSec,
        t("mr.dictation.sectionTitle")
      );
      applyDictationDraft(next);
    },
    onPauseOrStop: flushRichDictationBuffer,
    onNotice: (msg) => flashToast(msg, 3200),
  });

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

  const handleBodyBlurCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (
        richBufferRef.current.length > 0 &&
        !bodyHostRef.current?.contains(event.relatedTarget as Node | null)
      ) {
        flushRichDictationBuffer();
      }
    },
    [bodyHostRef, flushRichDictationBuffer]
  );

  return {
    dictation,
    linkedAudioPaths,
    bufferedSegmentPreview,
    handleTimestampClick,
    handleBodyBlurCapture,
  };
}
