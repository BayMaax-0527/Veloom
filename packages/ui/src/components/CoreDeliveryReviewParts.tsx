import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import {
  AlertTriangle,
  Calendar,
  CircleCheck,
  Clock3,
  FilePenLine,
  Mail,
  Search,
  Send,
  Undo2,
} from "lucide-react";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type {
  DeliveryIssue,
  DeliveryReceipt,
  DeliveryReview,
  DeliveryStatus,
  LoomDeliveryBridge,
} from "../../../shared/src/LoomDelivery.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { previewIdentity } from "./CorePreviewAccess.js";
import { DisclosureNotice } from "./CoreRedaction.js";
import { CoreDeliveryImpact } from "./CoreDeliveryImpact.js";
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
export type Reviewed = { proposal: CoreProposal; view: DeliveryReview; basis?: string };
export const reviewBasis = (doc: CoreDocument, p: CoreProposal) =>
  JSON.stringify([previewIdentity(doc, p), p.taskId, p.body, p.documentRefs, p.risk, p.edited, doc.risk]);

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
    throw new Error("请填写完整、有效的本地时间。");
  }
  if (begin <= now) throw new Error("开始时间已过，请调整时段或选择立即执行。");
  if (begin >= now + horizon || end > now + horizon) throw new Error("请选择未来 24 小时内的时段。");
  if (end <= begin) throw new Error("截止时间须晚于开始时间。");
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
    : "时间待核实";
export const canRevoke = (s: DeliveryStatus) => s === "authorized" || s === "attempting";
export const canVerify = (s: DeliveryStatus) => s === "unknown" || s === "accepted";
export const needsAttention = (r: DeliveryReceipt) => canRevoke(r.status) || canVerify(r.status);

export function candidates(doc: CoreDocument, receipts: DeliveryReceipt[]) {
  if (doc.status !== "current" || doc.pendingStage) return [];
  return doc.proposals.filter(
    (p) =>
      (p.kind === "draft" || p.kind === "patch") &&
      p.state === "preview" &&
      !!p.target &&
      !!p.targetRef &&
      p.refs.includes(p.targetRef) &&
      !!p.body.trim() &&
      !receipts.some(
        (r) =>
          r.item.id === doc.id &&
          r.item.proposal === p.id &&
          (needsAttention(r) ||
            (r.amendment && r.amendment.reviewRevision !== doc.revision) ||
            ((r.status === "verified" || (r.status === "rejected" && !r.amendment)) &&
              (p.kind === "draft" || r.item.revision === doc.revision)))
      )
  );
}

export function isPluginChannelProposal(doc: CoreDocument, p: CoreProposal): boolean {
  if (p.kind !== "draft") return false;
  const targetRef = p.targetRef ? doc.evidence.find((e) => e.id === p.targetRef) : undefined;
  if (targetRef && (targetRef.source.startsWith("cli:") || targetRef.source.startsWith("mcp:"))) {
    return true;
  }
  const head = p.target.split(" · ")[0]?.trim() ?? "";
  return Boolean(head && !head.includes("@"));
}

export function isPluginChannelView(view: Pick<DeliveryReview, "kind" | "channel">): boolean {
  return view.channel === "plugin_cli" || view.channel === "plugin_mcp";
}

export function targetLabel(p: Pick<CoreProposal, "kind" | "target">) {
  return p.kind === "draft" ? p.target.split(" · ")[0] : p.target;
}
export const itemLabel = (p: Pick<CoreProposal, "kind" | "target" | "title">) =>
  p.title + " · " + targetLabel(p);

