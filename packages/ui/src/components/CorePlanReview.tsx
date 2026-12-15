import { getVeloomClient } from "../services/VeloomClient.js";
import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { PlanWorkRequest, PlanWorkReview } from "../../../shared/src/LoomPlanWork.js";

const labels = {
  ready: "待制作",
  blocked: "待核对",
  verified: "已核验",
  uncertain: "待核实",
  failed: "未完成",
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
      setError(e instanceof Error ? e.message : "无法核实本地制作条件，请刷新后重试。");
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
        制作报告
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
              <Dialog.Title className="vl-dialog-title">本地指标报告</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" aria-label="关闭" className="vl-settings-close" disabled={busy}>
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
            <div className="lc-scroll">
              {busy && <p role="status">正在核对方案、原件和成果…</p>}
              {error && (
                <p className="lc-alert" role="alert">
                  {error}
                </p>
              )}
              {review && (
                <>
                  {review.caution && (
                    <p className="lc-alert" role="alert">
                      可能含敏感信息。{review.caution} 请核对目录共享范围。
                    </p>
                  )}
                  <p>分组比较同一指标和单位。只新建下列文件，不修改原件或外发。</p>
                  <small>{review.directory}</small>
                  {review.steps.map((s) => (
                    <div className="lc-row" key={s.id}>
                      <div>
                        <b>{s.file}</b>
                        <div>
                          {labels[s.status]} · {s.reason || s.label}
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
                          在文件夹中查看
                        </button>
                      )}
                    </div>
                  ))}
                  <h4>本次采用的指标</h4>
                  {review.values.map((v, i) => (
                    <p key={i}>
                      {v.label} · {v.metric} <b>{v.amount}</b>　<small>{v.source}</small>
                    </p>
                  ))}
                  {review.status === "review" && (
                    <p>数值、文件和报告渲染已核对。请查看成品，确认符合本次目标。</p>
                  )}
                  {review.status === "accepted" && (
                    <p>已验收 · {new Date(review.acceptedAt!).toLocaleString()}</p>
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
                  {review?.approvedAt ? "继续制作" : "核对并批准"}
                </button>
              )}
              {review?.status === "review" && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary lc-primary"
                  disabled={disabled || busy}
                  onClick={() => void run("accept")}
                >
                  确认验收
                </button>
              )}
              {(error || review?.status === "partial") && (
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={disabled || busy}
                  onClick={() => void run("review")}
                >
                  重新检查
                </button>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
