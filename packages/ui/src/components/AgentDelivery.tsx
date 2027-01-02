import { t as translate } from "@veloom/shared/I18n.js";
import { useState, useEffect, useRef } from "react";
import type { LiteCardView, LiteReplyDraft, LiteFilePlan } from "@veloom/shared/LoomLite";
import type { DeliveryReceipt } from "@veloom/shared/LoomDelivery";
import { useVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  DialogDescription,
} from "../primitives/Dialog.js";
import { Timing } from "./CoreDeliveryReview.js";
import {
  canRevoke,
  canVerify,
  deliveryLimit,
  needsAttention,
  requestDelivery,
  ReviewContent,
  statuses,
  time,
  type ReviewMaterial,
  type Schedule,
} from "./CoreDeliveryReviewParts.js";
import styles from "./ProactiveAgentView.module.css";
import { products, productName, ProductIcon } from "./LoomiProducts.js";

type Product = LiteFilePlan | LiteReplyDraft;
function title(p: Product) {
  return "bodyText" in p ? p.recipient || p.subject : p.title || translate("dr.fileRevision");
}
function allowed(c: LiteCardView, p: Product, records: DeliveryReceipt[]) {
  if (
    "bodyText" in p &&
    (p.deliveryAvailable === false || (!p.sourceRef && (!p.deliveryAvailable || !p.recipient?.trim())))
  )
    return false;
  if ("intent" in p) {
    if (!p.verified) return false;
    if (
      (p.optionId || c.facets.advice?.options?.length) &&
      (!p.optionId || p.optionId !== c.facets.chosenOptionId)
    )
      return false;
  }
  return (
    (c.state === "prepared" || c.state === "open") &&
    !records.some(
      (r) =>
        r.item.proposal === p.id &&
        (needsAttention(r) || (r.item.revision === p.revision && r.status === "verified"))
    )
  );
}

