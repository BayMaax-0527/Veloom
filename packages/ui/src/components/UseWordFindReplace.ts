import { useCallback, useEffect, useMemo, useState } from "react";
import type { WordBlockPreview } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  applyWordReplaceAll,
  pushWordDraftState,
  type WordDraftHistory,
  type WordDraftState,
} from "./WordEditHelpers.js";

export interface WordSearchMatchEntry {
  blockId: string;
  rowIdx?: number;
  colIdx?: number;
}

export interface UseWordFindReplaceOptions {
  editMode: boolean;
  blocks: WordBlockPreview[];
  draftHistory: WordDraftHistory;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  mutateDraft: (updater: (next: WordDraftState) => void, coalesceKey?: string) => void;
  setDraftHistory: React.Dispatch<React.SetStateAction<WordDraftHistory>>;
  onAfterMutate: () => void;
}

export function useWordFindReplace({
  editMode,
  blocks,
  draftHistory,
  scrollContainerRef,
  mutateDraft,
  setDraftHistory,
  onAfterMutate,
}: UseWordFindReplaceOptions) {
  const { t } = useT();
  const toast = useFloatingToast();
  const [findOpen, setFindOpen] = useState(false);
  const [replaceOpenByShortcut, setReplaceOpenByShortcut] = useState(false);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [replaceValue, setReplaceValue] = useState("");
  const [includeHeadersFooters, setIncludeHeadersFooters] = useState(true);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const openFind = useCallback((expandReplace = false) => {
    setReplaceOpenByShortcut(expandReplace);
    setFindOpen(true);
    setFindFocusNonce((n) => n + 1);
  }, []);

  const toggleFind = useCallback(() => {
    setReplaceOpenByShortcut(false);
    setFindOpen((v) => !v);
    setFindFocusNonce((n) => n + 1);
  }, []);

  const matchEntries = useMemo<WordSearchMatchEntry[]>(() => {
    const q = findQuery.toLowerCase();
    if (!q.trim()) return [];
    const list: WordSearchMatchEntry[] = [];
    const sourceBlocks = editMode ? draftHistory.current.blocks : blocks;
    for (const blk of sourceBlocks) {
      const id = "uid" in blk ? blk.uid : blk.id;
      if (blk.type === "table" && blk.rows) {
        blk.rows.forEach((row, ri) => {
          row.forEach((cell, ci) => {
            if (cell.toLowerCase().includes(q)) list.push({ blockId: id, rowIdx: ri, colIdx: ci });
          });
        });
      } else if (blk.text.toLowerCase().includes(q)) {
        list.push({ blockId: id });
      }
    }
    return list;
  }, [blocks, draftHistory.current.blocks, editMode, findQuery]);

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery, editMode]);

  const activeSearchEntry = matchEntries[activeMatchIdx] ?? null;

  useEffect(() => {
    if (!findOpen || !activeSearchEntry) return;
    const host = scrollContainerRef.current;
    if (!host) return;
    const sel = editMode
      ? `[data-word-draft-uid="${activeSearchEntry.blockId}"]`
      : `[data-word-block-id="${activeSearchEntry.blockId}"]`;
    host.querySelector(sel)?.scrollIntoView?.({ block: "center" });
  }, [activeSearchEntry, editMode, findOpen, scrollContainerRef]);

  const handleReplaceCurrent = useCallback(() => {
    if (!editMode || !findQuery || !activeSearchEntry) return;
    const qLower = findQuery.toLowerCase();
    mutateDraft((draft) => {
      const target = draft.blocks.find((b) => b.uid === activeSearchEntry.blockId);
      if (!target) return;
      if (
        target.type === "table" &&
        target.rows &&
        activeSearchEntry.rowIdx !== undefined &&
        activeSearchEntry.colIdx !== undefined
      ) {
        const cell = target.rows[activeSearchEntry.rowIdx]?.[activeSearchEntry.colIdx] ?? "";
        const idx = cell.toLowerCase().indexOf(qLower);
        if (idx >= 0) {
          target.rows[activeSearchEntry.rowIdx]![activeSearchEntry.colIdx] =
            cell.slice(0, idx) + replaceValue + cell.slice(idx + findQuery.length);
          target.text = target.rows.map((r) => r.join(" | ")).join("\n");
        }
      } else {
        const idx = target.text.toLowerCase().indexOf(qLower);
        if (idx >= 0) {
          target.text = target.text.slice(0, idx) + replaceValue + target.text.slice(idx + findQuery.length);
        }
      }
    });
  }, [activeSearchEntry, editMode, findQuery, mutateDraft, replaceValue]);

  const handleReplaceAll = useCallback(() => {
    if (!editMode || !findQuery) return;
    const res = applyWordReplaceAll(draftHistory.current, findQuery, replaceValue, includeHeadersFooters);
    if (res.count === 0) {
      toast.info(t("sf.officeEdit.find.replacedCount", { count: 0 }));
      return;
    }
    setDraftHistory((prev) => pushWordDraftState(prev, res.state, true, null));
    toast.success(t("sf.officeEdit.find.replacedCount", { count: res.count }));
    onAfterMutate();
  }, [
    draftHistory.current,
    editMode,
    findQuery,
    includeHeadersFooters,
    onAfterMutate,
    replaceValue,
    setDraftHistory,
    t,
    toast,
  ]);

  const goPrev = useCallback(() => {
    setActiveMatchIdx((idx) =>
      matchEntries.length === 0 ? 0 : (idx - 1 + matchEntries.length) % matchEntries.length
    );
  }, [matchEntries.length]);

  const goNext = useCallback(() => {
    setActiveMatchIdx((idx) => (matchEntries.length === 0 ? 0 : (idx + 1) % matchEntries.length));
  }, [matchEntries.length]);

  return {
    findOpen,
    setFindOpen,
    replaceOpenByShortcut,
    findFocusNonce,
    findQuery,
    setFindQuery,
    replaceValue,
    setReplaceValue,
    includeHeadersFooters,
    setIncludeHeadersFooters,
    matchCount: matchEntries.length,
    activeMatchIdx,
    activeSearchEntry,
    openFind,
    toggleFind,
    goPrev,
    goNext,
    handleReplaceCurrent,
    handleReplaceAll,
  };
}
