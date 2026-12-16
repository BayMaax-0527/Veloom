import { useMemo, useState } from "react";
import { Check, CheckCircle2, FileDiff, Pin, PinOff, X } from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { computeInlineWordDiff } from "./markdown/Revisions.js";

interface Props {
  doc: CoreDocument;
  proposal: CoreProposal;
  disabled?: boolean;
  onRefresh?(): Promise<void>;
}

function makeRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `rev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function CoreDraftRevisionBar({ doc, proposal: p, disabled, onRefresh }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const diffParts = useMemo(
    () => (p.draftRevision ? computeInlineWordDiff(p.body, p.draftRevision.body) : []),
    [p.body, p.draftRevision]
  );

  const locked = Boolean(disabled || busy);

  async function handleDraftDecision(accept: boolean) {
    if (!p.draftRevision || locked) return;
    setBusy(true);
    setError("");
    try {
      const core = getVeloomClient().loom2.core;
      await core.editPreview(
        accept
          ? {
              requestId: makeRequestId(),
              id: doc.id,
              revision: doc.revision,
              proposal: p.id,
              acceptDraftRevision: true,
            }
          : {
              requestId: makeRequestId(),
              id: doc.id,
              revision: doc.revision,
              proposal: p.id,
              rejectDraftRevision: true,
            }
      );
      pushFloatingToast(accept ? "已采纳修订并固化为当前版本。" : "已保留当前草稿版本。");
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, "处理修订失败，请先刷新后重试。"));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompleteFromHint() {
    if (locked) return;
    setBusy(true);
    setError("");
    try {
      await getVeloomClient().loom2.completeActionManually(GLOBAL_LOOM_ID, p.id);
      pushFloatingToast("已标记该待办为完成。");
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, "标记完成失败。"));
    } finally {
      setBusy(false);
    }
  }

  async function handleDismissCloseHint() {
    if (!p.closeHint || locked) return;
    setBusy(true);
    setError("");
    try {
      await getVeloomClient().loom2.dismissCloseHint?.(p.id, p.closeHint);
      pushFloatingToast("已保留该行动项。");
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, "操作失败。"));
    } finally {
      setBusy(false);
    }
  }

  if (!p.draftRevision && !p.closeHint && !p.updates?.length) return null;

  return (
    <>
      {p.draftRevision && (
        <div className="lc-reprepare-review" role="region" aria-label="草稿修订对比">
          <div className="lc-bar">
            <b>
              <FileDiff size={14} /> 依据有更新 · 待确认修订
            </b>
            <div className="lc-row">
              <button
                type="button"
                className="vl-modal-pill-btn is-primary lc-primary"
                disabled={locked}
                onClick={() => void handleDraftDecision(true)}
              >
                <Check size={13} />
                采纳修订
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={locked}
                onClick={() => void handleDraftDecision(false)}
              >
                <X size={13} />
                保留原稿
              </button>
            </div>
          </div>
          {p.draftRevision.reason && <small>{p.draftRevision.reason}</small>}
          <small>红色为当前版本，绿色为基于新依据的建议修订：</small>
          <div className="lc-diff" aria-label="行内修订差异">
            {diffParts.map((part, idx) => {
              if (part.added) {
                return (
                  <ins key={idx} className="lc-add">
                    {part.value}
                  </ins>
                );
              }
              if (part.removed) {
                return (
                  <del key={idx} className="lc-del">
                    {part.value}
                  </del>
                );
              }
              return <span key={idx}>{part.value}</span>;
            })}
          </div>
        </div>
      )}

      {p.closeHint && (
        <div className="lc-reprepare-review" role="status" aria-label="可能已完成提示">
          <div className="lc-bar">
            <b>依据显示可能已完成</b>
            <div className="lc-row">
              {p.kind === "todo" && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary lc-primary"
                  disabled={locked}
                  onClick={() => void handleCompleteFromHint()}
                >
                  <CheckCircle2 size={13} />
                  标记完成
                </button>
              )}
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={locked}
                onClick={() => void handleDismissCloseHint()}
              >
                仍需保留
              </button>
            </div>
          </div>
          <small>{p.closeHint}</small>
        </div>
      )}

      {!!p.updates?.length && (
        <div className="lc-reprepare-review" aria-label="最近进展补充">
          <b>最新进展补充</b>
          {p.updates.map((upd, idx) => (
            <small key={`${upd.at}-${idx}`}>
              {upd.at} · {upd.note}
              {upd.source ? `（${upd.source}）` : ""}
            </small>
          ))}
        </div>
      )}

      {error && (
        <div role="alert" className="lc-alert">
          {error}
        </div>
      )}
    </>
  );
}

export function PinProposalButton({
  proposal: p,
  disabled,
  onRefresh,
}: {
  proposal: CoreProposal;
  disabled?: boolean;
  onRefresh?(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  if (p.kind !== "todo" || p.state === "changed") return null;

  async function togglePin() {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const nextLocked = !p.locked;
      await getVeloomClient().loom2.pinProposal?.(p.id, nextLocked);
      pushFloatingToast(nextLocked ? "已固定该待办，后续新进展只追加补充、不改本体。" : "已取消固定。");
      await onRefresh?.();
    } catch (err) {
      pushFloatingToast(formatIpcError(err, "更新固定状态失败。"), { tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="vl-modal-pill-btn"
      disabled={Boolean(disabled || busy)}
      title={p.locked ? "已固定：更新脉络时不改写本体，点击可取消固定" : "固定后，更新脉络仅追加进展补充"}
      onClick={() => void togglePin()}
    >
      {p.locked ? <PinOff size={13} /> : <Pin size={13} />}
      {p.locked ? "已固定" : "固定"}
    </button>
  );
}
