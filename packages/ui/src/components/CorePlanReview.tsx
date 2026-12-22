import type { I18nKey } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { PlanWorkRequest, PlanWorkReview } from "../../../shared/src/LoomPlanWork.js";
import { useT } from "../app/UseLocale.js";

const statusKeys: Record<PlanWorkReview["steps"][number]["status"], I18nKey> = {
  ready: "cc.plan.status.ready",
  blocked: "cc.plan.status.blocked",
  verified: "cc.plan.status.verified",
  uncertain: "cc.plan.status.uncertain",
  failed: "cc.plan.status.failed",
};
export function CorePlanReview({
  doc,
  p,
  disabled,
}: {
  doc: CoreDocument;
  p: CoreProposal;
  disabled: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<PlanWorkReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  async function run(op: PlanWorkRequest["op"], fileId?: string) {
    if (locked.current || disabled) return;
    locked.current = true;
    setBusy(true);
    setError("");
    if (op === "review") {
      setOpen(true);
      setReview(undefined);
    }
    try {
      const value = await getVeloomClient().loom2.core.planWork({
        op,
        id: doc.id,
        revision: doc.revision,
        proposal: p.id,
        basis: op === "review" ? undefined : review?.basis,
        fileId,
      });
      setReview(value);
    } catch (e) {
      setReview(undefined);
      setError(e instanceof Error ? e.message : t("cc.plan.checkFailed"));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const canProduce = review?.steps.some((s) => s.status === "ready") && review.status !== "accepted";
  return (
    <>
      <button
        className="vl-capsule-pill vl-capsule-primary"
        type="button"
        onClick={() => void run("review")}
        disabled={disabled || busy}
      >
        {t("cc.plan.produceReportBtn")}
      </button>
      <Dialog.Root
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            className="vl-dialog-content lc lc-modal lc-task-modal"
            aria-describedby={undefined}
          >
            <div className="lc-bar lc-modal-head">
              <Dialog.Title className="vl-dialog-title">{t("cc.plan.dialogTitle")}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label={t("cc.common.close")}
                  className="vl-settings-close"
                  disabled={busy}
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
            <div className="lc-scroll">
              {busy && <p role="status">{t("cc.plan.checking")}</p>}
              {error && (
                <p className="lc-alert" role="alert">
                  {error}
                </p>
              )}
              {review && (
                <>
                  {review.caution && (
                    <p className="lc-alert" role="alert">
                      {t("cc.plan.caution", { caution: review.caution })}
                    </p>
                  )}
                  <p>{t("cc.plan.intro")}</p>
                  <small>{review.directory}</small>
                  {review.steps.map((s) => (
                    <div className="lc-row" key={s.id}>
                      <div>
                        <b>{s.file}</b>
                        <div>
                          {t(statusKeys[s.status])} · {s.reason || s.label}
                        </div>
                        {s.hash && (
                          <small title={s.hash}>
                            {s.verifiedAt && new Date(s.verifiedAt).toLocaleString()} · SHA-256{" "}
                            {s.hash.slice(0, 12)}
                          </small>
                        )}
                      </div>
                      {s.status === "verified" && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn"
                          disabled={disabled || busy}
                          onClick={() => void run("reveal", s.id)}
                        >
                          {t("cc.plan.revealInFolder")}
                        </button>
                      )}
                    </div>
                  ))}
                  <h4>{t("cc.plan.metricsHeading")}</h4>
                  {review.values.map((v, i) => (
                    <p key={i}>
                      {v.label} · {v.metric} <b>{v.amount}</b>　<small>{v.source}</small>
                    </p>
                  ))}
                  {review.status === "review" && <p>{t("cc.plan.readyForReview")}</p>}
                  {review.status === "accepted" && (
                    <p>{t("cc.plan.acceptedAt", { time: new Date(review.acceptedAt!).toLocaleString() })}</p>
                  )}
                </>
              )}
            </div>
            <div className="lc-footer">
              {canProduce && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary lc-primary"
                  disabled={disabled || busy}
                  onClick={() => void run("produce")}
                >
                  {review?.approvedAt ? t("cc.plan.continueProduce") : t("cc.plan.approveProduce")}
                </button>
              )}
              {review?.status === "review" && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary lc-primary"
                  disabled={disabled || busy}
                  onClick={() => void run("accept")}
                >
                  {t("cc.plan.confirmAccept")}
                </button>
              )}
              {(error || review?.status === "partial") && (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={disabled || busy}
                  onClick={() => void run("review")}
                >
                  {t("cc.plan.recheck")}
                </button>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
