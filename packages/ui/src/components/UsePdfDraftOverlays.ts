import type { PdfFreeTextSize, PdfInkColor, PdfRedactedPagePayload, PdfRegionRect } from "@veloom/shared";
import type * as pdfjsLib from "pdfjs-dist";
import { useCallback, useState } from "react";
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

export interface UsePdfDraftOverlaysOptions {
  pdfDoc: pdfjsLib.PDFDocumentProxy | null;
  currentPage: number;
  workbench: PdfWorkbenchController;
  onError: (message: string) => void;
}

export function usePdfDraftOverlays({ pdfDoc, currentPage, workbench, onError }: UsePdfDraftOverlaysOptions) {
  const [draftText, setDraftText] = useState("");
  const [fontSizePt, setFontSizePt] = useState<PdfFreeTextSize>(14);
  const [inkColor, setInkColor] = useState<PdfInkColor>("black");
  const [textItems, setTextItems] = useState<PdfFreeTextUiItem[]>([]);
  const [stampItems, setStampItems] = useState<PdfStampUiItem[]>([]);
  const [redactions, setRedactions] = useState<PdfRedactionUiItem[]>([]);

  const hasDraftOverlays = textItems.length > 0 || stampItems.length > 0 || redactions.length > 0;

  const clearAllDrafts = useCallback(() => {
    setTextItems([]);
    setStampItems([]);
    setRedactions([]);
  }, []);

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
      const img = new Image();
      const appendWithAspect = (aspect: number) => {
        const w = 0.24;
        const h = Math.max(0.05, Math.min(0.24, w / Math.max(0.4, aspect)));
        setStampItems((prev) => [
          ...prev,
          {
            id: nextDraftId("sig"),
            page: currentPage,
            rect: { x: 0.38, y: 0.72 - h * 0.5, w, h },
            dataBase64: dataUrlToPngBase64(dataUrl),
            mimeType: "image/png",
            dataUrl,
            aspect,
          },
        ]);
      };
      img.onload = () => appendWithAspect(img.naturalWidth / Math.max(1, img.naturalHeight));
      img.onerror = () => appendWithAspect(2.6);
      img.src = dataUrl;
    },
    [currentPage]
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
      if (textItems.length === 0) return false;
      const payload = textItems.map(({ page, x, y, text, fontSizePt: fs, color }) => ({
        page,
        x,
        y,
        text,
        fontSizePt: fs,
        color,
      }));
      const ok = await workbench.applyTextItems(payload, saveAsCopy);
      if (ok) {
        setTextItems([]);
        workbench.setActivePanel("none");
      }
      return ok;
    },
    [textItems, workbench]
  );

  const applyDraftStamps = useCallback(
    async (saveAsCopy: boolean) => {
      if (stampItems.length === 0) return false;
      const payload = stampItems.map(({ page, rect, dataBase64, mimeType }) => ({
        page,
        rect,
        dataBase64,
        mimeType,
      }));
      const ok = await workbench.applyStampItems(payload, saveAsCopy);
      if (ok) {
        setStampItems([]);
        workbench.setActivePanel("none");
      }
      return ok;
    },
    [stampItems, workbench]
  );

  const applyDraftRedactions = useCallback(
    async (saveAsCopy: boolean) => {
      if (!pdfDoc || redactions.length === 0) return false;
      const grouped = new Map<number, PdfRegionRect[]>();
      for (const item of redactions) {
        const list = grouped.get(item.page) ?? [];
        list.push(item.rect);
        grouped.set(item.page, list);
      }
      const redactedPages: PdfRedactedPagePayload[] = [];
      try {
        for (const [page, rects] of grouped.entries()) {
          const pngBase64 = await rasterizeRedactedPdfPage(pdfDoc, page, rects);
          redactedPages.push({ page, pngBase64 });
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        return false;
      }
      const ok = await workbench.applyRedactions(redactedPages, saveAsCopy);
      if (ok) {
        setRedactions([]);
        workbench.setActivePanel("none");
      }
      return ok;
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
    hasDraftOverlays,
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
