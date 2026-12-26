import type { PdfRegionRect } from "@veloom/shared";
import type * as pdfjsLib from "pdfjs-dist";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildHitSnippet,
  type CachedPageText,
  computeMatchRects,
  extractPageSearchIndex,
  type PdfSearchHit,
} from "./PdfPreviewHelpers.js";

export interface UsePdfSearchOptions {
  pdfDoc: pdfjsLib.PDFDocumentProxy | null;
  pageTextCacheRef: React.RefObject<Map<number, CachedPageText>>;
  pageNumberRef: React.RefObject<number>;
  onJumpToPage: (pageNumber: number) => void;
}

export function usePdfSearch({ pdfDoc, pageTextCacheRef, pageNumberRef, onJumpToPage }: UsePdfSearchOptions) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const onJumpRef = useRef(onJumpToPage);
  onJumpRef.current = onJumpToPage;

  const resetSearchHits = useCallback(() => {
    setSearchHits([]);
    setActiveHitIdx(0);
  }, []);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!pdfDoc || !searchOpen || !q) {
      setSearchHits([]);
      setActiveHitIdx(0);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const hits: PdfSearchHit[] = [];
          const MAX_HITS = 250;
          for (let p = 1; p <= pdfDoc.numPages; p += 1) {
            if (cancelled) return;
            let cached = pageTextCacheRef.current.get(p);
            if (!cached) {
              cached = await extractPageSearchIndex(pdfDoc, p);
              pageTextCacheRef.current.set(p, cached);
            }
            let pos = 0;
            let pageHitSeq = 0;
            while (pos <= cached.lowerText.length - q.length) {
              const found = cached.lowerText.indexOf(q, pos);
              if (found === -1) break;
              const rects = computeMatchRects(cached, found, found + q.length);
              hits.push({
                id: `p${p}-h${++pageHitSeq}`,
                pageNumber: p,
                rects,
                snippet: buildHitSnippet(cached.fullText, found, q.length),
              });
              if (hits.length >= MAX_HITS) break;
              pos = found + Math.max(1, q.length);
            }
            if (hits.length >= MAX_HITS) break;
          }
          if (cancelled) return;
          setSearchHits(hits);
          if (hits.length > 0) {
            const firstFromHere = hits.findIndex((h) => h.pageNumber >= pageNumberRef.current);
            const nextIdx = firstFromHere >= 0 ? firstFromHere : 0;
            setActiveHitIdx(nextIdx);
            onJumpRef.current(hits[nextIdx]!.pageNumber);
          } else {
            setActiveHitIdx(0);
          }
        } finally {
          if (!cancelled) setSearching(false);
        }
      })();
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pdfDoc, searchOpen, searchQuery, pageTextCacheRef, pageNumberRef]);

  const jumpToSearchHit = useCallback(
    (delta: number) => {
      if (searchHits.length === 0) return;
      const nextIdx = (activeHitIdx + delta + searchHits.length) % searchHits.length;
      setActiveHitIdx(nextIdx);
      const hit = searchHits[nextIdx];
      if (hit) onJumpRef.current(hit.pageNumber);
    },
    [searchHits, activeHitIdx]
  );

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const activeHit = searchHits[activeHitIdx] ?? null;

  const searchRectsByPage = useMemo(() => {
    const map = new Map<number, Array<{ key: string; rect: PdfRegionRect; isActive: boolean }>>();
    if (!searchOpen || searchHits.length === 0) return map;
    searchHits.forEach((hit, idx) => {
      const isActive = idx === activeHitIdx;
      const list = map.get(hit.pageNumber) ?? [];
      hit.rects.forEach((rect, rIdx) => {
        list.push({ key: `${hit.id}-${rIdx}`, rect, isActive });
      });
      map.set(hit.pageNumber, list);
    });
    return map;
  }, [searchOpen, searchHits, activeHitIdx]);

  return {
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searching,
    searchHits,
    activeHitIdx,
    activeHit,
    searchInputRef,
    searchRectsByPage,
    openSearchBar,
    jumpToSearchHit,
    resetSearchHits,
  };
}
