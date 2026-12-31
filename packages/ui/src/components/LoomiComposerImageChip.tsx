import { X } from "lucide-react";
import { useState } from "react";
import type { LoomiAttachment } from "../app/UseLoomiDrafts.js";
import { useT } from "../app/UseLocale.js";
import { ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import { disposeImageAnnotateDraft, type RasterizedImageResult } from "./ImageAnnotateTypes.js";
import styles from "./LoomiComposer.module.css";

export type LoomiImageAttachment = Extract<LoomiAttachment, { kind: "image" }>;

export function LoomiComposerImageChip({
  item,
  disabled,
  onUpdate,
  onRemove,
}: {
  item: LoomiImageAttachment;
  disabled: boolean;
  onUpdate: (id: string, edited: Pick<RasterizedImageResult, "dataBase64" | "mimeType" | "size">) => void;
  onRemove: (item: LoomiImageAttachment) => void;
}) {
  const { t } = useT();
  const [annotating, setAnnotating] = useState(false);
  const src = `data:${item.mimeType};base64,${item.dataBase64}`;

  return (
    <>
      <div className={styles.imageChip}>
        <button
          type="button"
          className={styles.imageThumbBtn}
          disabled={disabled}
          title={t("cm.att.clickAnnotateOrRedactTitle", { name: item.name })}
          aria-label={t("cm.att.clickAnnotateOrRedactAria", { name: item.name })}
          onClick={() => setAnnotating(true)}
        >
          <img src={src} alt={item.name} />
        </button>
        <button
          type="button"
          className={styles.imageRemoveBtn}
          aria-label={t("lc.comp.removeItem", { name: item.name })}
          disabled={disabled}
          onClick={() => {
            disposeImageAnnotateDraft(item.id);
            onRemove(item);
          }}
        >
          <X size={13} />
        </button>
      </div>
      {annotating && (
        <ImageAnnotateLightbox
          mode="compose"
          src={src}
          alt={item.name}
          attachmentId={item.id}
          mimeType={item.mimeType}
          onClose={() => setAnnotating(false)}
          onSaveComposeEdit={(edited) => onUpdate(item.id, edited)}
        />
      )}
    </>
  );
}
