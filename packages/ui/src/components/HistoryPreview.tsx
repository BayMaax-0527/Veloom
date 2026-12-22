import { useState, useEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { HistoryPreviewEvent } from "@veloom/shared/Types.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./HistoryPreview.module.css";

export function HistoryPreview() {
  const [queue, setQueue] = useState<HistoryPreviewEvent[]>([]);
  useEffect(() => {
    const client = tryGetVeloomClient();
    if (!client?.chat?.onEvent) return;
    return client.chat.onEvent((event) => {
      if (event.type === "history_preview") setQueue((q) => [...q, event]);
      if (event.type === "permission_resolved")
        setQueue((q) => q.filter((item) => item.requestId !== event.requestId));
    });
  }, []);
  const item = queue[0];
  return item ? (
    <Handoff
      key={item.requestId}
      item={item}
      dismiss={() => setQueue((q) => q.filter((e) => e.requestId !== item.requestId))}
    />
  ) : null;
}
function Handoff({ item, dismiss }: { item: HistoryPreviewEvent; dismiss: () => void }) {
  const { t } = useT();
  const [mode, select] = useState<"full" | "summary" | "independent">(
    !item.full
      ? "independent"
      : item.full.length <= item.limit
        ? "full"
        : item.summary.length <= item.limit
          ? "summary"
          : "independent"
  );
  const [selected, setSelected] = useState<string[]>([]);
  const pending = useRef(false);
  const answer = async (allow: boolean) => {
    if (pending.current) return;
    pending.current = true;
    try {
      await tryGetVeloomClient()?.chat?.respondPermission(
        item.requestId,
        allow ? JSON.stringify({ mode, selected }) : null
      );
      dismiss();
    } finally {
      pending.current = false;
    }
  };
  const options = [
    ["full", t("cm.handoff.modeFull"), item.full],
    ["summary", t("cm.handoff.modeSummary"), item.summary],
    ["independent", t("cm.handoff.modeIndependent"), ""],
  ] as const;
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) void answer(false);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className={"vl-dialog-content " + styles.panel}>
          <Dialog.Title className="vl-dialog-title">
            {item.retryText !== undefined ? t("cm.handoff.titleResend") : t("cm.handoff.titleShare")}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {item.source} → <strong>{item.target}</strong>
          </Dialog.Description>
          <div className={styles.scroll}>
            {item.full && (
              <fieldset className={styles.group}>
                <legend className={styles.legend}>{t("cm.handoff.historyLegend")}</legend>
                <div className={styles.modes}>
                  {options.map(([key, label, value]) => (
                    <label key={key} className={styles.modeOption}>
                      <input
                        type="radio"
                        name="history"
                        checked={mode === key}
                        disabled={value.length > item.limit}
                        onChange={() => select(key)}
                      />
                      <span>
                        {label}
                        {value.length > item.limit ? t("cm.handoff.tooLongSuffix") : ""}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {mode === "independent" ? (
              <p className={styles.note}>{t("cm.handoff.independentNote")}</p>
            ) : (
              <pre className={styles.preview}>{item[mode]}</pre>
            )}
            {item.retryText !== undefined && (
              <>
                <span className={styles.sectionTitle}>{t("cm.handoff.resendingQuestion")}</span>
                <pre className={styles.preview}>{item.retryText}</pre>
              </>
            )}
            {!!item.current.length && (
              <p className={styles.note}>
                {t("cm.handoff.sendingNow", { items: item.current.join(t("cm.common.listSep")) })}
              </p>
            )}
            {item.materials.length > 0 && (
              <fieldset className={styles.group}>
                <legend className={styles.legend}>{t("cm.handoff.pastAttachmentsLegend")}</legend>
                <div className={styles.materialList}>
                  {item.materials.map((a) => (
                    <label key={a.id} className={styles.materialItem}>
                      <input
                        type="checkbox"
                        disabled={!a.selectable || mode !== "full"}
                        checked={mode === "full" && selected.includes(a.id)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked ? [...selected, a.id] : selected.filter((id) => id !== a.id)
                          )
                        }
                      />
                      <span>{a.name}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            <p className={styles.note}>{t("cm.handoff.footerNote")}</p>
          </div>
          <div className="vl-dialog-footer">
            <button type="button" className="vl-modal-text-btn" onClick={() => void answer(false)}>
              {t("common.cancel")}
            </button>
            <button type="button" className="vl-modal-pill-btn is-primary" onClick={() => void answer(true)}>
              {t("cm.handoff.confirmSend")}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
