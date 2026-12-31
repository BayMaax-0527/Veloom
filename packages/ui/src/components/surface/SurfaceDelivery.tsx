import { useId, useState, type ReactNode } from "react";
import { Calendar, Mail } from "lucide-react";
import type { Widget } from "@veloom/shared/surface/SurfaceProtocol.js";
import type { SurfaceActionResult } from "@veloom/shared/surface/SurfaceStorage.js";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import { Input } from "../../primitives/Input.js";
import { pushFloatingToast } from "../FloatingToast.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import styles from "./SurfaceWidgets.module.css";

type Card<K extends "LoomiDraft" | "LoomiEvent"> = {
  elementId: string;
  data: Extract<Widget, { type: K }>["props"];
  bridge: SurfaceBridge;
};

function useConfirmation(
  failure: "ms.surface.mailSendFailed" | "ms.surface.eventCreateFailed",
  prior?: SurfaceActionResult
) {
  const [receipt, setReceipt] = useState(prior);
  const [busy, setBusy] = useState(false);
  const { t } = useT();
  async function run(action: () => Promise<SurfaceActionResult>) {
    if (busy || prior || receipt) return;
    setBusy(true);
    try {
      const result = await action();
      if (result.ok || result.status === "unknown") setReceipt(result);
      else
        pushFloatingToast(t(failure, { error: result.error || t("ms.surface.actionExpired") }), {
          tone: "error",
        });
    } catch (error) {
      pushFloatingToast(error instanceof Error ? error.message : String(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return { receipt: prior ?? receipt, busy, run };
}

function Status({ receipt, mail }: { receipt: SurfaceActionResult; mail?: boolean }) {
  const { t } = useT();
  const verified = receipt.status === "verified";
  return (
    <div role="status" className={styles.bodyText}>
      <strong>
        {mail
          ? verified
            ? t("ms.surface.mailSent")
            : receipt.status === "accepted"
              ? t("ms.surface.mailAccepted")
              : t("ms.surface.mailUnknown")
          : verified
            ? t("ms.surface.eventCreated")
            : receipt.status === "accepted"
              ? t("ms.surface.eventAccepted")
              : t("ms.surface.eventUnknown")}
      </strong>
      {receipt.detail && <div>{receipt.detail}</div>}
      {receipt.conflictTitle && <div>{t("ms.surface.eventOverlap", { title: receipt.conflictTitle })}</div>}
      {receipt.error && <div>{receipt.error}</div>}
    </div>
  );
}

function localDate(value?: string | number) {
  if (value === undefined) return "";
  const date = new Date(typeof value === "string" && value.length === 10 ? value + "T00:00" : value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

function initialTarget<T extends { id: string; name: string; email?: string }>(
  targets: T[],
  selector?: string
) {
  const name = selector?.trim().toLowerCase();
  if (!name) return targets[0]?.id ?? "";
  return (
    (
      targets.find((t) => t.id.toLowerCase() === name) ??
      targets.find((t) => t.email?.toLowerCase() === name || t.name.toLowerCase() === name)
    )?.id ?? ""
  );
}

export function SurfaceMailCard({
  elementId,
  data,
  bridge,
  copy,
  ask,
}: Card<"LoomiDraft"> & {
  copy: (body: string) => ReactNode;
  ask?: (text: string) => void;
}) {
  const { t } = useT();
  const id = useId();
  const { receipt, busy, run } = useConfirmation(
    "ms.surface.mailSendFailed",
    bridge.receipts?.["mail:" + elementId]
  );
  const accounts = bridge.targets?.accounts ?? [];
  const [accountId, setAccount] = useState(() => initialTarget(accounts, data.account));
  const [to, setTo] = useState(data.to ?? "");
  const [cc, setCc] = useState(data.cc?.join(", ") ?? "");
  const [body, setBody] = useState(data.body);
  const [subject, setSubject] = useState(data.title);
  const [deadline, setDeadline] = useState(() => localDate(data.followUpExpectation?.expectedByMs));
  const [follow, setFollow] = useState(Boolean(data.followUpExpectation?.expectsReply));
  const account = accounts.find((a) => a.id === accountId);
  const visible = receipt?.mail;
  const enabled = !!(accounts.length && bridge.sendMail && !bridge.outboundBlocked);
  const send = async () => {
    if (!account || !bridge.sendMail) return;
    const submit = bridge.sendMail;
    const recipients = cc
      .split(/[,;，；]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    await run(() =>
      submit({
        elementId,
        accountId,
        from: account.email,
        to: to.trim(),
        cc: recipients,
        subject: subject.trim(),
        body: body.trim(),
        inReplyTo: data.inReplyTo,
        ...(follow
          ? {
              followUpExpectation: {
                ...data.followUpExpectation,
                expectsReply: true,
                expectedByMs:
                  deadline === localDate(data.followUpExpectation?.expectedByMs)
                    ? data.followUpExpectation?.expectedByMs
                    : deadline
                      ? Date.parse(deadline)
                      : undefined,
                counterpartyName:
                  to.trim() === data.to ? data.followUpExpectation?.counterpartyName : undefined,
              },
            }
          : {}),
      })
    );
  };
  return (
    <section
      className={styles.card}
      aria-label={visible?.subject ?? subject}
      data-loomi-suggestion="LoomiDraft"
    >
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneComm}`}>
          <Mail size={15} />
        </span>
        <div className={styles.headMain}>
          <strong className={styles.title}>{t("ms.surface.draftSuggestion")}</strong>
          {receipt && <Status receipt={receipt} mail />}
        </div>
      </div>
      {receipt ? (
        <div className={styles.body}>
          <strong>{visible?.subject ?? subject}</strong>
          <span>
            {t("ms.surface.mailTo")} · {visible?.to ?? to}
          </span>
          {!!(visible?.cc?.length ?? cc) && (
            <span>
              {t("ms.surface.mailCc")} · {visible?.cc?.join(", ") ?? cc}
            </span>
          )}
          <div className={styles.mailExcerpt}>{visible?.body ?? body}</div>
        </div>
      ) : (
        <div className={styles.body}>
          {enabled && (
            <label className={styles.deliveryField}>
              {t("ms.surface.mailFrom")}
              <select value={accountId} disabled={busy} onChange={(e) => setAccount(e.target.value)}>
                {!account && <option value="">{t("ms.surface.chooseSender")}</option>}
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.email}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label htmlFor={id + "-mailTo"} className={styles.deliveryField}>
            {t("ms.surface.mailTo")}
            <Input
              id={id + "-mailTo"}
              size="sm"
              type="email"
              value={to}
              disabled={busy}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <label htmlFor={id + "-mailCc"} className={styles.deliveryField}>
            {t("ms.surface.mailCc")}
            <Input
              id={id + "-mailCc"}
              size="sm"
              type="email"
              multiple
              value={cc}
              disabled={busy}
              onChange={(e) => setCc(e.target.value)}
            />
          </label>
          <label htmlFor={id + "-mailSubject"} className={styles.deliveryField}>
            {t("ms.surface.mailSubject")}
            <Input
              id={id + "-mailSubject"}
              size="sm"
              value={subject}
              disabled={busy}
              onChange={(e) => setSubject(e.target.value)}
            />
          </label>
          <textarea
            aria-label={t("ms.surface.mailBody")}
            rows={5}
            disabled={busy}
            className={styles.mailExcerpt}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          {enabled && data.followUpExpectation?.expectsReply && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={follow}
                  disabled={busy}
                  onChange={(e) => setFollow(e.target.checked)}
                />{" "}
                {t("ms.surface.trackReply")}
              </label>
              {follow && (
                <label htmlFor={id + "-replyBy"} className={styles.deliveryField}>
                  {t("ms.surface.replyBy")}
                  <Input
                    id={id + "-replyBy"}
                    type="datetime-local"
                    step="1"
                    value={deadline}
                    size="sm"
                    disabled={busy}
                    onChange={(e) => setDeadline(e.target.value)}
                  />
                </label>
              )}
            </>
          )}
          {!enabled && (
            <span className={styles.footHint}>
              {bridge.outboundBlocked ? t("ms.surface.outboundBlocked") : t("ms.surface.copyInstead")}
            </span>
          )}
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>{copy(visible?.body ?? body)}</div>
        <div className={styles.footRight}>
          {ask && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => ask(t("ms.surface.askContinueEval", { title: visible?.subject ?? subject }))}
            >
              {t("ms.surface.draftFollowUp")}
            </button>
          )}
          {!receipt && enabled && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnAccent}`}
              disabled={busy || !account || !subject.trim() || !to.trim() || !body.trim()}
              onClick={() => void send()}
            >
              {busy ? t("ms.surface.mailSending") : t("ms.surface.mailConfirmSend")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export function SurfaceCalendarCard({
  elementId,
  data,
  bridge,
  promote,
}: Card<"LoomiEvent"> & { promote: (title: string) => ReactNode }) {
  const { t } = useT();
  const id = useId();
  const { receipt, busy, run } = useConfirmation(
    "ms.surface.eventCreateFailed",
    bridge.receipts?.["cal:" + elementId]
  );
  const visible = receipt?.event;
  const calendars = bridge.targets?.calendars ?? [];
  const [calendarId, setCalendar] = useState(() => initialTarget(calendars, data.calendarId));
  const [title, setTitle] = useState(data.title);
  const [start, setStart] = useState(() => localDate(data.startIso));
  const [end, setEnd] = useState(() => localDate(data.endIso));
  const [location, setLocation] = useState(data.location ?? "");
  const [notes, setNotes] = useState(data.body ?? "");
  const [allDay, setAllDay] = useState(Boolean(data.allDay));
  const fieldValue = (value: string) =>
    allDay ? value.slice(0, 10) : value.length === 10 ? value + "T00:00" : value;
  const timestamp = (value: string) => Date.parse(fieldValue(value) + (allDay ? "T00:00" : ""));
  const valid = Boolean(title.trim() && timestamp(start) < timestamp(end));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const create = bridge.createCalendarEvent;
  const enabled = Boolean(calendars.length && create);
  const exportIcs = tryGetVeloomClient()?.surface.exportCalendarIcs;
  const event = () => ({
    elementId,
    calendarId,
    title: title.trim(),
    startIso: new Date(timestamp(start)).toISOString(),
    endIso: new Date(timestamp(end)).toISOString(),
    location: location.trim(),
    notes: notes.trim(),
    allDay,
  });
  async function saveIcs() {
    if (!exportIcs || !valid) return;
    const { startIso, endIso, title, allDay, location, notes } = event();
    try {
      const result = await exportIcs({
        title,
        startIso,
        endIso,
        allDay,
        timezone,
        location,
        description: notes,
        ...(allDay ? { endIsExclusive: true } : {}),
      });
      if (!result.canceled)
        pushFloatingToast(
          result.ok
            ? t("lc.rich.exportedIcs", { name: result.fileName ?? "schedule.ics" })
            : (result.error ?? t("lc.exportIcsFailed")),
          { tone: result.ok ? "success" : "error" }
        );
    } catch (error) {
      pushFloatingToast(error instanceof Error ? error.message : String(error), { tone: "error" });
    }
  }
  const time = visible
    ? localDate(visible.startIso) + " – " + localDate(visible.endIso)
    : valid
      ? fieldValue(start) + " – " + fieldValue(end)
      : data.time;
  return (
    <section className={styles.card} aria-label={visible?.title ?? title} data-loomi-suggestion="LoomiEvent">
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneEvent}`}>
          <Calendar size={15} />
        </span>
        <div className={styles.headMain}>
          <strong className={styles.title}>{t("ms.surface.eventSuggestion")}</strong>
          {receipt && <Status receipt={receipt} />}
          <div className={styles.metaRow}>{timezone}</div>
        </div>
      </div>
      {receipt ? (
        <div className={styles.body}>
          <strong>{visible?.title ?? title}</strong>
          <span>{time.replaceAll("T", " ")}</span>
          <span>{visible?.location ?? location}</span>
          <div className={styles.bodyText}>{visible?.notes ?? notes}</div>
        </div>
      ) : (
        <div className={styles.body}>
          {enabled && (
            <label className={styles.deliveryField}>
              {t("ms.surface.eventCalendar")}
              <select value={calendarId} disabled={busy} onChange={(e) => setCalendar(e.target.value)}>
                {!calendarId && <option value="">{t("ms.surface.chooseCalendar")}</option>}
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {[c.sourceTitle, c.name].filter(Boolean).join(" · ")}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label htmlFor={id + "-eventTitle"} className={styles.deliveryField}>
            {t("ms.surface.eventTitle")}
            <Input
              id={id + "-eventTitle"}
              size="sm"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {(!start || !end) && <span>{data.time}</span>}
          <label>
            <input
              type="checkbox"
              checked={allDay}
              disabled={busy}
              onChange={(e) => setAllDay(e.target.checked)}
            />{" "}
            {t("ms.surface.allDay")}
          </label>
          <label htmlFor={id + "-eventStart"} className={styles.deliveryField}>
            {t("ms.surface.eventStart")}
            <Input
              id={id + "-eventStart"}
              size="sm"
              type={allDay ? "date" : "datetime-local"}
              step="1"
              value={fieldValue(start)}
              disabled={busy}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label htmlFor={id + "-eventEndExclusive"} className={styles.deliveryField}>
            {allDay ? t("ms.surface.eventEndExclusive") : t("ms.surface.eventEnd")}
            <Input
              id={id + "-eventEndExclusive"}
              size="sm"
              type={allDay ? "date" : "datetime-local"}
              step="1"
              value={fieldValue(end)}
              disabled={busy}
              onChange={(e) => setEnd(e.target.value)}
            />
          </label>
          <label htmlFor={id + "-eventLocation"} className={styles.deliveryField}>
            {t("ms.surface.eventLocation")}
            <Input
              id={id + "-eventLocation"}
              size="sm"
              value={location}
              disabled={busy}
              onChange={(e) => setLocation(e.target.value)}
            />
          </label>
          <textarea
            rows={2}
            aria-label={t("ms.surface.eventNotes")}
            placeholder={t("ms.surface.eventNotes")}
            className={styles.mailExcerpt}
            value={notes}
            disabled={busy}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          {promote((visible?.title ?? title) + " · " + time.replaceAll("T", " "))}
        </div>
        <div className={styles.footRight}>
          {!receipt && enabled && calendarId && create && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnAccent}`}
              disabled={busy || !calendarId || !valid}
              onClick={() => void run(() => create(event()))}
            >
              {busy ? t("ms.surface.eventCreating") : t("ms.surface.eventConfirmCreate")}
            </button>
          )}
          {!receipt && (!enabled || !calendarId) && exportIcs && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSoft}`}
              disabled={!valid}
              onClick={() => void saveIcs()}
            >
              {t("lc.rich.exportIcs")}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