export async function readReviews(
  core: Pick<LoomDeliveryBridge, "deliveryReview">,
  doc: CoreDocument,
  choices: CoreProposal[]
) {
  const results = await Promise.allSettled(
    choices.map(async (proposal) => {
      const view = await core.deliveryReview({ id: doc.id, revision: doc.revision, proposal: proposal.id });
      if (
        view.item.id !== doc.id ||
        view.item.revision !== doc.revision ||
        view.item.proposal !== proposal.id ||
        view.kind !== proposal.kind ||
        view.title !== proposal.title ||
        view.body !== proposal.body ||
        !view.reviewId ||
        !view.from ||
        !view.target ||
        !view.subject ||
        !Number.isFinite(Date.parse(view.expiresAt)) ||
        (view.kind === "patch" &&
          !view.target.replaceAll("\\", "/").endsWith("/" + proposal.target.replaceAll("\\", "/"))) ||
        (view.kind === "draft" &&
          ((!view.channel && !view.thread) ||
            (view.channel === "mail_reply" && !view.thread) ||
            (isPluginChannelView(view)
              ? !(view.target === targetLabel(proposal) || view.target === proposal.target)
              : view.target !== targetLabel(proposal))))
      ) {
        throw new Error("内容或对象已变化，请刷新后重新审阅。");
      }
      return { proposal, view };
    })
  );
  const ready: Reviewed[] = [];
  const errors: string[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") ready.push(result.value);
    else errors.push(itemLabel(choices[i]) + " · " + formatIpcError(result.reason, "无法核实，请更新脉络。"));
  });
  return { ready, errors };
}

// A sibling edit increments the whole context revision. Never reuse an old
// authorization or silently adopt a new body. Only retain unchanged selections
// after fresh host checks, with the original time limit and another confirmation.
export async function recheckReviews(
  core: Pick<LoomDeliveryBridge, "deliveryReview">,
  doc: CoreDocument,
  available: CoreProposal[],
  previous: Reviewed[],
  now: number
) {
  const matches = previous.flatMap((row) => {
    const p = available.find((p) => p.id === row.proposal.id);
    return p &&
      row.basis === reviewBasis(doc, p) &&
      Date.parse(row.view.expiresAt) > now &&
      doc.revision >= row.view.item.revision
      ? [p]
      : [];
  });
  const checked = await readReviews(core, doc, matches);
  const ready: Reviewed[] = [];
  for (const { proposal, view } of checked.ready) {
    const old = previous.find((r) => r.proposal.id === proposal.id)!.view;
    if (
      view.target !== old.target ||
      view.channel !== old.channel ||
      view.from !== old.from ||
      view.subject !== old.subject ||
      view.thread !== old.thread ||
      view.body !== old.body ||
      view.title !== old.title ||
      view.kind !== old.kind ||
      view.risk !== old.risk ||
      view.pendingSubject !== old.pendingSubject ||
      JSON.stringify(view.cc ?? []) !== JSON.stringify(old.cc ?? []) ||
      JSON.stringify(view.attachmentNames ?? []) !== JSON.stringify(old.attachmentNames ?? []) ||
      JSON.stringify(view.attachmentVersions ?? []) !== JSON.stringify(old.attachmentVersions ?? []) ||
      JSON.stringify(view.attachmentSizes ?? []) !== JSON.stringify(old.attachmentSizes ?? []) ||
      view.pluginActionLabel !== old.pluginActionLabel ||
      JSON.stringify(view.pluginTaskMeta ?? null) !== JSON.stringify(old.pluginTaskMeta ?? null) ||
      JSON.stringify(view.pluginTargetMeta ?? null) !== JSON.stringify(old.pluginTargetMeta ?? null) ||
      JSON.stringify(view.calendarMeta ?? null) !== JSON.stringify(old.calendarMeta ?? null)
    )
      continue;
    const expiresAt = new Date(Math.min(Date.parse(view.expiresAt), Date.parse(old.expiresAt))).toISOString();
    ready.push({ proposal, view: { ...view, expiresAt }, basis: reviewBasis(doc, proposal) });
  }
  const count = previous.length - ready.length;
  return { ready, errors: count ? [count + " 项内容或依据已变化，已移出本次签发。请重新选择并审阅。"] : [] };
}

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
    throw new Error("审阅已过期，请重新核对。");
  }
  const window = deliveryWindow(schedule, now);
  if (window.onlyIfPending && !canSchedulePending(views))
    throw new Error("未能核实原邮件、收件人或待交内容，请重新选择并审阅。");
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
      errors.push(
        itemLabel(proposal) + " · " + (matches[0]?.error || "回执待核实，请刷新记录，切勿重复提交。")
      );
    } else receipts.push(r);
  }
  return { receipts, errors };
}

