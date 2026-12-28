import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  applyPptReplaceAll,
  applyPptTableCellChange,
  clonePptSnapshot,
  collectPptFindMatches,
  type EditablePptSlide,
  type PptEditHistory,
  type PptEditSnapshot,
  replaceCaseInsensitiveFirst,
} from "./PptEditHelpers.js";

export interface UsePptFindReplaceOptions {
  currentSnapshot: PptEditSnapshot;
  currentSlides: EditablePptSlide[];
  slideIdx: number;
  setActiveIndex: (idx: number) => void;
  setNotesOpen: (open: boolean) => void;
  setHistory: React.Dispatch<React.SetStateAction<PptEditHistory>>;
  onClearError: () => void;
}

export function usePptFindReplace({
  currentSnapshot,
  currentSlides,
  slideIdx,
  setActiveIndex,
  setNotesOpen,
  setHistory,
  onClearError,
}: UsePptFindReplaceOptions) {
  const { t } = useT();
  const toast = useFloatingToast();
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [replaceValue, setReplaceValue] = useState("");
  const [includeNotesSearch, setIncludeNotesSearch] = useState(true);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const findMatches = useMemo(
    () => (findOpen ? collectPptFindMatches(currentSlides, findQuery, includeNotesSearch, true) : []),
    [currentSlides, findOpen, findQuery, includeNotesSearch]
  );

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery, includeNotesSearch]);

  const slideIdxRef = useRef(slideIdx);
  slideIdxRef.current = slideIdx;

  useEffect(() => {
    if (!findOpen) return;
    const clamped = findMatches.length > 0 ? Math.min(activeMatchIdx, findMatches.length - 1) : 0;
    const hit = findMatches[clamped];
    if (!hit) return;
    if (hit.slideIdx !== slideIdxRef.current) setActiveIndex(hit.slideIdx);
    if (hit.target === "notes") setNotesOpen(true);
  }, [activeMatchIdx, findMatches, findOpen, setActiveIndex, setNotesOpen]);

  const handleReplaceCurrent = useCallback(() => {
    if (!findQuery || findMatches.length === 0) return;
    const idx = Math.min(activeMatchIdx, findMatches.length - 1);
    const hit = findMatches[idx]!;
    setHistory((prev) => {
      const next = clonePptSnapshot(prev.current);
      const slide = next.slides[hit.slideIdx];
      if (!slide) return prev;
      if (hit.target === "notes") {
        slide.notes = replaceCaseInsensitiveFirst(slide.notes, findQuery, replaceValue);
      } else if (
        hit.target === "table" &&
        hit.blockId &&
        hit.rowIndex !== undefined &&
        hit.colIndex !== undefined
      ) {
        const block = slide.blocks.find((b) => b.id === hit.blockId);
        const cur = block?.rows?.[hit.rowIndex]?.[hit.colIndex] ?? "";
        applyPptTableCellChange(
          slide,
          hit.blockId,
          hit.rowIndex,
          hit.colIndex,
          replaceCaseInsensitiveFirst(cur, findQuery, replaceValue)
        );
      } else if (hit.blockId) {
        const block = slide.blocks.find((b) => b.id === hit.blockId);
        if (block) {
          block.text = replaceCaseInsensitiveFirst(block.text, findQuery, replaceValue);
          if (block.kind === "title") slide.title = block.text.split("\n")[0]?.trim() || slide.title;
        }
      }
      return {
        current: next,
        undoStack: [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)],
        redoStack: [],
        lastCoalesceKey: null,
      };
    });
    onClearError();
  }, [activeMatchIdx, findMatches, findQuery, onClearError, replaceValue, setHistory]);

  const handleReplaceAll = useCallback(() => {
    if (!findQuery) return;
    const res = applyPptReplaceAll(currentSnapshot, findQuery, replaceValue, includeNotesSearch);
    if (res.count === 0) return;
    setHistory((prev) => ({
      current: res.next,
      undoStack: [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)],
      redoStack: [],
      lastCoalesceKey: null,
    }));
    toast.success(t("sf.officeEdit.find.replacedCount", { count: res.count }));
    onClearError();
  }, [currentSnapshot, findQuery, includeNotesSearch, onClearError, replaceValue, setHistory, t, toast]);

  return {
    findOpen,
    setFindOpen,
    findFocusNonce,
    openFind: () => {
      setFindOpen(true);
      setFindFocusNonce((n) => n + 1);
    },
    toggleFind: () => {
      setFindOpen((v) => !v);
      setFindFocusNonce((n) => n + 1);
    },
    findQuery,
    setFindQuery,
    replaceValue,
    setReplaceValue,
    includeNotesSearch,
    setIncludeNotesSearch,
    matchCount: findMatches.length,
    activeMatchIdx: Math.min(activeMatchIdx, Math.max(0, findMatches.length - 1)),
    prevMatch: () =>
      setActiveMatchIdx((i) =>
        findMatches.length === 0 ? 0 : (i - 1 + findMatches.length) % findMatches.length
      ),
    nextMatch: () => setActiveMatchIdx((i) => (findMatches.length === 0 ? 0 : (i + 1) % findMatches.length)),
    handleReplaceCurrent,
    handleReplaceAll,
  };
}
