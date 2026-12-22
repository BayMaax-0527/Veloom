import { useSyncExternalStore } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { useT } from "../../app/UseLocale.js";
import { referenceNotice, references, removeReferences, subscribeReferences } from "./SurfaceReferences.js";
import styles from "./SurfaceReferenceBar.module.css";

export function SurfaceReferenceBar({ scope }: { scope: string }) {
  const { t } = useT();
  const items = useSyncExternalStore(subscribeReferences, () => references(scope));
  if (!items.length) return null;
  const notice = referenceNotice(items);
  return (
    <div className={styles.bar} role="group" aria-label={t("surface.refBarAria")} data-surface-references="">
      {notice && (
        <div className={styles.notice} role="status">
          {notice}
        </div>
      )}
      {items.map((item) => (
        <div key={item.id} className={styles.item}>
          <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
          <span title={item.summary + "\n" + item.payload}>
            {t("surface.refPrefix", { summary: item.summary })}
          </span>
          <button
            type="button"
            onClick={() => removeReferences(scope, [item])}
            title={t("surface.refCancelTitle")}
            aria-label={t("surface.refCancelAria", { summary: item.summary })}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      ))}
    </div>
  );
}
