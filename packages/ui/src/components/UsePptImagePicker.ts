import type React from "react";
import { useCallback, useRef } from "react";
import { useT } from "../app/UseLocale.js";
import { clonePptSnapshot, type EditablePptSlide, type PptEditHistory } from "./PptEditHelpers.js";

const MAX_PPT_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_PPT_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export function usePptImagePicker(params: {
  currentSlide: EditablePptSlide | undefined;
  setHistory: React.Dispatch<React.SetStateAction<PptEditHistory>>;
  setSaveError: (msg: string) => void;
}) {
  const { currentSlide, setHistory, setSaveError } = params;
  const { t } = useT();
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingImageBlockIdRef = useRef<string | null>(null);

  const handleRequestReplaceImage = useCallback((blockId: string) => {
    pendingImageBlockIdRef.current = blockId;
    if (imageInputRef.current) {
      imageInputRef.current.value = "";
      imageInputRef.current.click();
    }
  }, []);

  const handleImageFilePicked = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      const blockId = pendingImageBlockIdRef.current;
      pendingImageBlockIdRef.current = null;
      if (!file || !blockId || !currentSlide) return;
      if (!ALLOWED_PPT_IMAGE_MIMES.has(file.type)) {
        setSaveError(t("sf.officeEdit.pptx.invalidImageType"));
        return;
      }
      if (file.size > MAX_PPT_IMAGE_BYTES) {
        setSaveError(t("sf.officeEdit.pptx.imageTooLarge"));
        return;
      }
      const targetSlideUid = currentSlide.uid;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma < 0) return;
        const dataBase64 = result.slice(comma + 1);
        const mimeType = file.type as "image/png" | "image/jpeg" | "image/webp";
        const coalesceKey = `img:${targetSlideUid}:${blockId}:${Date.now()}`;
        setHistory((prev) => {
          const next = clonePptSnapshot(prev.current);
          const sl = next.slides.find((s) => s.uid === targetSlideUid);
          if (!sl) return prev;
          const target = sl.blocks.find((b) => b.id === blockId);
          if (!target || target.kind !== "image") return prev;
          target.imageDataUrl = result;
          target.pendingImageReplace = { dataBase64, mimeType };
          return {
            current: next,
            undoStack: [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)],
            redoStack: [],
            lastCoalesceKey: coalesceKey,
          };
        });
        setSaveError("");
      };
      reader.readAsDataURL(file);
    },
    [currentSlide, setHistory, setSaveError, t]
  );

  return {
    imageInputRef,
    handleRequestReplaceImage,
    handleImageFilePicked,
  };
}
