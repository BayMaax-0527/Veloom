import { useMemo, useState } from "react";
import { Check, CheckCircle2, FileDiff, Pin, PinOff, X } from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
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
      pushFloatingToast(accept ? t("cm.draftBar.acceptedToast") : t("cm.draftBar.keptToast"));
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, t("cm.draftBar.handleFailed")));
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
      pushFloatingToast(t("cm.draftBar.markedCompleteToast"));
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, t("cm.draftBar.markCompleteFailed")));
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
      pushFloatingToast(t("cm.draftBar.keptActionToast"));
      await onRefresh?.();
    } catch (err) {
      setError(formatIpcError(err, t("cm.draftBar.opFailed")));
    } finally {
      setBusy(false);
    }
  }

  if (!p.draftRevision && !p.closeHint && !p.updates?.length) return null;

  return (
    <>
      {p.draftRevision && (
        <div className="lc-reprepare-review" role="region" aria-label={t("cm.draftBar.diffRegionAria")}>
          <div className="lc-bar">
            <b>
              <FileDiff size={14} /> {t("cm.draftBar.basisUpdatedTitle")}
            </b>
            <div className="lc-row">
              <button
                type="button"
                className="vl-modal-pill-btn is-primary lc-primary"
                disabled={locked}
                onClick={() => void handleDraftDecision(true)}
              >
                <Check size={13} />
                {t("cm.draftBar.acceptRevision")}
              </button>
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={locked}
                onClick={() => void handleDraftDecision(false)}
              >
                <X size={13} />
                {t("cm.draftBar.keepOriginalDraft")}
              </button>
            </div>
          </div>
          {p.draftRevision.reason && <small>{p.draftRevision.reason}</small>}
          <small>{t("cm.draftBar.inlineDiffLegend")}</small>
          <div className="lc-diff" aria-label={t("cm.draftBar.inlineDiffAria")}>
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
        <div className="lc-reprepare-review" role="status" aria-label={t("cm.draftBar.closeHintAria")}>
          <div className="lc-bar">
            <b>{t("cm.draftBar.maybeCompletedTitle")}</b>
            <div className="lc-row">
              {p.kind === "todo" && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary lc-primary"
                  disabled={locked}
                  onClick={() => void handleCompleteFromHint()}
                >
                  <CheckCircle2 size={13} />
                  {t("cm.draftBar.markComplete")}
                </button>
              )}
              <button
                type="button"
                className="vl-modal-pill-btn"
                disabled={locked}
                onClick={() => void handleDismissCloseHint()}
              >
                {t("cm.draftBar.keepOpen")}
              </button>
            </div>
          </div>
          <small>{p.closeHint}</small>
        </div>
      )}

      {!!p.updates?.length && (
        <div className="lc-reprepare-review" aria-label={t("cm.draftBar.updatesAria")}>
          <b>{t("cm.draftBar.updatesTitle")}</b>
          {p.updates.map((upd, idx) => (
            <small key={`${upd.at}-${idx}`}>
              {upd.at} · {upd.note}
              {upd.source ? t("cm.draftBar.updateSourceWrap", { source: upd.source }) : ""}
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
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  if (p.kind !== "todo" || p.state === "changed") return null;

  async function togglePin() {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const nextLocked = !p.locked;
      await getVeloomClient().loom2.pinProposal?.(p.id, nextLocked);
      pushFloatingToast(nextLocked ? t("cm.draftBar.pinnedToast") : t("cm.draftBar.unpinnedToast"));
      await onRefresh?.();
    } catch (err) {
      pushFloatingToast(formatIpcError(err, t("cm.draftBar.pinFailed")), { tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="vl-modal-pill-btn"
      disabled={Boolean(disabled || busy)}
      title={p.locked ? t("cm.draftBar.pinnedTitle") : t("cm.draftBar.unpinnedTitle")}
      onClick={() => void togglePin()}
    >
      {p.locked ? <PinOff size={13} /> : <Pin size={13} />}
      {p.locked ? t("cm.proposal.statusLocked") : t("cm.draftBar.pin")}
    </button>
  );
}