export function useDeliveryHistory(signal: number, refresh: () => Promise<void>, cardId?: string) {
  const core = useVeloomClient().loom2.core;
  const [snapshot, setSnapshot] = useState<{ key: string; records: DeliveryReceipt[] }>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const key = [signal, retry, cardId].join(":");
  useEffect(() => {
    if (signal < 0) return;
    let active = true;
    void core
      .deliveryList()
      .then((list) => {
        if (active) {
          setSnapshot({ key, records: cardId ? list.filter((r) => r.item.id === cardId) : list });
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) {
          setSnapshot(undefined);
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [core, key, cardId, signal]);
  function reload() {
    setSnapshot(undefined);
    setRetry((n) => n + 1);
    void refresh();
  }
  return { records: snapshot?.key === key ? snapshot.records : undefined, reload, failed };
}

export function Receipt({ r, reload, label }: { r: DeliveryReceipt; reload: () => void; label?: string }) {
  const { t } = useT();
  const core = useVeloomClient().loom2.core;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function check() {
    if (pending) return;
    setPending(true);
    try {
      if (canVerify(r.status)) await core.deliveryVerify(r.ticket);
      else if (canRevoke(r.status)) await core.deliveryRevoke(r.ticket);
      reload();
    } catch (e) {
      setError(formatIpcError(e, t("dr.agentDel.verifyFailed")));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className={styles.receipt}>
      {label && <h3>{label}</h3>}
      <strong>{r.status === "accepted" ? t("dr.agentDel.acceptedPending") : statuses[r.status]}</strong> ·{" "}
      {time(r.status === "authorized" ? r.notBefore : r.updatedAt)}
      {r.pendingSubject && <div>{t("dr.agentDel.onlyIfPending", { subject: r.pendingSubject })}</div>}
      {r.detail && <div>{r.detail}</div>}
      {error && (
        <p role="alert" className={styles.warning}>
          {error}
        </p>
      )}
      {r.readback === "manual" ? (
        <span>{t("dr.receipt.manualCheck")}</span>
      ) : (
        needsAttention(r) && (
          <Button size="sm" disabled={pending} onClick={() => void check()}>
            {canVerify(r.status)
              ? t("dr.agentDel.verifyResult")
              : r.status === "attempting"
                ? t("dr.agentDel.tryUndo")
                : t("dr.agentDel.cancelSchedule")}
          </Button>
        )
      )}
    </div>
  );
}

export function AgentHistory({
  cards,
  refresh,
  onOpen,
}: {
  cards: LiteCardView[];
  refresh: () => Promise<void>;
  onOpen: (card: LiteCardView, id: string) => void;
}) {
  const { t } = useT();
  const { records, reload, failed } = useDeliveryHistory(0, refresh);
  const recent = cards
    .filter((c) => c.state === "open" || c.state === "prepared")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .flatMap((card) =>
      products(card).flatMap((p) =>
        records?.some(
          (r) => r.item.id === card.id && r.item.proposal === p.id && r.item.revision === p.revision
        )
          ? []
          : [{ card, p }]
      )
    )
    .slice(0, 8);
  return (
    <div className={styles.stack}>
      {records &&
        recent.map(({ card, p }) => (
          <button
            key={card.id + p.id}
            type="button"
            className={styles.activity}
            onClick={() => onOpen(card, p.id)}
          >
            <ProductIcon product={p} />
            <span>
              <strong>
                {"bodyText" in p && p.recipient && <span>{p.recipient} · </span>}
                {productName(card, p)}
              </strong>
              <small>
                {"bodyText" in p
                  ? t("dr.replyDraft")
                  : p.verified
                    ? t("dr.agentDel.filePreview")
                    : t("dr.agentDel.fileUnverified")}{" "}
                · {time(new Date(card.updatedAt).toISOString())}
              </small>
            </span>
          </button>
        ))}
      {!records
        ? failed
          ? t("dr.agentDel.loadFailed")
          : t("loomi.loading")
        : !records.length
          ? recent.length
            ? null
            : t("dr.agentDel.noActivity")
          : records.map((r) => {
              const card = cards.find((c) => c.id === r.item.id);
              const p =
                card &&
                [...(card.facets.filePlans ?? []), ...(card.facets.replyDrafts ?? [])].find(
                  (p) => p.id === r.item.proposal && p.revision === r.item.revision
                );
              const ev =
                !p &&
                card &&
                (card.facets.events ?? []).find(
                  (item) => item.id === r.item.proposal && (item.revision ?? 1) === r.item.revision
                );
              return (
                <Receipt
                  key={r.ticket}
                  r={r}
                  reload={reload}
                  label={
                    p
                      ? title(p)
                      : ev
                        ? ev.title
                        : r.kind === "draft"
                          ? t("dr.agentDel.sendReply")
                          : t("dr.agentDel.applyFileEdit")
                  }
                />
              );
            })}
      <Button size="sm" variant="ghost" onClick={reload}>
        {t("loomi.refresh")}
      </Button>
    </div>
  );
}

/** Every selectable action is re-read from the host. The client never builds a command or address. */
export function AgentDelivery({
  card,
  product,
  history: { records, reload },
  disabled,
}: {
  card: LiteCardView;
  product: Product;
  history: ReturnType<typeof useDeliveryHistory>;
  disabled: boolean;
}) {
  const { t } = useT();
  const core = useVeloomClient().loom2.core;
  const [reviews, setReviews] = useState<ReviewMaterial[]>([]);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string[]>();
  const locked = useRef(false);
  const products: Product[] = [...(card.facets.filePlans ?? []), ...(card.facets.replyDrafts ?? [])];
  const ready = records && products.filter((p) => allowed(card, p, records));
  const history = records?.filter((r) => r.item.proposal === product.id) ?? [];
  const current = history.filter((r) => needsAttention(r) || r.item.revision === product.revision);
  const show = current.length ? current : history.slice(0, 1);

  const activeReviews = reviews.every(
    ({ view }) =>
      view.item.id === card.id &&
      ready?.some((p) => p.id === view.item.proposal && p.revision === view.item.revision)
  );
  const canIssue = !busy && !disabled && activeReviews && reviews.length > 0;
  function reset() {
    setReviews([]);
    setSchedule(null);
    setSelected(undefined);
    setError("");
  }
  async function perform(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(formatIpcError(e, t("dr.agentDel.opFailed")));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function inspect(ids: string[]) {
    if (!ready || !ids.length || ids.length > deliveryLimit) return;
    await perform(async () => {
      const entries = await Promise.all(
        ids.map(async (id) => {
          const p = ready.find((row) => row.id === id);
          if (!p) throw new Error(t("dr.agentDel.contentChangedReselect"));
          const draft = "bodyText" in p;
          const view = await core.deliveryReview({ id: card.id, proposal: id, revision: p.revision });
          if (
            view.item.id !== card.id ||
            view.item.proposal !== id ||
            view.item.revision !== p.revision ||
            !view.target ||
            !view.from ||
            !view.subject ||
            !view.reviewId ||
            !view.body.trim() ||
            !(Date.parse(view.expiresAt) > Date.now()) ||
            (draft
              ? view.kind !== "draft" ||
                view.body !== p.bodyText ||
                view.subject !== p.subject ||
                JSON.stringify((p.cc ?? []).map((addr) => addr.trim().toLowerCase())) !==
                  JSON.stringify((view.cc ?? []).map((addr) => addr.trim().toLowerCase())) ||
                (p.attachmentRefs?.length ?? 0) !== (view.attachmentNames?.length ?? 0) ||
                (view.attachmentNames?.length ?? 0) !== (view.attachmentVersions?.length ?? 0) ||
                (p.recipient &&
                  (p.recipient.includes("@") || view.target.includes("@")
                    ? p.recipient.trim().toLowerCase() !== view.target.trim().toLowerCase()
                    : p.recipient !== view.target))
              : view.kind !== "patch" || view.body !== p.preview)
          )
            throw new Error(t("dr.agentDel.targetChangedRefresh"));
          const source = draft ? p.sourceRef : p.fileRef;
          return {
            view,
            proposal: {
              id,
              kind: view.kind,
              state: "preview" as const,
              targetRef: source,
              refs: [source],
              title: view.title,
              target: view.target,
              risk: view.risk,
              body: view.body,
              edited: !!p.edited,
            },
          };
        })
      );
      setReviews(entries);
    });
  }
  async function issue() {
    if (!canIssue) return;
    await perform(async () => {
      try {
        const result = await requestDelivery(core, reviews, schedule, Date.now());
        if (result.errors.length) setError(result.errors.join("\n"));
        else reset();
      } finally {
        setReviews([]);
        setSchedule(null);
        setSelected(undefined);
        reload();
      }
    });
  }
  const draft = "bodyText" in product;
  const opened = !!selected || reviews.length > 0;
  return (
    <>
      {error && !opened && (
        <p role="alert" className={styles.warning}>
          {error}
        </p>
      )}
      {show.map((r) => (
        <Receipt key={r.ticket} r={r} reload={reload} />
      ))}
      {!records ? (
        <Button size="sm" variant="ghost" onClick={reload}>
          {t("dr.agentDel.refreshReceipts")}
        </Button>
      ) : (
        allowed(card, product, records) && (
          <Button
            size="sm"
            disabled={disabled || busy}
            variant="primary"
            onClick={() => {
              setSelected([product.id]);
              if (ready?.length === 1) void inspect([product.id]);
            }}
          >
            {draft ? t("dr.agentDel.checkBeforeSend") : t("dr.agentDel.checkChanges")}
          </Button>
        )
      )}
      <Dialog
        open={opened}
        onOpenChange={(open) => {
          if (!open && !busy) reset();
        }}
      >
        <DialogContent className="lc" size="lg">
          <DialogHeader showClose={!busy}>
            <DialogTitle>
              {reviews.length > 1
                ? t("dr.agentDel.reviewSelected")
                : (reviews[0] ? reviews[0].view.kind === "draft" : draft)
                  ? t("dr.agentDel.reviewReply")
                  : t("dr.agentDel.reviewFileRevision")}
            </DialogTitle>
            <DialogDescription>{t("dr.agentDel.desc")}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {card.facets.sensitive && (
              <p className={styles.warning} role="alert">
                {t("dr.sensitiveWarnPrefix")}
                {card.facets.sensitive}
              </p>
            )}
            {reviews.length === 0 ? (
              <div className={styles.stack}>
                {ready?.map((p) => (
                  <label key={p.id} className={styles.inline}>
                    <input
                      type="checkbox"
                      checked={selected?.includes(p.id) ?? false}
                      disabled={busy}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...(selected ?? []), p.id]
                            : selected?.filter((id) => id !== p.id)
                        )
                      }
                    />
                    {"bodyText" in p
                      ? t("dr.agentDel.sendTo", { title: title(p) })
                      : t("dr.agentDel.modifyItem", { title: title(p) })}
                  </label>
                ))}
              </div>
            ) : (
              <>
                {reviews.map((entry) => (
                  <ReviewContent
                    key={entry.view.reviewId}
                    entry={entry}
                    fallbackRisk={card.facets.sensitive}
                  />
                ))}
                <Timing value={schedule} reviews={reviews} update={setSchedule} />
                {!activeReviews && (
                  <p role="alert" className={styles.warning}>
                    {t("dr.agentDel.scopeChanged")}
                  </p>
                )}
              </>
            )}
            {error && (
              <p role="alert" className={styles.warning}>
                {error}
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <Button disabled={busy} onClick={reset}>
              {t("common.cancel")}
            </Button>
            {reviews.length === 0 ? (
              <Button
                variant="primary"
                loading={busy}
                disabled={!selected?.length || selected.length > deliveryLimit}
                onClick={() => void inspect(selected ?? [])}
              >
                {t("dr.agentDel.verifySelected")}
              </Button>
            ) : (
              <Button variant="primary" disabled={!canIssue} loading={busy} onClick={() => void issue()}>
                {schedule
                  ? reviews.length === 1
                    ? reviews[0].view.kind === "draft"
                      ? t("dr.agentDel.schedSend")
                      : t("dr.agentDel.schedApply")
                    : t("dr.agentDel.schedMany", { count: reviews.length })
                  : reviews.length === 1
                    ? reviews[0].view.kind === "draft"
                      ? t("dr.submit.confirmSend")
                      : t("dr.agentDel.confirmApply")
                    : t("dr.agentDel.confirmMany", { count: reviews.length })}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
