import { formatLocaleDateTime, type I18nKey, t as translate } from "@veloom/shared/I18n.js";
import type { CoreProposal } from "@veloom/shared/LoomCoreTypes.js";
import type {
  DeliveryIssue,
  DeliveryReceipt,
  DeliveryReview,
  DeliveryStatus,
  LoomDeliveryBridge,
} from "@veloom/shared/LoomDelivery.js";
import { Calendar, FilePenLine, Mail, Send } from "lucide-react";
import { Fragment } from "react";
import { useT } from "../app/UseLocale.js";
import { DisclosureNotice } from "./CoreRedaction.js";
import { formatAttachmentSize } from "./MailDraftExtras.js";

export const deliveryLimit = 8;
export type Timing = Omit<DeliveryIssue, "reviewId">;
export interface Schedule {
  start: string;
  end: string;
  onlyIfPending?: true;
}
export type ReviewMaterial = {
  view: DeliveryReview;
  proposal: Pick<
    CoreProposal,
    "id" | "kind" | "state" | "targetRef" | "refs" | "body" | "target" | "title" | "risk" | "edited"
  >;
};

const minute = 60000;
const horizon = 24 * 60 * minute;
function localMinute(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * minute).toISOString().slice(0, 16);
}

export function defaultSchedule(now: number, start?: string): Schedule {
  const at = start ? Date.parse(start) : Math.ceil(now / minute) * minute + 30 * minute;
  if (!Number.isFinite(at)) return { start: start ?? "", end: "" };
  return { start: start ?? localMinute(at), end: localMinute(Math.min(at + 10 * minute, now + horizon)) };
}

export function deliveryWindow(schedule: Schedule | null, now: number): Timing {
  if (!schedule) return {};
  const begin = Date.parse(schedule.start),
    end = Date.parse(schedule.end);
  if (
    !Number.isFinite(begin) ||
    !Number.isFinite(end) ||
    localMinute(begin) !== schedule.start ||
    localMinute(end) !== schedule.end
  ) {
    throw new Error(translate("dr.win.invalidLocal"));
  }
  if (begin <= now) throw new Error(translate("dr.win.startPassed"));
  if (begin >= now + horizon || end > now + horizon) throw new Error(translate("dr.win.within24h"));
  if (end <= begin) throw new Error(translate("dr.win.endAfterStart"));
  return {
    notBefore: new Date(begin).toISOString(),
    expiresAt: new Date(end).toISOString(),
    ...(schedule.onlyIfPending ? { onlyIfPending: true } : {}),
  };
}

