import type { PdfFreeTextSize, PdfInkColor, PdfRedactedPagePayload, PdfRegionRect } from "@veloom/shared";
import type * as pdfjsLib from "pdfjs-dist";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AutoSaveScope, registerAutoSaveFlush } from "./AutoSaveRegistry.js";
import type { PdfDraftPageItem } from "./PdfPageThumbRail.js";
import { rasterizeRedactedPdfPage } from "./PdfRedactionRasterizer.js";
import type { PdfRedactionUiItem } from "./PdfRedactPanel.js";
import type { PdfStampUiItem } from "./PdfSignaturePanel.js";
import { dataUrlToPngBase64 } from "./PdfSignatureStorage.js";
import type { PdfFreeTextUiItem } from "./PdfTextInspector.js";
import type { PdfWorkbenchController } from "./UsePdfWorkbench.js";

let pdfDraftSeq = 0;
function nextDraftId(prefix: string): string {
  pdfDraftSeq += 1;
  return `${prefix}-${pdfDraftSeq}`;
}

function buildIdentityPageDraft(numPages: number): PdfDraftPageItem[] {
  return Array.from({ length: Math.max(0, numPages) }, (_, i) => ({ origPage: i + 1, rotation: 0 }));
}

export interface UsePdfDraftOverlaysOptions {
  pdfDoc: pdfjsLib.PDFDocumentProxy | null;
  numPages?: number;
  reloadNonce?: number;
  currentPage: number;
  workbench: PdfWorkbenchController;
  isEditable?: boolean;
  compact?: boolean;
  filePath?: string;
  autoSaveScope?: AutoSaveScope;
  onDirtyChange?: (dirty: boolean) => void;
  onError: (message: string) => void;
}