export function ReviewContent({ entry, fallbackRisk }: { entry: ReviewMaterial; fallbackRisk?: string }) {
  const { view, proposal } = entry;
  const isCalendarWrite = view.channel === "calendar_write" && Boolean(view.calendarMeta);
  const outbound = view.kind === "draft" && !isCalendarWrite;
  const pluginChannel = isPluginChannelView(view);
  const risk = view.risk || proposal.risk || fallbackRisk;
  const split = outbound || isCalendarWrite ? -1 : view.body.indexOf("\n+ ");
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
            ? "写入 macOS 日历"
            : view.pluginActionLabel
              ? `${view.pluginActionLabel} · ${proposal.edited ? "本人已修改" : "AI 起草"}`
              : proposal.edited
                ? "本人已修改"
                : "AI 起草"}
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
            <dt>日历账号</dt>
            <dd>
              <bdi>{view.calendarMeta.account}</bdi>
            </dd>
            <dt>目标日历</dt>
            <dd>
              <strong>
                <bdi>{view.calendarMeta.calendarTitle}</bdi>
              </strong>
            </dd>
            <dt>日程标题</dt>
            <dd>
              <bdi>{view.subject}</bdi>
            </dd>
            <dt>起止时间</dt>
            <dd>
              <bdi dir="ltr">
                {time(view.calendarMeta.startIso)} – {time(view.calendarMeta.endIso)}
                {view.calendarMeta.timezone ? ` (${view.calendarMeta.timezone})` : ""}
                {view.calendarMeta.allDay ? " · 全天" : ""}
              </bdi>
            </dd>
            {view.calendarMeta.location && (
              <>
                <dt>地点</dt>
                <dd>
                  <bdi>{view.calendarMeta.location}</bdi>
                </dd>
              </>
            )}
            {view.calendarMeta.duplicateRisk && (
              <>
                <dt>冲突提示</dt>
                <dd>{view.calendarMeta.duplicateRisk}</dd>
              </>
            )}
            {view.calendarMeta.syncNote && (
              <>
                <dt>写入说明</dt>
                <dd>{view.calendarMeta.syncNote}</dd>
              </>
            )}
          </>
        ) : (
          <>
            <dt>{pluginChannel ? "接收对象" : outbound ? "收件人" : "原文件"}</dt>
            <dd>
              <bdi dir="ltr">
                <strong>{view.target}</strong>
              </bdi>
            </dd>
            <dt>{pluginChannel ? "发送通道" : outbound ? "发件人" : "工作区"}</dt>
            <dd>
              <bdi dir="ltr">{view.from}</bdi>
            </dd>
            {!!view.cc?.length && (
              <>
                <dt>抄送 (Cc)</dt>
                <dd>
                  <bdi dir="ltr">{view.cc.join(", ")}</bdi>
                </dd>
              </>
            )}
            {!!view.attachmentNames?.length && (
              <>
                <dt>附件</dt>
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
                    <small>单封核验上限 {formatAttachmentSize(view.attachmentLimitBytes)}</small>
                  )}
                </dd>
              </>
            )}
            {view.pluginTargetMeta && !view.pluginTaskMeta && (
              <>
                {view.pluginTargetMeta.chatId && (
                  <>
                    <dt>目标群 ID</dt>
                    <dd>
                      <bdi dir="ltr">{view.pluginTargetMeta.chatId}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTargetMeta.identityKind && view.pluginTargetMeta.identityKind !== "unknown" && (
                  <>
                    <dt>发送身份</dt>
                    <dd>{view.pluginTargetMeta.identityKind === "bot" ? "机器人身份" : "个人身份"}</dd>
                  </>
                )}
                {view.pluginTargetMeta.originSnippet && (
                  <>
                    <dt>来源消息</dt>
                    <dd>
                      <bdi>{view.pluginTargetMeta.originSnippet}</bdi>
                    </dd>
                  </>
                )}
              </>
            )}
            {view.pluginTaskMeta && (
              <>
                <dt>任务标题</dt>
                <dd>
                  <bdi>{view.pluginTaskMeta.title}</bdi>
                </dd>
                {view.pluginTaskMeta.assignee && (
                  <>
                    <dt>负责人</dt>
                    <dd>
                      <bdi>{view.pluginTaskMeta.assignee}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTaskMeta.dueAt && (
                  <>
                    <dt>截止时间</dt>
                    <dd>
                      <bdi dir="ltr">{view.pluginTaskMeta.dueAt}</bdi>
                    </dd>
                  </>
                )}
                {view.pluginTaskMeta.listName && (
                  <>
                    <dt>任务清单</dt>
                    <dd>
                      <bdi>{view.pluginTaskMeta.listName}</bdi>
                    </dd>
                  </>
                )}
              </>
            )}
            {outbound && (
              <>
                <dt>{pluginChannel ? "关联事项" : "主题"}</dt>
                <dd>
                  <bdi>{view.subject}</bdi>
                </dd>
                {view.thread && (
                  <>
                    <dt>原线程</dt>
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
            ? "日程详情"
            : pluginChannel
              ? view.pluginActionLabel || "通道发送内容"
              : outbound
                ? "回复正文"
                : "文件修改对比"
        }
      >
        {split < 0 ? (
          view.body
        ) : (
          <>
            <del>{view.body.slice(0, split)}</del>
            <ins>{view.body.slice(split + 1)}</ins>
          </>
        )}
      </div>
    </article>
  );
}

export const statuses: Record<DeliveryStatus, string> = {
  authorized: "已授权，等待执行",
  attempting: "正在执行",
  accepted: "已受理",
  verified: "已核验",
  unknown: "结果未知",
  rejected: "未获接受",
  expired: "授权已过期",
  revoked: "已撤回",
  changed: "复核未通过",
};

export function ReceiptLine({
  doc,
  receipt: r,
  waiting,
  disabled,
  act,
  open,
}: {
  doc: CoreDocument;
  receipt: DeliveryReceipt;
  waiting: boolean;
  disabled: boolean;
  act: (r: DeliveryReceipt) => void;
  open?: (id: string) => void;
}) {
  const mail = r.kind === "draft";
  const matched =
    r.status === "authorized" &&
    mail &&
    r.matchingRevision === doc.revision &&
    r.item.revision < doc.revision;
  const p =
    r.item.id === doc.id && (doc.revision === r.item.revision || matched) && doc.status === "current"
      ? doc.proposals.find((p) => p.id === r.item.proposal && p.kind === r.kind)
      : undefined;
  const matchedProposal = p ?? doc.proposals.find((item) => item.id === r.item.proposal);
  const pluginChannel = matchedProposal ? isPluginChannelProposal(doc, matchedProposal) : false;
  const name = p ? itemLabel(p) : pluginChannel ? "外部通道发送" : mail ? "原邮件回复" : "文件修改";
  const verify = r.readback !== "manual" && canVerify(r.status);
  const canCancel = canRevoke(r.status);
  const status = statuses[r.status];
  const detail = r.detail.startsWith(status + "，") ? r.detail.slice(status.length + 1) : r.detail;
  const action = verify
    ? pluginChannel
      ? "核对发送状态"
      : mail
        ? "核对已发送"
        : "核对原文件"
    : r.status === "attempting"
      ? "尝试撤回"
      : "撤回授权";
  return (
    <div className="lc-delivery-receipt" data-state={r.status}>
      <div className="lc-delivery-result">
        <div className="lc-delivery-title">
          <b>{name}</b>
          <small>
            v{r.item.revision} · {time(r.updatedAt)}
          </small>
        </div>
        <strong className="lc-delivery-state">
          {r.status === "verified" ? (
            <CircleCheck size={15} />
          ) : canCancel ? (
            <Clock3 size={15} />
          ) : (
            (r.status === "unknown" || r.status === "rejected") && <AlertTriangle size={15} />
          )}
          {status}
        </strong>
        {(canCancel || r.pendingSubject) && (
          <small>
            {time(r.notBefore)} 至 {time(r.expiresAt)} · 本地时间
          </small>
        )}
        {r.pendingSubject && (
          <small>
            仅当「<bdi>{r.pendingSubject}</bdi>」届时仍未交才发送
          </small>
        )}
        <small>{detail}</small>
        {r.readback === "manual" && <small>请在原服务核对结果</small>}
        {r.impact && <CoreDeliveryImpact doc={doc} receipt={r} open={open} />}
      </div>
      {(verify || canCancel) && (
        <button
          type="button"
          className="vl-modal-pill-btn"
          disabled={waiting || (disabled && verify)}
          aria-label={action + " · " + name}
          aria-busy={waiting}
          onClick={() => act(r)}
        >
          {verify ? <Search size={14} /> : <Undo2 size={14} />}
          {waiting ? (verify ? "核对中…" : "撤回中…") : action}
        </button>
      )}
    </div>
  );
}