export const time = (iso: string) =>
  Number.isFinite(Date.parse(iso))
    ? formatLocaleDateTime(Date.parse(iso), {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : translate("dr.timePending");
export const canRevoke = (s: DeliveryStatus) => s === "authorized" || s === "attempting";
export const canVerify = (s: DeliveryStatus) => s === "unknown" || s === "accepted";
export const needsAttention = (r: DeliveryReceipt) => canRevoke(r.status) || canVerify(r.status);

export function isPluginChannelView(view: Pick<DeliveryReview, "kind" | "channel">): boolean {
  return view.channel === "plugin_cli" || view.channel === "plugin_mcp";
}

export function targetLabel(p: Pick<CoreProposal, "kind" | "target">) {
  return p.kind === "draft" ? p.target.split(" · ")[0] : p.target;
}
export const itemLabel = (p: Pick<CoreProposal, "kind" | "target" | "title">) =>
  p.title + " · " + targetLabel(p);

// The host alone derives the condition. A title, suggested recipient or a
// free-form instruction must never create, widen or substitute for one.
export function canSchedulePending(entries: ReviewMaterial[]) {
  return (
    !!entries.length &&
    entries.every(
      ({ view, proposal }) =>
        view.kind === "draft" &&
        proposal.kind === "draft" &&
        proposal.state === "preview" &&
        !!proposal.targetRef &&
        proposal.refs.includes(proposal.targetRef) &&
        view.item.proposal === proposal.id &&
        view.body === proposal.body &&
        !!view.body.trim() &&
        !!view.from.trim() &&
        !!view.subject.trim() &&
        /^[^\s<>@]+@[^\s<>@]+$/.test(view.target) &&
        view.target === targetLabel(proposal) &&
        !!view.thread?.trim() &&
        typeof view.pendingSubject === "string" &&
        !!view.pendingSubject.trim()
    )
  );
}

/** Only host-issued review IDs and optional times cross the signing boundary. */
export async function requestDelivery(
  core: Pick<LoomDeliveryBridge, "deliveryIssue" | "deliveryBatch">,
  views: ReviewMaterial[],
  schedule: Schedule | null,
  now: number
) {
  if (
    !views.length ||
    views.length > deliveryLimit ||
    views.some(({ view }) => !(Date.parse(view.expiresAt) > now))
  ) {
    throw new Error(translate("dr.err.reviewExpired"));
  }
  const window = deliveryWindow(schedule, now);
  if (window.onlyIfPending && !canSchedulePending(views))
    throw new Error(translate("dr.err.pendingUnverified"));
  const reviewIds = views.map((v) => v.view.reviewId);
  const results =
    views.length === 1
      ? [{ reviewId: reviewIds[0], receipt: await core.deliveryIssue({ reviewId: reviewIds[0], ...window }) }]
      : await core.deliveryBatch({ reviewIds, ...window });
  const receipts: DeliveryReceipt[] = [];
  const errors: string[] = [];
  for (const { view, proposal } of views) {
    const matches = results.filter((row) => row.reviewId === view.reviewId);
    const r = matches[0]?.receipt;
    if (
      matches.length !== 1 ||
      !r ||
      r.item.id !== view.item.id ||
      r.item.proposal !== proposal.id ||
      r.item.revision !== view.item.revision ||
      r.kind !== view.kind ||
      (window.onlyIfPending && r.pendingSubject !== view.pendingSubject)
    ) {
      errors.push(itemLabel(proposal) + " · " + (matches[0]?.error || translate("dr.err.receiptPending")));
    } else receipts.push(r);
  }
  return { receipts, errors };
}

export function parseDeliveryDiffHunks(body: string): Array<{ del: string; ins: string | null }> | null {
  const chunks = body.split("\n@@\n");
  const parsed: Array<{ del: string; ins: string | null }> = [];
  for (const chunk of chunks) {
    const split = chunk.indexOf("\n+ ");
    if (split < 0) return null;
    if (chunks.length > 1 && !chunk.startsWith("− ")) return null;
    const del = chunk.slice(0, split);
    const rawIns = chunk.slice(split + 1);
    // "+ " with nothing following represents a pure deletion (after === ""); omit empty <ins>.
    const ins = rawIns.length > 2 ? rawIns : null;
    parsed.push({ del, ins });
  }
  return parsed.length > 0 ? parsed : null;
}

export function ReviewContent({ entry, fallbackRisk }: { entry: ReviewMaterial; fallbackRisk?: string }) {
  const { t } = useT();
  const { view, proposal } = entry;
  const isCalendarWrite = view.channel === "calendar_write" && Boolean(view.calendarMeta);
  const outbound = view.kind === "draft" && !isCalendarWrite;
  const pluginChannel = isPluginChannelView(view);
  const risk = view.risk || proposal.risk || fallbackRisk;
  const diffHunks = outbound || isCalendarWrite ? null : parseDeliveryDiffHunks(view.body);
  return (
    <article className="lc-delivery-content">
      <div className="lc-delivery-title">
        {isCalendarWrite ? (
          <Calendar size={16} />
        ) : pluginChannel ? (
          <Send size={16} />
        ) : outbound ? (
          <Mail size={16} />
        ) : (
          <FilePenLine size={16} />
        )}
        <b>{view.title}</b>
        <small>
          {isCalendarWrite
            ? t("dr.cal.writeMac")
            : view.pluginActionLabel
              ? `${view.pluginActionLabel} · ${proposal.edited ? t("dr.author.editedByMe") : t("dr.author.aiDrafted")}`
              : proposal.edited
                ? t("dr.author.editedByMe")
                : t("dr.author.aiDrafted")}
        </small>
      </div>
      <DisclosureNotice
        body={view.body}
        risk={risk}
        file={!outbound && !isCalendarWrite}
        recipient={outbound ? view.target : undefined}
      />
      <dl className="lc-delivery-addresses">
        {isCalendarWrite && view.calendarMeta ? (
          <>
            <dt>{t("dr.cal.account")}</dt>
            <dd>
              <bdi>{view.calendarMeta.account}</bdi>
            </dd>
            <dt>{t("dr.cal.targetCalendar")}</dt>
            <dd>
              <strong>
                <bdi>{view.calendarMeta.calendarTitle}</bdi>
              </strong>
            </dd>
            <dt>{t("dr.cal.eventTitle")}</dt>
            <dd>
              <bdi>{view.subject}</bdi>
            </dd>
            <dt>{t("dr.cal.timeRange")}</dt>
            <dd>
              <bdi dir="ltr">
                {time(view.calendarMeta.startIso)} – {time(view.calendarMeta.endIso)}
                {view.calendarMeta.timezone ? ` (${view.calendarMeta.timezone})` : ""}
                {view.calendarMeta.allDay ? ` · ${t("dr.cal.allDay")}` : ""}
              </bdi>
            </dd>
            {view.calendarMeta.location && (
              <>
                <dt>{t("dr.cal.location")}</dt>
                <dd>
                  <bdi>{view.calendarMeta.location}</bdi>
                </dd>
              </>
            )}
            {view.calendarMeta.duplicateRisk && (
              <>
                <dt>{t("dr.cal.conflictNote")}</dt>
                <dd>{view.calendarMeta.duplicateRisk}</dd>
              </>
            )}
            {view.calendarMeta.syncNote && (
              <>
                <dt>{t("dr.cal.writeNote")}</dt>
                <dd>{view.calendarMeta.syncNote}</dd>
              </>
            )}
          </>
        ) : (
          <>
            <dt>
              {pluginChannel
                ? t("dr.field.receiver")
                : outbound
                  ? t("dr.field.recipient")
                  : t("dr.field.originalFile")}
            </dt>
            <dd>
              <bdi dir="ltr">
                <strong>{view.target}</strong>
              </bdi>
            </dd>
            <dt>
              {pluginChannel
                ? t("dr.field.sendChannel")
                : outbound
                  ? t("dr.field.sender")
                  : t("dr.field.workspace")}
            </dt>
            <dd>
              <bdi dir="ltr">{view.from}</bdi>
            </dd>
            {!!view.cc?.length && (
              <>
                <dt>{t("dr.field.ccParen")}</dt>
                <dd>
                  <bdi dir="ltr">{view.cc.join(", ")}</bdi>
                </dd>
              </>
            )}
            {!!view.attachmentNames?.length && (
              <>
                <dt>{t("dr.field.attachments")}</dt>
                <dd>
                  {view.attachmentNames.map((name, index) => (
                    <div key={index}>
                      <bdi>{name}</bdi>
                      {typeof view.attachmentSizes?.[index] === "number" && (
                        <small> · {formatAttachmentSize(view.attachmentSizes[index])}</small>
                      )}
                      {view.attachmentVersions?.[index] && (
                        <small title={view.attachmentVersions[index]}>
                          {" "}
                          · SHA-256 {view.attachmentVersions[index].slice(0, 12)}
                        </small>
                      )}
                    </div>
                  ))}
                  {typeof view.attachmentLimitBytes === "number" && (
                    <small>
                      {t("dr.mail.verifyLimit", { size: formatAttachmentSize(view.attachmentLimitBytes) })}
                    </small>
                  )}
                </dd>
              </>
            )}
            {view.pluginTargetMeta && !view.pluginTaskMeta && (
              <>
                {view.pluginTargetMeta.chatId && (
                  <>
                    <dt>{t("dr.plugin.chatId")}</dt>
                    <dd>
                      <bdi dir="ltr">{view.pluginTargetMeta.chatId}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTargetMeta.identityKind && view.pluginTargetMeta.identityKind !== "unknown" && (
                  <>
                    <dt>{t("dr.plugin.identity")}</dt>
                    <dd>
                      {view.pluginTargetMeta.identityKind === "bot"
                        ? t("dr.plugin.botIdentity")
                        : t("dr.plugin.personalIdentity")}
                    </dd>
                  </>
                )}
                {view.pluginTargetMeta.originSnippet && (
                  <>
                    <dt>{t("dr.plugin.originMessage")}</dt>
                    <dd>
                      <bdi>{view.pluginTargetMeta.originSnippet}</bdi>
                    </dd>
                  </>
                )}
              </>
            )}
            {view.pluginTaskMeta && (
              <>
                <dt>{t("dr.plugin.taskTitle")}</dt>
                <dd>
                  <bdi>{view.pluginTaskMeta.title}</bdi>
                </dd>
                {view.pluginTaskMeta.assignee && (
                  <>
                    <dt>{t("dr.field.assignee")}</dt>
                    <dd>
                      <bdi>{view.pluginTaskMeta.assignee}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTaskMeta.dueAt && (
                  <>
                    <dt>{t("dr.field.dueAt")}</dt>
                    <dd>
                      <bdi dir="ltr">{view.pluginTaskMeta.dueAt}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTaskMeta.listName && (
                  <>
                    <dt>{t("dr.plugin.taskList")}</dt>
                    <dd>
                      <bdi>{view.pluginTaskMeta.listName}</bdi>
                    </dd>
                  </>
                )}
              </>
            )}
            {outbound && (
              <>
                <dt>{pluginChannel ? t("dr.plugin.linkedMatter") : t("dr.field.subject")}</dt>
                <dd>
                  <bdi>{view.subject}</bdi>
                </dd>
                {view.thread && (
                  <>
                    <dt>{t("dr.mail.originThread")}</dt>
                    <dd className="lc-delivery-thread">
                      <bdi dir="ltr">{view.thread}</bdi>
                    </dd>
                  </>
                )}
              </>
            )}
          </>
        )}
      </dl>
      <div
        className="lc-delivery-copy"
        role="group"
        aria-label={
          isCalendarWrite
            ? t("dr.cal.eventDetail")
            : pluginChannel
              ? view.pluginActionLabel || t("dr.plugin.channelContent")
              : outbound
                ? t("dr.mail.replyBody")
                : t("dr.file.diffAria")
        }
      >
        {!diffHunks
          ? view.body
          : diffHunks.map((hunk, idx) => (
              <Fragment key={idx}>
                <del>{hunk.del}</del>
                {hunk.ins !== null && <ins>{hunk.ins}</ins>}
              </Fragment>
            ))}
      </div>
    </article>
  );
}

const STATUS_KEYS: Record<DeliveryStatus, I18nKey> = {
  authorized: "dr.status.authorized",
  attempting: "dr.status.attempting",
  accepted: "dr.status.accepted",
  verified: "dr.status.verified",
  unknown: "dr.status.unknown",
  rejected: "dr.status.rejected",
  expired: "dr.status.expired",
  revoked: "dr.status.revoked",
  changed: "dr.status.changed",
};

export const statuses: Record<DeliveryStatus, string> = {
  get authorized() {
    return translate(STATUS_KEYS.authorized);
  },
  get attempting() {
    return translate(STATUS_KEYS.attempting);
  },
  get accepted() {
    return translate(STATUS_KEYS.accepted);
  },
  get verified() {
    return translate(STATUS_KEYS.verified);
  },
  get unknown() {
    return translate(STATUS_KEYS.unknown);
  },
  get rejected() {
    return translate(STATUS_KEYS.rejected);
  },
  get expired() {
    return translate(STATUS_KEYS.expired);
  },
  get revoked() {
    return translate(STATUS_KEYS.revoked);
  },
  get changed() {
    return translate(STATUS_KEYS.changed);
  },
};