export function usePdfDraftOverlays({
  pdfDoc,
  numPages = 0,
  reloadNonce = 0,
  currentPage,
  workbench,
  isEditable = false,
  compact = false,
  filePath,
  autoSaveScope,
  onDirtyChange,
  onError,
}: UsePdfDraftOverlaysOptions) {
  const [draftText, setDraftText] = useState("");
  const [fontSizePt, setFontSizePt] = useState<PdfFreeTextSize>(14);
  const [inkColor, setInkColor] = useState<PdfInkColor>("black");
  const [textItems, setTextItems] = useState<PdfFreeTextUiItem[]>([]);
  const [stampItems, setStampItems] = useState<PdfStampUiItem[]>([]);
  const [redactions, setRedactions] = useState<PdfRedactionUiItem[]>([]);
  const pageSyncKey = `${numPages}:${reloadNonce}`;
  const [pageDraftState, setPageDraftState] = useState<{ key: string; items: PdfDraftPageItem[] }>(() => ({
    key: pageSyncKey,
    items: buildIdentityPageDraft(numPages),
  }));
  const pageDraft = useMemo(
    () => (pageDraftState.key === pageSyncKey ? pageDraftState.items : buildIdentityPageDraft(numPages)),
    [numPages, pageDraftState, pageSyncKey]
  );

  const setPageDraft: React.Dispatch<React.SetStateAction<PdfDraftPageItem[]>> = useCallback(
    (updater) => {
      setPageDraftState((prev) => {
        const base = prev.key === pageSyncKey ? prev.items : buildIdentityPageDraft(numPages);
        const next = typeof updater === "function" ? updater(base) : updater;
        return { key: pageSyncKey, items: next };
      });
    },
    [numPages, pageSyncKey]
  );

  const mountedRef = useRef(true);
  const activeDocRef = useRef(pdfDoc);
  activeDocRef.current = pdfDoc;
  const redactingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pagesDirty = useMemo(() => {
    if (numPages <= 0) return false;
    if (pageDraft.length !== numPages) return true;
    return pageDraft.some((item, idx) => item.origPage !== idx + 1 || item.rotation !== 0);
  }, [pageDraft, numPages]);

  const hasDraftOverlays = textItems.length > 0 || stampItems.length > 0 || redactions.length > 0;
  const hasUnsavedDrafts = isEditable && workbench.editMode && (pagesDirty || hasDraftOverlays);
  const hasUnsavedDraftsRef = useRef(hasUnsavedDrafts);
  hasUnsavedDraftsRef.current = hasUnsavedDrafts;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    onDirtyChangeRef.current?.(hasUnsavedDrafts);
  }, [hasUnsavedDrafts]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (!isEditable) return;
    const scope: AutoSaveScope =
      autoSaveScope ?? (compact ? (filePath ? `workbench:${filePath}` : "workbench") : "space");
    return registerAutoSaveFlush(() => Promise.resolve(!hasUnsavedDraftsRef.current), scope);
  }, [autoSaveScope, compact, filePath, isEditable]);

  const resetPageDraft = useCallback(
    (count = numPages) => {
      setPageDraftState({ key: pageSyncKey, items: buildIdentityPageDraft(count) });
    },
    [numPages, pageSyncKey]
  );

  const clearAllDrafts = useCallback(() => {
    hasUnsavedDraftsRef.current = false;
    setTextItems([]);
    setStampItems([]);
    setRedactions([]);
    setPageDraftState({ key: pageSyncKey, items: buildIdentityPageDraft(numPages) });
    onDirtyChangeRef.current?.(false);
  }, [numPages, pageSyncKey]);

  const placeText = useCallback(
    (page: number, x: number, y: number) => {
      const content = draftText.trim();
      if (!content) return;
      setTextItems((prev) => [
        ...prev,
        { id: nextDraftId("txt"), page, x, y, text: content, fontSizePt, color: inkColor },
      ]);
    },
    [draftText, fontSizePt, inkColor]
  );

  const moveText = useCallback((id: string, x: number, y: number) => {
    setTextItems((prev) => prev.map((item) => (item.id === id ? { ...item, x, y } : item)));
  }, []);

  const removeText = useCallback((id: string) => {
    setTextItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const placeSignature = useCallback(
    (dataUrl: string) => {
      const targetPage = currentPage;
      const targetDoc = pdfDoc;
      const pageAspectPromise = targetDoc
        ? targetDoc
            .getPage(targetPage)
            .then((page) => {
              const vp = page.getViewport({ scale: 1 });
              return vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 1;
            })
            .catch(() => 1)
        : Promise.resolve(1);
      const img = new Image();
      const appendWithAspect = (imgAspect: number) => {
        void pageAspectPromise.then((pageAspect) => {
          if (!mountedRef.current || activeDocRef.current !== targetDoc) return;
          const safeImgAspect = Math.max(0.4, imgAspect);
          const safePageAspect = Math.max(0.2, pageAspect);
          const w = 0.24;
          const h = Math.max(0.03, Math.min(0.24, (w * safePageAspect) / safeImgAspect));
          const normalizedAspect = safeImgAspect / safePageAspect;
          setStampItems((prev) => [
            ...prev,
            {
              id: nextDraftId("sig"),
              page: targetPage,
              rect: { x: 0.38, y: 0.72 - h * 0.5, w, h },
              dataBase64: dataUrlToPngBase64(dataUrl),
              mimeType: "image/png",
              dataUrl,
              aspect: normalizedAspect,
            },
          ]);
        });
      };
      img.onload = () => appendWithAspect(img.naturalWidth / Math.max(1, img.naturalHeight));
      img.onerror = () => appendWithAspect(2.6);
      img.src = dataUrl;
    },
    [currentPage, pdfDoc]
  );

  const moveStamp = useCallback((id: string, rect: PdfRegionRect) => {
    setStampItems((prev) => prev.map((item) => (item.id === id ? { ...item, rect } : item)));
  }, []);

  const removeStamp = useCallback((id: string) => {
    setStampItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const addRedaction = useCallback((page: number, rect: PdfRegionRect) => {
    setRedactions((prev) => [...prev, { id: nextDraftId("red"), page, rect }]);
  }, []);

  const removeRedaction = useCallback((id: string) => {
    setRedactions((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const applyDraftTexts = useCallback(
    async (saveAsCopy: boolean) => {
      if (textItems.length === 0 || workbench.saving) return false;
      const targetDoc = pdfDoc;
      const payload = textItems.map(({ page, x, y, text, fontSizePt: fs, color }) => ({
        page,
        x,
        y,
        text,
        fontSizePt: fs,
        color,
      }));
      const ok = await workbench.applyTextItems(payload, saveAsCopy);
      if (ok && mountedRef.current && activeDocRef.current === targetDoc) {
        setTextItems([]);
        workbench.setActivePanel("none");
      }
      return ok;
    },
    [pdfDoc, textItems, workbench]
  );

  const applyDraftStamps = useCallback(
    async (saveAsCopy: boolean) => {
      if (stampItems.length === 0 || workbench.saving) return false;
      const targetDoc = pdfDoc;
      const payload = stampItems.map(({ page, rect, dataBase64, mimeType }) => ({
        page,
        rect,
        dataBase64,
        mimeType,
      }));
      const ok = await workbench.applyStampItems(payload, saveAsCopy);
      if (ok && mountedRef.current && activeDocRef.current === targetDoc) {
        setStampItems([]);
        workbench.setActivePanel("none");
      }
      return ok;
    },
    [pdfDoc, stampItems, workbench]
  );

  const applyDraftRedactions = useCallback(
    async (saveAsCopy: boolean) => {
      if (!pdfDoc || redactions.length === 0 || redactingRef.current || workbench.saving) return false;
      const targetDoc = pdfDoc;
      redactingRef.current = true;
      workbench.setPreparing(true);
      try {
        const grouped = new Map<number, PdfRegionRect[]>();
        for (const item of redactions) {
          const list = grouped.get(item.page) ?? [];
          list.push(item.rect);
          grouped.set(item.page, list);
        }
        const redactedPages: PdfRedactedPagePayload[] = [];
        try {
          for (const [page, rects] of grouped.entries()) {
            const pngBase64 = await rasterizeRedactedPdfPage(targetDoc, page, rects);
            if (!mountedRef.current || activeDocRef.current !== targetDoc) return false;
            redactedPages.push({ page, pngBase64 });
          }
        } catch (err) {
          if (mountedRef.current && activeDocRef.current === targetDoc) {
            onError(err instanceof Error ? err.message : String(err));
          }
          return false;
        }
        const ok = await workbench.applyRedactions(redactedPages, saveAsCopy);
        if (ok && mountedRef.current && activeDocRef.current === targetDoc) {
          setRedactions([]);
          workbench.setActivePanel("none");
        }
        return ok;
      } finally {
        redactingRef.current = false;
        if (mountedRef.current) workbench.setPreparing(false);
      }
    },
    [onError, pdfDoc, redactions, workbench]
  );

  return {
    draftText,
    setDraftText,
    fontSizePt,
    setFontSizePt,
    inkColor,
    setInkColor,
    textItems,
    setTextItems,
    stampItems,
    setStampItems,
    redactions,
    setRedactions,
    pageDraft,
    setPageDraft,
    pagesDirty,
    resetPageDraft,
    hasDraftOverlays,
    hasUnsavedDrafts,
    clearAllDrafts,
    placeText,
    moveText,
    removeText,
    placeSignature,
    moveStamp,
    removeStamp,
    addRedaction,
    removeRedaction,
    applyDraftTexts,
    applyDraftStamps,
    applyDraftRedactions,
  };
}
