import { useCallback, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  X,
  AlertTriangle,
  CalendarClock,
  ChevronLeft,
  FilePenLine,
  Mail,
  RefreshCw,
  Send,
} from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt } from "../../../shared/src/LoomDelivery.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { DatePickerPopover } from "./DatePickerPopover.js";
import { TimePickerPopover } from "./TimePickerPopover.js";
import { currentImpacts } from "./CoreDeliveryImpact.js";
import {
  candidates,
  canRevoke,
  canSchedulePending,
  defaultSchedule,
  deliveryLimit,
  deliveryWindow,
  isPluginChannelProposal,
  itemLabel,
  needsAttention,
  readReviews,
  recheckReviews,
  reviewBasis,
  ReceiptLine,
  requestDelivery,
  ReviewContent,
  targetLabel,
  time,
  type Reviewed,
  type ReviewMaterial,
  type Schedule,
} from "./CoreDeliveryReviewParts.js";

interface Props {
  proposalIds?: string[];
  companionIds?: string[];
  activeId?: string;
  doc: CoreDocument;
  disabled: boolean;
  onRefresh: () => Promise<void>;
  open?: (id: string) => void;
}

function SchedulePoint({
  kind,
  value,
  change,
}: {
  kind: "start" | "end";
  value: string;
  change: (value: string) => void;
}) {
  const { t } = useT();
  const [date, time] = value.split("T");
  const timeLabel = kind === "start" ? t("dr.sched.startTime") : t("dr.sched.endTime");
  const dateLabel = kind === "start" ? t("dr.sched.startDate") : t("dr.sched.endDate");
  return (
    <div role="group" aria-label={timeLabel}>
      <small>{timeLabel}</small>
      <div className="lc-row">
        <DatePickerPopover
          required
          ariaLabel={dateLabel}
          value={date}
          onChange={(next) => change(next + "T" + time)}
        />
        <TimePickerPopover
          ariaLabel={timeLabel}
          value={time}
          onChange={(next) => change(date + "T" + next)}
        />
      </div>
    </div>
  );
}

export function Timing({
  value,
  update,
  reviews,
}: {
  value: Schedule | null;
  update: (schedule: Schedule | null) => void;
  reviews: ReviewMaterial[];
}) {
  const { t } = useT();
  const eligible = canSchedulePending(reviews);
  return (
    <div className="lc-delivery-time">
      <div className="lc-bar">
        <b>{value ? t("dr.timing.scheduled") : t("dr.timing.immediate")}</b>
        <button
          type="button"
          className="vl-modal-pill-btn"
          aria-pressed={!!value}
          disabled={value?.onlyIfPending}
          onClick={() => update(value ? null : defaultSchedule(Date.now()))}
        >
          <CalendarClock size={14} />
          {value ? t("dr.timing.switchImmediate") : t("dr.timing.setWindow")}
        </button>
      </div>
      {value && (
        <div className="lc-delivery-fields">
          <SchedulePoint
            kind="start"
            value={value.start}
            change={(start) => update({ ...value, ...defaultSchedule(Date.now(), start) })}
          />
          <SchedulePoint kind="end" value={value.end} change={(end) => update({ ...value, end })} />
        </div>
      )}
      {value && (eligible || value.onlyIfPending) && (
        <>
          <label className="lc-delivery-choice">
            <input
              type="checkbox"
              checked={!!value.onlyIfPending}
              onChange={(e) => update({ ...value, onlyIfPending: e.target.checked ? true : undefined })}
            />
            <span>
              {t("dr.timing.onlyIfPending")}
              <small>{t("dr.timing.onlyIfPendingHint")}</small>
            </span>
          </label>
          {value.onlyIfPending &&
            (eligible ? (
              reviews.map(({ view }) => (
                <small key={view.reviewId}>
                  <bdi dir="ltr">{view.target}</bdi> · <bdi>{view.pendingSubject}</bdi>
                </small>
              ))
            ) : (
              <div className="lc-alert" role="alert">
                {t("dr.timing.pendingChanged")}
              </div>
            ))}
        </>
      )}
      <small>
        {value ? t("dr.timing.windowHint") : t("dr.timing.ttlHint")}
        {t("dr.timing.onceHint")}
      </small>
    </div>
  );
}

