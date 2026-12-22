import { formatLocaleDateTime, t } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useRef, useState } from "react";
import type { CoreDocument, MatterRecheck } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

export async function recheckSaved(item: MatterRecheck) {
  const result = await getVeloomClient().loom2.core.recheck(item);
  if (result.status !== "completed") {
    throw Error(
      result.status === "cancelled"
        ? t("cm.recheck.cancelled")
        : result.issues[0] || t("cm.recheck.incomplete")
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
  const { t: tr } = useT();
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
      pushFloatingToast(tr("cm.recheck.doneToast"));
    } catch (e) {
      pushFloatingToast(formatIpcError(e, tr("cm.recheck.failedToast")), { tone: "error" });
    } finally {
      try {
        await onRefresh();
      } catch {
        pushFloatingToast(tr("cm.recheck.refreshFailedToast"), { tone: "error" });
      }
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="lc-bar">
      <small>{tr("cm.recheck.scopeNote", { time: date.format(Date.parse(item.readAt)) })}</small>
      <button
        className="vl-modal-pill-btn"
        type="button"
        disabled={disabled || busy}
        onClick={() => void check(item)}
      >
        {busy ? tr("cm.recheck.checkingBtn") : tr("cm.recheck.checkOnlyBtn")}
      </button>
    </div>
  );
}
