import { useState, useEffect, useRef } from "react";
import type { LiteCardView, LiteReplyDraft, LiteFilePlan } from "@veloom/shared/LoomLite";
import type { DeliveryReceipt } from "@veloom/shared/LoomDelivery";
import { useVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "../app/ErrorMessages.js";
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
  return "bodyText" in p ? p.recipient || p.subject : p.title || "文件修订";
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
      setError(formatIpcError(e, "未能核对，刷新后查看最新状态。"));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className={styles.receipt}>
      {label && <h3>{label}</h3>}
      <strong>{r.status === "accepted" ? "已受理，待核验" : statuses[r.status]}</strong> ·{" "}
      {time(r.status === "authorized" ? r.notBefore : r.updatedAt)}
      {r.pendingSubject && <div>仅当「{r.pendingSubject}」届时仍未交才发送</div>}
      {r.detail && <div>{r.detail}</div>}
      {error && (
        <p role="alert" className={styles.warning}>
          {error}
        </p>
      )}
      {r.readback === "manual" ? (
        <span>请在原服务核对结果</span>
      ) : (
        needsAttention(r) && (
          <Button size="sm" disabled={pending} onClick={() => void check()}>
            {canVerify(r.status) ? "核对结果" : r.status === "attempting" ? "尝试撤销" : "撤销预约"}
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
                {"bodyText" in p ? "回信草稿" : p.verified ? "文件预览" : "文件待核验"} ·{" "}
                {time(new Date(card.updatedAt).toISOString())}
              </small>
            </span>
          </button>
        ))}
      {!records
        ? failed
          ? "无法读取记录"
          : "正在读取…"
        : !records.length
          ? recent.length
            ? null
            : "还没有活动"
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
                  label={p ? title(p) : ev ? ev.title : r.kind === "draft" ? "发送回信" : "应用文件修改"}
                />
              );
            })}
      <Button size="sm" variant="ghost" onClick={reload}>
        刷新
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
      setError(formatIpcError(e, "未能完成操作，请核实回执。"));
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
          if (!p) throw new Error("内容已变化，请重新选择。");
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
                (p.recipient && p.recipient !== view.target)
              : view.kind !== "patch" || view.body !== p.preview)
          )
            throw new Error("对象或内容发生变化，请更新后重新审阅。");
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
          刷新回执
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
            {draft ? "发送前核对" : "核对改动"}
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
              审阅
              {reviews.length > 1
                ? "所选内容"
                : (reviews[0] ? reviews[0].view.kind === "draft" : draft)
                  ? "回信"
                  : "文件修订"}
            </DialogTitle>
            <DialogDescription>每个动作单独记录结果，提交前可以撤销授权。</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {card.facets.sensitive && (
              <p className={styles.warning} role="alert">
                可能含敏感信息，请核对外发范围。{card.facets.sensitive}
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
                    {"bodyText" in p ? "发送给" : "修改"} {title(p)}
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
                    内容或权限已经变化，请关闭并重新核对。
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
              取消
            </Button>
            {reviews.length === 0 ? (
              <Button
                variant="primary"
                loading={busy}
                disabled={!selected?.length || selected.length > deliveryLimit}
                onClick={() => void inspect(selected ?? [])}
              >
                核对所选内容
              </Button>
            ) : (
              <Button variant="primary" disabled={!canIssue} loading={busy} onClick={() => void issue()}>
                {schedule ? "预约" : "确认"}
                {reviews.length === 1
                  ? reviews[0].view.kind === "draft"
                    ? "发送"
                    : "应用"
                  : reviews.length + " 项"}
                …
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
