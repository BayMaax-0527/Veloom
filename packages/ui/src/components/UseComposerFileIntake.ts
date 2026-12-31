import type { PromptAttachment } from "@veloom/shared/Types.js";
import { type DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { extractDroppedPayload, installDocumentDropEvents, isOsPathDropTransfer } from "./ChatAttachments.js";
import { MAX_IMAGE_BYTES, readFileAsImageAttachment } from "./ComposerHelpers.js";

interface ComposerFileIntakeParams {
  acceptDocumentDrop: boolean;
  canAcceptDrop: boolean;
  projectRoot: string | null;
  mergeIncomingAttachments: (incoming: PromptAttachment[], warnings?: string[]) => void;
  showToast: (text: string) => void;
}

export function useComposerFileIntake({
  acceptDocumentDrop,
  canAcceptDrop,
  projectRoot,
  mergeIncomingAttachments,
  showToast,
}: ComposerFileIntakeParams) {
  const { t } = useT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const intakeFiles = useCallback(
    async (files: FileList | File[], extraPaths: string[] = []) => {
      const arr = Array.from(files ?? []);
      if (arr.length === 0 && extraPaths.length === 0) return;
      if (!canAcceptDrop) {
        showToast(t("cc.composer.cannotAttachNow"));
        return;
      }

      const resolveDroppedFiles = tryGetVeloomClient()?.files?.resolveDroppedFiles;
      if (typeof resolveDroppedFiles === "function") {
        try {
          const res = await resolveDroppedFiles(arr, projectRoot, extraPaths);
          mergeIncomingAttachments(res.attachments ?? [], res.warnings ?? []);
          return;
        } catch (err) {
          showToast(err instanceof Error ? err.message : t("cc.composer.attachFailed"));
          return;
        }
      }

      // Fallback when running outside Electron preload
      const added: PromptAttachment[] = [];
      const warnings: string[] = [];
      for (const file of arr) {
        if (file.type.startsWith("image/")) {
          if (file.size > MAX_IMAGE_BYTES) {
            warnings.push(t("cc.composer.imageTooLarge", { name: file.name }));
            continue;
          }
          const att = await readFileAsImageAttachment(file);
          if (att) added.push(att);
        } else {
          warnings.push(
            t("cc.composer.missingLocalPath", { name: file.name || t("cc.composer.genericFile") })
          );
        }
      }
      mergeIncomingAttachments(added, warnings);
    },
    [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast, t]
  );

  const handlePickLocalFiles = useCallback(async () => {
    if (!canAcceptDrop) {
      showToast(t("cc.composer.cannotAttachNow"));
      return;
    }
    const pickLocalAttachments = tryGetVeloomClient()?.files?.pickLocalAttachments;
    if (typeof pickLocalAttachments === "function") {
      try {
        const res = await pickLocalAttachments(projectRoot);
        if (res && (res.attachments.length > 0 || res.warnings.length > 0)) {
          mergeIncomingAttachments(res.attachments, res.warnings);
        }
        return;
      } catch (err) {
        showToast(err instanceof Error ? err.message : t("cc.composer.pickFilesFailed"));
        return;
      }
    }
    fileInputRef.current?.click();
  }, [canAcceptDrop, mergeIncomingAttachments, projectRoot, showToast, t]);

  useEffect(() => {
    return installDocumentDropEvents({
      enabled: acceptDocumentDrop,
      canAcceptDrop,
      onDropFiles: (files, extraPaths) => {
        void intakeFiles(files, extraPaths);
      },
      setDragActive,
    });
  }, [acceptDocumentDrop, canAcceptDrop, intakeFiles]);

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    if (acceptDocumentDrop || !isOsPathDropTransfer(e.dataTransfer)) return;
    e.preventDefault();
    if (!dragActive) setDragActive(true);
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    if (acceptDocumentDrop || e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragActive(false);
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    if (acceptDocumentDrop) return;
    if (!isOsPathDropTransfer(e.dataTransfer)) return;
    e.preventDefault();
    setDragActive(false);
    const { files, extraPaths } = extractDroppedPayload(e.dataTransfer);
    if (files.length > 0 || extraPaths.length > 0) {
      void intakeFiles(files, extraPaths);
    }
  }

  return {
    dragActive,
    boxDropHandlers: { onDragOver, onDragLeave, onDrop },
    intakeFiles,
    handlePickLocalFiles,
    fileInputRef,
  };
}
