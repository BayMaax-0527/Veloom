import { useSyncExternalStore } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { referenceNotice, references, removeReferences, subscribeReferences } from "./SurfaceReferences.js";
import styles from "./SurfaceReferenceBar.module.css";

export function SurfaceReferenceBar({ scope }: { scope: string }) {
  const items = useSyncExternalStore(subscribeReferences, () => references(scope));
  if (!items.length) return null;
  const notice = referenceNotice(items);
  return (
    <div className={styles.bar} role="group" aria-label="随下条消息发送的面板参数" data-surface-references="">
      {notice && (
        <div className={styles.notice} role="status">
          {notice}
        </div>
      )}
      {items.map((item) => (
        <div key={item.id} className={styles.item}>
          <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
          <span title={item.summary + "\n" + item.payload}>将引用 · {item.summary}</span>
          <button
            type="button"
            onClick={() => removeReferences(scope, [item])}
            title="取消引用，保留面板调整"
            aria-label={"取消引用 " + item.summary}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      ))}
    </div>
  );
}