function Choices({
  doc,
  items,
  selected,
  toggle,
  disabled,
  prepare,
}: {
  doc: CoreDocument;
  items: CoreProposal[];
  selected: CoreProposal[];
  toggle: (id: string) => void;
  disabled: boolean;
  prepare: (items: CoreProposal[]) => void;
}) {
  const { t } = useT();
  const single = items.length === 1;
  return (
    <div className={single ? "lc-delivery-single" : ""}>
      <div className="lc-delivery-choices">
        {items.map((p) => {
          const checked = selected.includes(p);
          const busy = disabled || (!checked && selected.length >= deliveryLimit);
          const pluginChannel = isPluginChannelProposal(doc, p);
          const title = (
            <>
              {pluginChannel ? (
                <Send size={16} />
              ) : p.kind === "draft" ? (
                <Mail size={16} />
              ) : (
                <FilePenLine size={16} />
              )}
              <span>
                <b>{p.title}</b>
                <small>
                  {pluginChannel
                    ? t("dr.choice.sendChannel")
                    : p.kind === "draft"
                      ? t("dr.choice.replyTo")
                      : t("dr.editAction")}{" "}
                  · <bdi dir="ltr">{targetLabel(p)}</bdi>
                </small>
              </span>
              {p.risk && (
                <AlertTriangle size={15} className="lc-warn" aria-label={t("dr.sensitivePossible")} />
              )}
            </>
          );
          return single ? (
            <div className="lc-delivery-choice" key={p.id}>
              {title}
            </div>
          ) : (
            <label key={p.id} className="lc-delivery-choice">
              <input
                type="checkbox"
                aria-label={itemLabel(p)}
                disabled={busy}
                checked={checked}
                onChange={() => toggle(p.id)}
              />
              {title}
            </label>
          );
        })}
      </div>
      <div className="lc-bar">
        {!single && (
          <small>
            {items.length > deliveryLimit
              ? t("dr.choice.maxSelect", { count: deliveryLimit })
              : t("dr.choice.multiSelectHint")}
          </small>
        )}
        <button
          type="button"
          className="vl-modal-pill-btn is-primary lc-primary"
          disabled={disabled || (!single && !selected.length)}
          onClick={() => prepare(single ? items : selected)}
        >
          {single
            ? isPluginChannelProposal(doc, items[0])
              ? t("dr.choice.reviewSend")
              : items[0].kind === "draft"
                ? t("dr.choice.reviewReply")
                : t("dr.choice.reviewModify")
            : selected.length
              ? t("dr.choice.reviewSelectedCount", { count: selected.length })
              : t("dr.choice.reviewSelected")}
        </button>
      </div>
    </div>
  );
}

