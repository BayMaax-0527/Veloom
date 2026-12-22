import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useRef, useState } from "react";
import type { CoreDocument, MatterRecheck } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

export async function recheckSaved(item: MatterRecheck) {
  const result = await getVeloomClient().loom2.core.recheck(item);
  if (result.status !== "completed") {
    throw Error(
      result.status === "cancelled"
        ? "已停止核对，本人记录已保留。"
        : result.issues[0] || "尚未完成核对，请更新脉络后再看。"
    );
  }
}

const date = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }),
};

export function CoreRecheck({
  doc,
  disabled,
  onRefresh,
}: {
  doc: CoreDocument;
  disabled: boolean;
  onRefresh(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const item = doc.recheck;
  if (
    !item ||
    item.id !== doc.id ||
    item.revision !== doc.revision ||
    doc.status !== "pending" ||
    !Number.isFinite(Date.parse(item.readAt))
  )
    return null;
  async function check(target: MatterRecheck) {
    if (disabled || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      if (!(await flushAllAutoSaves("loom"))) return;
      await recheckSaved(target);
      pushFloatingToast("已按这件事的已读依据重新核对。");
    } catch (e) {
      pushFloatingToast(formatIpcError(e, "核对未完成，记录已保留。"), { tone: "error" });
    } finally {
      try {
        await onRefresh();
      } catch {
        pushFloatingToast("未能刷新事项，请重新打开。", { tone: "error" });
      }
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="lc-bar">
      <small>只用 {date.format(Date.parse(item.readAt))} 已读材料和本人的补充，可调用所选模型。</small>
      <button
        className="vl-modal-pill-btn"
        type="button"
        disabled={disabled || busy}
        onClick={() => void check(item)}
      >
        {busy ? "正在核对…" : "只核对这一项"}
      </button>
    </div>
  );
}
