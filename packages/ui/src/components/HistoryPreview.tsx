import { useState, useEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { HistoryPreviewEvent } from "@veloom/shared/Types.js";
import { useLocale } from "../app/UseLocale.js";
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
  const en = useLocale().startsWith("en");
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
    ["full", en ? "Full text" : "完整正文", item.full],
    ["summary", en ? "Local excerpt" : "本机摘录", item.summary],
    ["independent", en ? "Start fresh" : "独立开始", ""],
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
            {item.retryText !== undefined
              ? en
                ? "Review before resending"
                : "确认重新发送的内容"
              : en
                ? "Choose what to share"
                : "要带入哪些对话记录？"}
          </Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">
            {item.source} → <strong>{item.target}</strong>
          </Dialog.Description>
          <div className={styles.scroll}>
            {item.full && (
              <fieldset className={styles.group}>
                <legend className={styles.legend}>{en ? "History to share" : "要发送的历史"}</legend>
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
                        {value.length > item.limit ? (en ? " (too long)" : "（超限）") : ""}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {mode === "independent" ? (
              <p className={styles.note}>
                {en
                  ? "Earlier messages stay here. Future turns start from this message."
                  : "原记录留在当前对话，后续从本条消息开始。"}
              </p>
            ) : (
              <pre className={styles.preview}>{item[mode]}</pre>
            )}
            {item.retryText !== undefined && (
              <>
                <span className={styles.sectionTitle}>
                  {en ? "Resending this question" : "本次重新发送的问题"}
                </span>
                <pre className={styles.preview}>{item.retryText}</pre>
              </>
            )}
            {!!item.current.length && (
              <p className={styles.note}>
                {en ? "Sending now" : "本轮随消息发送"} · {item.current.join(en ? ", " : "、")}
              </p>
            )}
            {item.materials.length > 0 && (
              <fieldset className={styles.group}>
                <legend className={styles.legend}>
                  {en
                    ? "Past attachments · select unavailable items again in the composer"
                    : "历史附件 · 灰色项目需在输入框重新添加"}
                </legend>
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
            <p className={styles.note}>
              {en
                ? "Messages may contain quotes or file names. Tool permissions are separate."
                : "正文可能包含引用和文件名。工具权限需要另行审批。"}
            </p>
          </div>
          <div className="vl-dialog-footer">
            <button type="button" className="vl-modal-text-btn" onClick={() => void answer(false)}>
              {en ? "Cancel" : "取消"}
            </button>
            <button type="button" className="vl-modal-pill-btn is-primary" onClick={() => void answer(true)}>
              {en ? "Send" : "确认发送"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