function Session({ doc, disabled, onRefresh, open: inspect, proposalIds, companionIds, activeId }: Props) {
  const { t } = useT();
  const [reviewing, setReviewing] = useState(false);
  const [together, setTogether] = useState(false);
  // A verified preview may already have left the task list. Keep its receipt
  // accessible under this exact context independently of selectable previews.
  const relevant = useCallback((r: DeliveryReceipt) => r.item.id === doc.id, [doc.id]);
  const [records, setRecords] = useState<DeliveryReceipt[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [reviews, setReviews] = useState<Reviewed[]>([]);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [timeError, setTimeError] = useState("");
  const [issues, setIssues] = useState<string[]>([]);
  const [phase, setPhase] = useState<"idle" | "review" | "issue">("idle");
  const [action, setAction] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const alive = useRef(false);
  const listSequence = useRef(0);
  const reviewSequence = useRef(0);
  const locked = useRef(false);
  const pending = useRef(new Set<string>());
  const title = useRef<HTMLHeadingElement>(null);
  const focus = useRef(false);

  const refresh = useCallback(async () => {
    const request = ++listSequence.current;
    const deliveryList = window.veloom?.loom2?.core?.deliveryList;
    if (typeof deliveryList !== "function") {
      if (alive.current && listSequence.current === request) {
        setRecords([]);
        setReadError(false);
        setLoaded(true);
      }
      return;
    }
    try {
      const rows = await deliveryList();
      if (alive.current && listSequence.current === request) {
        setRecords(rows.filter(relevant));
        setReadError(false);
      }
    } catch {
      if (alive.current && listSequence.current === request) setReadError(true);
    } finally {
      if (alive.current && listSequence.current === request) setLoaded(true);
    }
  }, [relevant]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const unsubscribe =
      typeof window.veloom?.loom2?.onUpdated === "function"
        ? window.veloom.loom2.onUpdated(({ reason }) => {
            if (reason === "delivery") void refresh();
          })
        : () => {};
    window.addEventListener("focus", refresh);
    return () => {
      alive.current = false;
      listSequence.current++;
      reviewSequence.current++;
      unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  const eligible = candidates(doc, records);
  const own = eligible.filter((p) => !proposalIds || proposalIds.includes(p.id));
  const others = eligible.filter((p) => !own.includes(p) && companionIds?.includes(p.id));
  const combined = together && others.length > 0;
  const available = combined ? [...own, ...others] : own;
  const choices = available.filter((item) => selected.includes(item.id));
  const blocked = disabled || readError || !loaded;
  const outdated = reviews.some(
    (row) =>
      row.view.item.revision !== doc.revision ||
      !available.some((p) => p.id === row.proposal.id && reviewBasis(doc, p) === row.basis)
  );
  const open = reviews.length > 0 && !blocked && !outdated;
  const expires = Math.min(...reviews.map(({ view }) => Date.parse(view.expiresAt)));

  useEffect(() => {
    if (blocked) {
      reviewSequence.current++;
      setReviews([]);
      setSelected([]);
      setSchedule(null);
      setPhase((current) => (current === "review" && !locked.current ? "idle" : current));
      return;
    }
    if (!outdated) return;
    const request = ++reviewSequence.current;
    setPhase("review");
    // Rechecking one sibling must never turn a conditional or future batch into an immediate send.
    setTimeError("");
    void recheckReviews(window.veloom.loom2.core, doc, available, reviews, Date.now())
      .then(({ ready, errors }) => {
        if (!alive.current || reviewSequence.current !== request) return;
        setReviews(ready);
        setSelected(ready.map((entry) => entry.proposal.id));
        setIssues(errors);
        focus.current = true;
      })
      .finally(() => {
        if (alive.current && reviewSequence.current === request) setPhase("idle");
      });
  }, [blocked, outdated, doc.revision]);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(
      () => {
        setReviews([]);
        setIssues([t("dr.err.reviewExpired")]);
      },
      Math.max(0, expires - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [open, expires, t]);
  useEffect(() => {
    if (!focus.current || phase !== "idle") return;
    focus.current = false;
    const heading = title.current;
    if (!heading) return;
    const toolbar = heading.closest(".lc-detail")?.querySelector(":scope > .lc-toolbar");
    // Account for wrapped buttons and larger UI fonts in the sticky header.
    if (toolbar)
      heading.style.scrollMarginTop = Math.ceil(toolbar.getBoundingClientRect().height + 16) + "px";
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: open ? "start" : "nearest" });
  }, [open, phase]);

  function toggle(id: string) {
    setSelected((ids) =>
      ids.includes(id)
        ? ids.filter((v) => v !== id)
        : [...ids.filter((x) => available.some((p) => p.id === x)), id].slice(0, deliveryLimit)
    );
  }

  async function prepare(items: CoreProposal[]) {
    if (locked.current || blocked || !items.length || items.length > deliveryLimit) return;
    locked.current = true;
    const request = ++reviewSequence.current;
    setPhase("review");
    setIssues([]);
    setNote("");
    setSchedule(null);
    setTimeError("");
    try {
      const { ready, errors } = await readReviews(window.veloom.loom2.core, doc, items);
      if (!alive.current || reviewSequence.current !== request) return;
      focus.current = true;
      setReviews(ready.map((row) => ({ ...row, basis: reviewBasis(doc, row.proposal) })));
      setIssues(errors);
    } finally {
      locked.current = false;
      if (alive.current) setPhase("idle");
    }
  }

  function merge(rows: DeliveryReceipt[]) {
    listSequence.current++;
    setRecords((old) => [
      ...rows.filter(relevant),
      ...old.filter((r) => !rows.some((v) => v.ticket === r.ticket)),
    ]);
  }

  function sync() {
    if (!alive.current) return;
    void refresh();
    void onRefresh().catch(() => {
      if (alive.current) setNote(t("dr.err.refreshIncomplete"));
    });
  }

  async function issue() {
    if (locked.current || !open) return;
    const now = Date.now();
    try {
      deliveryWindow(schedule, now);
    } catch (e) {
      setTimeError(formatIpcError(e, t("dr.err.checkWindow")));
      return;
    }
    locked.current = true;
    setPhase("issue");
    setIssues([]);
    setReviews([]);
    setSelected([]);
    setSchedule(null);
    try {
      const result = await requestDelivery(window.veloom.loom2.core, reviews, schedule, now);
      if (!alive.current) return;
      merge(result.receipts);
      setIssues(result.errors);
    } catch (e) {
      if (alive.current) setIssues([formatIpcError(e, t("dr.err.noReceipt"))]);
    } finally {
      locked.current = false;
      if (alive.current) {
        focus.current = true;
        setPhase("idle");
        sync();
      }
    }
  }

  async function act(r: DeliveryReceipt) {
    const revoke = canRevoke(r.status);
    if ((!revoke && disabled) || pending.current.has(r.ticket)) return;
    pending.current.add(r.ticket);
    setAction([...pending.current]);
    setNote("");
    try {
      const core = window.veloom.loom2.core;
      const row = revoke ? await core.deliveryRevoke(r.ticket) : await core.deliveryVerify(r.ticket);
      if (!alive.current) return;
      if (row.ticket !== r.ticket || !relevant(row) || row.item.proposal !== r.item.proposal)
        throw new Error(t("dr.err.receiptMismatch"));
      merge([row]);
      if (revoke && row.status === "attempting") setNote(t("dr.err.alreadyAttempting"));
    } catch (e) {
      if (alive.current)
        setNote(formatIpcError(e, revoke ? t("dr.err.revokeUnconfirmed") : t("dr.err.verifyUnavailable")));
    } finally {
      pending.current.delete(r.ticket);
      if (alive.current) {
        setAction([...pending.current]);
        sync();
      }
    }
  }

  const visible = (r: DeliveryReceipt, i: number) =>
    i <= 1 ||
    needsAttention(r) ||
    (!readError && currentImpacts(doc, r).some((item) => item.relation === "correction"));
  const history = records.filter((r, i) => !visible(r, i));
  const line = (r: DeliveryReceipt) => (
    <ReceiptLine
      key={r.ticket}
      doc={doc}
      receipt={readError ? { ...r, impact: undefined } : r}
      disabled={disabled}
      waiting={action.includes(r.ticket)}
      act={act}
      open={inspect}
    />
  );
  if (
    doc.status === "restricted" ||
    (!available.length && !records.length && !issues.length && !readError && phase === "idle")
  )
    return null;
  const one = reviews.length === 1;
  const backButton = (
    <button
      type="button"
      className="vl-modal-text-btn lc-delivery-back"
      onClick={() => {
        focus.current = true;
        setReviews([]);
        setIssues([]);
        setSchedule(null);
      }}
    >
      <ChevronLeft size={14} aria-hidden="true" />
      {t("dr.review.backToSelect")}
    </button>
  );
  const refreshButton = (
    <button
      className="lc-icon"
      type="button"
      aria-label={t("dr.review.refreshHistory")}
      title={t("dr.review.refreshHistory")}
      onClick={() => refresh()}
    >
      <RefreshCw size={15} />
    </button>
  );
  const content = (
    <section className="lc-delivery" aria-label={t("dr.review.title")}>
      {!proposalIds && (
        <div className="lc-bar lc-delivery-heading">
          <h3 tabIndex={-1} ref={title}>
            {open
              ? t("dr.review.checkBeforeIssue")
              : available.length
                ? t("dr.review.title")
                : t("dr.review.history")}
          </h3>
          {open ? backButton : records.length > 0 && refreshButton}
        </div>
      )}
      {readError && (
        <div role="alert" className="lc-alert">
          <span>{t("dr.review.readError")}</span>
          <button type="button" className="vl-modal-pill-btn" onClick={() => refresh()}>
            {t("dr.review.refreshRecords")}
          </button>
        </div>
      )}
      {!!issues.length && (
        <div role="alert" className="lc-alert">
          <AlertTriangle size={16} />
          <div>
            {issues.map((error, i) => (
              <div key={i}>{error}</div>
            ))}
          </div>
        </div>
      )}
      {phase !== "idle" && (
        <small role="status">
          {phase === "review" ? t("dr.review.phaseReview") : t("dr.review.phaseIssue")}
        </small>
      )}
      {phase === "idle" && !open && !!others.length && !!own.length && (
        <div className="vl-capsule-seg">
          <div className="vl-capsule-seg-track" role="group" aria-label={t("dr.review.scopeAria")}>
            <button
              className="vl-capsule-seg-btn"
              type="button"
              aria-pressed={!combined}
              onClick={() => {
                setTogether(false);
                setSelected((ids) => ids.filter((id) => own.some((p) => p.id === id)));
              }}
            >
              {t("dr.review.thisTodo")}
            </button>
            <button
              className="vl-capsule-seg-btn"
              type="button"
              aria-pressed={combined}
              onClick={() => setTogether(true)}
            >
              {t("dr.review.reviewTogether", { count: own.length + others.length })}
            </button>
          </div>
        </div>
      )}
      {phase === "idle" && !open && !!available.length && (
        <>
          <Choices
            doc={doc}
            items={available}
            selected={choices}
            disabled={blocked}
            toggle={toggle}
            prepare={prepare}
          />
          {disabled && <small>{t("dr.review.waitEdit")}</small>}
        </>
      )}
      {open && (
        <>
          {proposalIds ? (
            <div className="lc-bar lc-delivery-meta">
              <small>
                {t("dr.review.metaLine", {
                  revision: doc.revision,
                  count: reviews.length,
                  time: time(new Date(expires).toISOString()),
                })}
              </small>
              {backButton}
            </div>
          ) : (
            <small className="lc-delivery-meta-line">
              {t("dr.review.metaLine", {
                revision: doc.revision,
                count: reviews.length,
                time: time(new Date(expires).toISOString()),
              })}
            </small>
          )}
          {reviews.map((entry) => (
            <ReviewContent key={entry.view.reviewId} entry={entry} fallbackRisk={doc.risk} />
          ))}
          <Timing
            value={schedule}
            reviews={reviews}
            update={(value) => {
              setSchedule(value);
              setTimeError("");
            }}
          />
          {timeError && (
            <div role="alert" className="lc-alert">
              {timeError}
            </div>
          )}
          <div className="lc-bar lc-delivery-submit">
            <small>{one ? t("dr.review.nextConfirmOne") : t("dr.review.nextConfirmMany")}</small>
            <button
              className="vl-modal-pill-btn is-primary lc-primary"
              type="button"
              onClick={issue}
              disabled={!!schedule?.onlyIfPending && !canSchedulePending(reviews)}
            >
              {schedule?.onlyIfPending
                ? one
                  ? t("dr.submit.condSend")
                  : t("dr.submit.condMany", { count: reviews.length })
                : schedule
                  ? one
                    ? reviews[0].view.kind === "draft"
                      ? t("dr.submit.schedSend")
                      : t("dr.submit.schedEdit")
                    : t("dr.submit.schedMany", { count: reviews.length })
                  : one
                    ? reviews[0].view.kind === "draft"
                      ? t("dr.submit.confirmSend")
                      : t("dr.submit.confirmEdit")
                    : t("dr.submit.confirmMany", { count: reviews.length })}
            </button>
          </div>
        </>
      )}
      {note && (
        <div role="alert" className="lc-alert">
          {note}
        </div>
      )}
      {records.length > 0 && (
        <div className="lc-delivery-history" aria-live="polite">
          {(available.length > 0 || open) && <h4>{t("dr.review.history")}</h4>}
          {records.filter(visible).map(line)}
          {history.length > 0 && (
            <details>
              <summary>{t("dr.review.earlierHistory", { count: history.length })}</summary>
              {history.map(line)}
            </details>
          )}
        </div>
      )}
    </section>
  );
  if (!proposalIds) return content;
  const needsReview = readError || records.some(needsAttention);
  const label = readError
    ? t("dr.review.receiptNeedsCheck")
    : needsReview
      ? t("dr.review.checkHistory")
      : available.length
        ? t("dr.review.title")
        : t("dr.review.history");
  const writing = phase !== "idle" || !!action.length;
  const selectedPreview = activeId && available.find((p) => p.id === activeId);
  const untouched =
    selectedPreview && loaded && !readError && !records.some((r) => r.item.proposal === activeId);
  return (
    <Dialog.Root
      open={reviewing}
      onOpenChange={(next) => {
        if (writing) return;
        setReviewing(next);
        if (!next) {
          setTogether(false);
          setReviews([]);
          setSelected([]);
          setSchedule(null);
          setIssues([]);
          setNote("");
        }
      }}
    >
      {untouched && selectedPreview && (
        <small>
          {selectedPreview.kind === "draft" ? t("dr.review.notSentYet") : t("dr.review.notWrittenYet")}
        </small>
      )}
      <Dialog.Trigger asChild>
        <button type="button" className="vl-capsule-pill vl-capsule-neutral">
          {needsReview && <AlertTriangle size={15} className="lc-warn" />}
          {label}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content
          className="vl-dialog-content lc lc-modal lc-task-delivery"
          aria-describedby={undefined}
        >
          <div className="lc-bar lc-modal-head">
            <Dialog.Title tabIndex={-1} ref={title} className="vl-dialog-title">
              {open ? t("dr.review.checkBeforeIssue") : label}
            </Dialog.Title>
            <div className="lc-modal-head-actions">
              {!open && records.length > 0 && refreshButton}
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={writing}
                  aria-label={t("common.close")}
                  className="vl-settings-close"
                >
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
          </div>
          <div className="lc-scroll">{content}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function CoreDeliveryReview(props: Props) {
  const { doc } = props;
  // A late review or receipt for another matter must never take over this detail pane.
  return doc.status === "restricted" ? null : (
    <Session key={JSON.stringify([doc.id, doc.status, doc.pendingStage])} {...props} />
  );
}
