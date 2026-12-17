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
  label,
  value,
  change,
}: {
  label: string;
  value: string;
  change: (value: string) => void;
}) {
  const [date, time] = value.split("T");
  return (
    <div role="group" aria-label={label + "时间"}>
      <small>{label}时间</small>
      <div className="lc-row">
        <DatePickerPopover
          required
          ariaLabel={label + "日期"}
          value={date}
          onChange={(next) => change(next + "T" + time)}
        />
        <TimePickerPopover
          ariaLabel={label + "时间"}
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
  const eligible = canSchedulePending(reviews);
  return (
    <div className="lc-delivery-time">
      <div className="lc-bar">
        <b>{value ? "指定执行时段" : "签发后立即执行"}</b>
        <button
          type="button"
          className="vl-modal-pill-btn"
          aria-pressed={!!value}
          disabled={value?.onlyIfPending}
          onClick={() => update(value ? null : defaultSchedule(Date.now()))}
        >
          <CalendarClock size={14} />
          {value ? "改为立即执行" : "指定时段"}
        </button>
      </div>
      {value && (
        <div className="lc-delivery-fields">
          <SchedulePoint
            label="开始"
            value={value.start}
            change={(start) => update({ ...value, ...defaultSchedule(Date.now(), start) })}
          />
          <SchedulePoint label="截止" value={value.end} change={(end) => update({ ...value, end })} />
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
              届时仍未交才发送<small>已交、无法核实或超过时段均不发送。</small>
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
                部分对象或待交内容已变化，请重新审阅。
              </div>
            ))}
        </>
      )}
      <small>
        {value ? "限未来 24 小时内，按本地时间。请在时段内保持 Veloom 运行。" : "授权有效期 10 分钟。"}
        仅在对象、内容和依据复核通过后执行一次，提交前可撤回。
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
                  {pluginChannel ? "发送至通道" : p.kind === "draft" ? "回复至" : "修改"} ·{" "}
                  <bdi dir="ltr">{targetLabel(p)}</bdi>
                </small>
              </span>
              {p.risk && <AlertTriangle size={15} className="lc-warn" aria-label="可能含敏感信息" />}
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
            {items.length > deliveryLimit ? "每次最多选择 " + deliveryLimit + " 项" : "可选多项，一起审阅"}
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
              ? "审阅发送"
              : items[0].kind === "draft"
                ? "审阅回复"
                : "审阅修改"
            : selected.length
              ? "审阅所选 " + selected.length + " 项"
              : "审阅所选"}
        </button>
      </div>
    </div>
  );
}

function Session({ doc, disabled, onRefresh, open: inspect, proposalIds, companionIds, activeId }: Props) {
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
        setIssues(["审阅已过期，请重新核对。"]);
      },
      Math.max(0, expires - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [open, expires]);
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
      if (alive.current) setNote("事项更新未完成，请刷新记录，不要重复提交。");
    });
  }

  async function issue() {
    if (locked.current || !open) return;
    const now = Date.now();
    try {
      deliveryWindow(schedule, now);
    } catch (e) {
      setTimeError(formatIpcError(e, "请核对执行时段。"));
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
      if (alive.current) setIssues([formatIpcError(e, "未取得签发回执，请核对执行记录，不要重复提交。")]);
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
        throw new Error("回执与当前事项不符，请刷新记录。");
      merge([row]);
      if (revoke && row.status === "attempting") setNote("已开始提交，无法撤回，请核对执行记录。");
    } catch (e) {
      if (alive.current)
        setNote(formatIpcError(e, revoke ? "未确认撤回，请刷新记录。" : "暂时无法核实，请查看原位置。"));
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
  const submitLabel = one
    ? reviews[0].view.kind === "draft"
      ? "发送"
      : "修改"
    : "签发 " + reviews.length + " 项";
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
      返回选择
    </button>
  );
  const refreshButton = (
    <button
      className="lc-icon"
      type="button"
      aria-label="刷新执行记录"
      title="刷新执行记录"
      onClick={() => refresh()}
    >
      <RefreshCw size={15} />
    </button>
  );
  const content = (
    <section className="lc-delivery" aria-label="审阅与签发">
      {!proposalIds && (
        <div className="lc-bar lc-delivery-heading">
          <h3 tabIndex={-1} ref={title}>
            {open ? "签发前核对" : available.length ? "审阅与签发" : "执行记录"}
          </h3>
          {open ? backButton : records.length > 0 && refreshButton}
        </div>
      )}
      {readError && (
        <div role="alert" className="lc-alert">
          <span>无法核实最新回执，请先刷新记录，避免重复提交。</span>
          <button type="button" className="vl-modal-pill-btn" onClick={() => refresh()}>
            刷新记录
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
        <small role="status">{phase === "review" ? "正在核对预览与对象…" : "正在等待签发结果…"}</small>
      )}
      {phase === "idle" && !open && !!others.length && !!own.length && (
        <div className="vl-capsule-seg">
          <div className="vl-capsule-seg-track" role="group" aria-label="审阅范围">
            <button
              className="vl-capsule-seg-btn"
              type="button"
              aria-pressed={!combined}
              onClick={() => {
                setTogether(false);
                setSelected((ids) => ids.filter((id) => own.some((p) => p.id === id)));
              }}
            >
              本待办
            </button>
            <button
              className="vl-capsule-seg-btn"
              type="button"
              aria-pressed={combined}
              onClick={() => setTogether(true)}
            >
              一并审阅 · {own.length + others.length} 项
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
          {disabled && <small>请先结束编辑或等待更新完成。</small>}
        </>
      )}
      {open && (
        <>
          {proposalIds ? (
            <div className="lc-bar lc-delivery-meta">
              <small>
                v{doc.revision} · {reviews.length} 项 · 请在 {time(new Date(expires).toISOString())} 前确认
              </small>
              {backButton}
            </div>
          ) : (
            <small className="lc-delivery-meta-line">
              v{doc.revision} · {reviews.length} 项 · 请在 {time(new Date(expires).toISOString())} 前确认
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
            <small>下一步将在系统窗口中确认{one ? "。" : "，逐项记录结果。"}</small>
            <button
              className="vl-modal-pill-btn is-primary lc-primary"
              type="button"
              onClick={issue}
              disabled={!!schedule?.onlyIfPending && !canSchedulePending(reviews)}
            >
              {schedule?.onlyIfPending
                ? "按条件授权" + (one ? "发送" : " " + reviews.length + " 项")
                : (schedule ? "授权稍后" : "确认") + submitLabel}
              …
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
          {(available.length > 0 || open) && <h4>执行记录</h4>}
          {records.filter(visible).map(line)}
          {history.length > 0 && (
            <details>
              <summary>更早的执行记录 · {history.length}</summary>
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
    ? "回执待核对"
    : needsReview
      ? "核对执行记录"
      : available.length
        ? "审阅与签发"
        : "执行记录";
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
        <small>{selectedPreview.kind === "draft" ? "尚未发送" : "尚未写入"}</small>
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
              {open ? "签发前核对" : label}
            </Dialog.Title>
            <div className="lc-modal-head-actions">
              {!open && records.length > 0 && refreshButton}
              <Dialog.Close asChild>
                <button type="button" disabled={writing} aria-label="关闭" className="vl-settings-close">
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
