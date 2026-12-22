import { formatLocaleDateTime, getActiveLocale } from "@veloom/shared/I18n.js";
import type {
  LiteArtifactView,
  LiteCardView,
  LiteCitation,
  LiteEventProposal,
  LiteTableView,
} from "@veloom/shared/LoomLite";
import type { CalendarFeedConfig } from "@veloom/shared/OfficeConnectorTypes";
import { Calendar, Code2, Copy, Download, FileSpreadsheet, FileText, GitBranch, Mail } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { injectSrcDocCsp } from "../../../shared/src/HtmlPreviewCsp.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { Input } from "../primitives/Input.js";
import { Select } from "../primitives/Select.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { Receipt, useDeliveryHistory } from "./AgentDelivery.js";
import {
  needsAttention,
  requestDelivery,
  ReviewContent,
  type ReviewMaterial,
} from "./CoreDeliveryReviewParts.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { LoomiFilePreview } from "./LoomiFilePreview.js";
import { MarkdownView } from "./MarkdownView.js";
import common from "./ProactiveAgentView.module.css";
import { ProductEditDialog, type WorkProductEdit } from "./RightAgentWorkEditors.js";
import { type EditableTable, LoomiTableEditor } from "./LoomiTableEditor.js";
import { artifactLabel } from "./LoomiOutcomeList.js";
import { RightAgentWorkEvidence } from "./RightAgentWorkEvidence.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./LoomiCards.module.css";
import { exportEventAsIcs, formatEventSpan, tableToMarkdown } from "./LoomiRichCards.js";

const clockFmt = {
  format: (value: Date | number) => formatLocaleDateTime(value, { hour: "2-digit", minute: "2-digit" }),
};

async function copyContent(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushFloatingToast(okMsg, { tone: "success" });
  } catch {
    pushFloatingToast("复制失败，请手动选中复制", { tone: "error" });
  }
}

export function TableInspector({
  table,
  agent,
  card,
  originals,
  stale,
}: {
  table: LiteTableView;
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: string; descending: boolean }>();
  const [editing, setEditing] = useState<EditableTable>();
  const partial = (table.totalRows ?? table.rows.length) > table.rows.length;
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? table.rows.filter((row) =>
        table.columns.some((col) =>
          String(row[col.key] ?? "")
            .toLowerCase()
            .includes(needle)
        )
      )
    : table.rows;
  const rows = sort
    ? [...filtered].sort((a, b) => {
        const x = a[sort.key],
          y = b[sort.key];
        const cmp =
          typeof x === "number" && typeof y === "number"
            ? x - y
            : String(x ?? "").localeCompare(String(y ?? ""), getActiveLocale(), { numeric: true });
        return sort.descending ? -cmp : cmp;
      })
    : filtered;

  return (
    <div className={insp.canvasScroll}>
      <div className={insp.canvasInner}>
        <article className={`${cardStyles.card} ${insp.paneCard}`} aria-label={table.title}>
          <div className={cardStyles.head}>
            <span className={`${cardStyles.icon} ${cardStyles.toneSheet}`}>
              <FileSpreadsheet size={15} />
            </span>
            <div className={cardStyles.headMain}>
              <h2 className={insp.cardTitleLg}>{table.title}</h2>
              <div className={insp.propRow}>
                <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                  {table.columns.length} 列 × {table.totalRows ?? table.rows.length} 行
                </span>
                {table.revision !== undefined && (
                  <span className={cardStyles.tag}>
                    v{table.revision}
                    {table.edited && " · 已编辑"}
                  </span>
                )}
                {partial && (
                  <span className={cardStyles.tag}>仅载入 {table.rows.length} 行，无法复制全表</span>
                )}
                {table.sourceLabel && <span className={cardStyles.tag}>{table.sourceLabel}</span>}
              </div>
            </div>
          </div>
          <div className={cardStyles.body}>
            <Input
              aria-label="筛选表格内容"
              placeholder="筛选表格内容…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className={cardStyles.tableWrap}>
              <table className={cardStyles.table}>
                <thead>
                  <tr>
                    {table.columns.map((col) => (
                      <th
                        key={col.key}
                        aria-sort={
                          sort?.key === col.key ? (sort.descending ? "descending" : "ascending") : "none"
                        }
                        className={col.align === "right" ? cardStyles.cellRight : undefined}
                      >
                        <button
                          type="button"
                          className={cardStyles.sortHeading}
                          onClick={() =>
                            setSort((prev) =>
                              prev?.key !== col.key
                                ? { key: col.key, descending: false }
                                : !prev.descending
                                  ? { key: col.key, descending: true }
                                  : undefined
                            )
                          }
                        >
                          {col.label}
                          {sort?.key === col.key ? (sort.descending ? " ↓" : " ↑") : " ↕"}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, idx) => (
                    <tr key={idx}>
                      {table.columns.map((col) => (
                        <td
                          key={col.key}
                          className={col.align === "right" ? cardStyles.cellRight : undefined}
                        >
                          {String(row[col.key] ?? "")}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {table.summary && <div className={common.meta}>{table.summary}</div>}
          </div>
          <div className={cardStyles.foot}>
            <div className={insp.cardFootBar}>
              <div className={insp.footGroup}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={partial}
                  onClick={() => void copyContent(tableToMarkdown(table), "已复制 Markdown 表格")}
                >
                  <Copy size={13} />
                  复制表格
                </Button>
                {!partial && card && table.revision !== undefined && !stale && card.state === "open" && (
                  <Button
                    size="sm"
                    disabled={!!agent.pending}
                    onClick={() => setEditing({ cardId: card.id, table, revision: table.revision! })}
                  >
                    编辑表格
                  </Button>
                )}
              </div>
            </div>
          </div>
        </article>
        {editing && <LoomiTableEditor edit={editing} agent={agent} close={() => setEditing(undefined)} />}
        <RightAgentWorkEvidence agent={agent} card={card} originals={originals} stale={stale} />
      </div>
    </div>
  );
}

export function EventInspector({
  event,
  agent,
  card,
  originals,
  stale,
}: {
  event: LiteEventProposal;
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
}) {
  const client = useVeloomClient();
  const core = client.loom2.core;
  const [preferSuggested, setPreferSuggested] = useState(false);
  const [exportingIcs, setExportingIcs] = useState(false);
  const [includeAttendeeEmails, setIncludeAttendeeEmails] = useState(false);
  const [calBusy, setCalBusy] = useState(false);
  const [calReview, setCalReview] = useState<ReviewMaterial | null>(null);
  const [calError, setCalError] = useState("");
  const [writableCalendars, setWritableCalendars] = useState<CalendarFeedConfig[]>([]);
  const [bindingCal, setBindingCal] = useState(false);
  const history = useDeliveryHistory(0, () => agent.refresh(), card?.id);
  const eventReceipts = history.records?.filter((r) => r.item.proposal === event.id) ?? [];
  const activeReceipts = eventReceipts.filter(
    (r) => needsAttention(r) || r.item.revision === (event.revision ?? 1)
  );
  const shownReceipts = activeReceipts.length ? activeReceipts : eventReceipts.slice(0, 1);
  const hasBlockingReceipt = eventReceipts.some(
    (r) => needsAttention(r) || (r.item.revision === (event.revision ?? 1) && r.status === "verified")
  );
  const eventResetKey = `${event.id}:${event.revision ?? 0}:${event.targetCalendarId ?? ""}`;
  const lastEventResetKeyRef = useRef(eventResetKey);
  useEffect(() => {
    if (lastEventResetKeyRef.current === eventResetKey) return;
    lastEventResetKeyRef.current = eventResetKey;
    setPreferSuggested(false);
    setIncludeAttendeeEmails(false);
    setCalReview(null);
    setCalError("");
  }, [eventResetKey]);
  useEffect(() => {
    if (!card || stale || (card.state !== "open" && card.state !== "prepared")) return;
    let alive = true;
    const listFeeds = client.extensions?.listCalendarFeeds;
    const overviewFn = core.overview;
    if (!listFeeds || !overviewFn) return;
    void Promise.all([listFeeds().catch(() => []), overviewFn().catch(() => null)]).then(([feeds, state]) => {
      if (!alive) return;
      const authorizedIds = new Set(state?.options?.selection?.calendarIds ?? []);
      const busyOnlyIds = new Set(state?.options?.selection?.busyCalendarIds ?? []);
      const cardDomain = card.domain ?? "work";
      const eligible = feeds.filter(
        (f) =>
          f.enabled &&
          f.sourceKind === "macos_calendar" &&
          f.allowsWrite === true &&
          Boolean(f.calendarIdentifier?.trim()) &&
          (f.domainScope === "personal" ? "personal" : "work") === cardDomain &&
          authorizedIds.has(f.id) &&
          !busyOnlyIds.has(f.id)
      );
      setWritableCalendars(eligible);
    });
    return () => {
      alive = false;
    };
  }, [card, client, core, stale]);
  const canBindCalendar = Boolean(card && !stale && (card.state === "open" || card.state === "prepared"));
  const canWriteMacCalendar = Boolean(event.targetCalendarId && canBindCalendar);
  const suggested = event.conflict?.suggestedSlot;

  async function handleBindTargetCalendar(nextCalId: string) {
    if (!card || !nextCalId || bindingCal) return;
    setBindingCal(true);
    setCalError("");
    try {
      await agent.run({
        op: "edit",
        cardId: card.id,
        productId: event.id,
        revision: event.revision ?? 1,
        bodyText: event.notes ?? "",
        targetCalendarId: nextCalId,
      });
    } catch (e) {
      setCalError(formatIpcError(e, "绑定目标系统日历失败，请重试。"));
    } finally {
      setBindingCal(false);
    }
  }

  async function reviewCalendarWrite() {
    if (!card || !event.targetCalendarId || calBusy) return;
    setCalBusy(true);
    setCalError("");
    try {
      const view = await core.deliveryReview({
        id: card.id,
        proposal: event.id,
        revision: event.revision ?? 1,
      });
      if (!(Date.parse(view.expiresAt) > Date.now())) {
        throw new Error("审阅已过期，请重新核对。");
      }
      setCalReview({
        view,
        proposal: {
          id: event.id,
          kind: "draft",
          state: "preview",
          targetRef: event.targetCalendarId,
          refs: [event.targetCalendarId],
          title: view.title,
          target: view.target,
          risk: view.risk,
          body: view.body,
          edited: false,
        },
      });
    } catch (e) {
      setCalError(formatIpcError(e, "暂无法审阅系统日历写入，请先在「视野」核实日历权限或改用 .ics 导出。"));
    } finally {
      setCalBusy(false);
    }
  }

  async function issueCalendarWrite() {
    if (!calReview || calBusy) return;
    if (!(Date.parse(calReview.view.expiresAt) > Date.now())) {
      setCalReview(null);
      setCalError("审阅已过期，请重新点击「写入系统日历」核对。");
      return;
    }
    setCalBusy(true);
    setCalError("");
    try {
      const result = await requestDelivery(core, [calReview], null, Date.now());
      if (result.errors.length) {
        setCalError(result.errors.join("\n"));
      } else {
        setCalReview(null);
      }
      history.reload();
    } catch (e) {
      setCalError(formatIpcError(e, "写入系统日历失败，请检查回执，切勿重复写入。"));
      history.reload();
    } finally {
      setCalBusy(false);
    }
  }
  const rescheduleDraftText = suggested
    ? `关于「${event.title}」：原时段（${clockFmt.format(event.startAt)}–${clockFmt.format(event.endAt)}）与「${event.conflict?.title ?? "已有日程"}」重叠，建议改期至 ${formatEventSpan(suggested.startAt, suggested.endAt)}，方便确认吗？`
    : "";

  const fillReschedulePrompt = () => {
    if (!suggested) return;
    agent.setMode("chat");
    agent.edit(agent.chatKey, {
      text: `请帮我起草改期回复，把「${event.title}」改到 ${formatEventSpan(suggested.startAt, suggested.endAt)}`,
    });
    document.getElementById("agent-input")?.focus();
  };

  return (
    <div className={insp.canvasScroll}>
      <div className={insp.canvasInner}>
        <div className={`${insp.cardGrid}${preferSuggested && suggested ? ` ${insp.cardGridPair}` : ""}`}>
          <article className={`${cardStyles.card} ${insp.paneCard}`} aria-label={event.title}>
            <div className={cardStyles.head}>
              <span className={`${cardStyles.icon} ${cardStyles.toneEvent}`}>
                <Calendar size={15} />
              </span>
              <div className={cardStyles.headMain}>
                <h2 className={insp.cardTitleLg}>{event.title}</h2>
                <div className={insp.propRow}>
                  {event.conflict ? (
                    <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>
                      <span className={cardStyles.statusDot} />
                      {event.conflict.overlapMinutes
                        ? `与 1 项日程重叠 ${event.conflict.overlapMinutes} 分钟`
                        : "存在日程冲突"}
                    </span>
                  ) : (
                    <span className={cardStyles.tag}>忙闲待核实</span>
                  )}
                  {canWriteMacCalendar && (
                    <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>支持写入 macOS 日历</span>
                  )}
                  {event.sourceLabel && <span className={cardStyles.tag}>{event.sourceLabel}</span>}
                </div>
              </div>
            </div>

            <div className={cardStyles.body}>
              <div className={insp.calTimeline} role="group" aria-label="日程时段对照">
                <div className={`${insp.calSlot}${event.conflict ? ` ${insp.calSlotConflict}` : ""}`}>
                  <span className={insp.calSlotTime}>
                    {event.allDay
                      ? "全天"
                      : `${clockFmt.format(event.startAt)}–${clockFmt.format(event.endAt)}`}
                  </span>
                  <div className={insp.calSlotMain}>
                    <strong>{event.title}</strong>
                    <small>
                      {[event.location, event.organizer ? `${event.organizer} 发起` : ""]
                        .filter(Boolean)
                        .join(" · ") || formatEventSpan(event.startAt, event.endAt, event.allDay)}
                    </small>
                  </div>
                  {!preferSuggested && (
                    <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>原时段</span>
                  )}
                </div>

                {event.conflict && (
                  <div className={insp.calSlot}>
                    <span className={insp.calSlotTime}>
                      {clockFmt.format(event.conflict.startAt)}–{clockFmt.format(event.conflict.endAt)}
                    </span>
                    <div className={insp.calSlotMain}>
                      <strong>{event.conflict.title}</strong>
                      <small>已有日程</small>
                    </div>
                  </div>
                )}

                {suggested && (
                  <button
                    type="button"
                    className={`${insp.calSlot} ${insp.calSlotFree}`}
                    aria-pressed={preferSuggested}
                    onClick={() => setPreferSuggested((v) => !v)}
                  >
                    <span className={insp.calSlotTime}>
                      {clockFmt.format(suggested.startAt)}–{clockFmt.format(suggested.endAt)}
                    </span>
                    <div className={insp.calSlotMain}>
                      <strong>推荐改期时段</strong>
                      <small>
                        {preferSuggested
                          ? "已选中此空闲时段，改期草稿卡已联动生成"
                          : suggested.note || "点击选用该空闲时段"}
                      </small>
                    </div>
                    <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                      {preferSuggested ? "已选" : "空闲"}
                    </span>
                  </button>
                )}
              </div>
              {event.attendeeEmails && event.attendeeEmails.length > 0 && (
                <label className={common.meta}>
                  <input
                    type="checkbox"
                    checked={includeAttendeeEmails}
                    onChange={(e) => setIncludeAttendeeEmails(e.target.checked)}
                  />{" "}
                  导出 .ics 时附带已核实参会邮箱（{event.attendeeEmails.length} 个）
                </label>
              )}
              {canBindCalendar && writableCalendars.length > 0 && (
                <label className={common.meta} htmlFor={`target-cal-${event.id}`}>
                  <span>写入目标 macOS 日历：</span>
                  <Select
                    id={`target-cal-${event.id}`}
                    size="sm"
                    aria-label="选择写入目标 macOS 日历"
                    value={event.targetCalendarId ?? ""}
                    disabled={bindingCal || calBusy || hasBlockingReceipt}
                    onChange={(e) => {
                      if (e.target.value) void handleBindTargetCalendar(e.target.value);
                    }}
                  >
                    <option value="">暂不绑定（仅导出 .ics）</option>
                    {writableCalendars.map((feed) => (
                      <option key={feed.id} value={feed.id}>
                        {feed.name}
                        {feed.sourceTitle ? `（${feed.sourceTitle}）` : ""}
                      </option>
                    ))}
                  </Select>
                </label>
              )}
              {shownReceipts.map((r) => (
                <Receipt key={r.ticket} r={r} reload={history.reload} />
              ))}
              {calError && !calReview && (
                <p role="alert" className={common.warning}>
                  {calError}
                </p>
              )}
            </div>

            <div className={cardStyles.foot}>
              <div className={insp.cardFootBar}>
                <div className={insp.footGroup}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={exportingIcs}
                    onClick={() => {
                      setExportingIcs(true);
                      void exportEventAsIcs(event, { includeAttendeeEmails }).finally(() =>
                        setExportingIcs(false)
                      );
                    }}
                  >
                    <Download size={13} />
                    {exportingIcs ? "导出中…" : "导出 .ics"}
                  </Button>
                  {canWriteMacCalendar && (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={calBusy}
                      disabled={calBusy || hasBlockingReceipt}
                      onClick={() => void reviewCalendarWrite()}
                    >
                      <Calendar size={13} />
                      写入系统日历
                    </Button>
                  )}
                </div>
                {suggested && (
                  <div className={insp.footGroup}>
                    <Button
                      size="sm"
                      variant={preferSuggested ? "primary" : "secondary"}
                      onClick={fillReschedulePrompt}
                    >
                      提议改至 {clockFmt.format(suggested.startAt)}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </article>
          {calReview && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open && !calBusy) setCalReview(null);
              }}
            >
              <DialogContent className="lc" size="lg">
                <DialogHeader showClose={!calBusy}>
                  <DialogTitle>审阅写入 macOS 日历</DialogTitle>
                  <DialogDescription>仅写入已绑定的个人日历，不向他人发送参会邀请。</DialogDescription>
                </DialogHeader>
                <DialogBody>
                  <ReviewContent entry={calReview} />
                  {calError && (
                    <p role="alert" className={common.warning}>
                      {calError}
                    </p>
                  )}
                </DialogBody>
                <DialogFooter>
                  <Button disabled={calBusy} onClick={() => setCalReview(null)}>
                    取消
                  </Button>
                  <Button variant="primary" loading={calBusy} onClick={() => void issueCalendarWrite()}>
                    确认写入…
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}

          {preferSuggested && suggested && (
            <article
              className={`${cardStyles.card} ${insp.paneCard} ${insp.cardFocused} ${insp.cardSynced}`}
              aria-label="改期建议草稿"
            >
              <div className={cardStyles.head}>
                <span className={`${cardStyles.icon} ${cardStyles.toneComm}`}>
                  <Mail size={15} />
                </span>
                <div className={cardStyles.headMain}>
                  <div className={insp.cardTitle}>改期建议消息草稿</div>
                  <div className={cardStyles.metaRow}>
                    <span className={`${cardStyles.tag} ${cardStyles.tagAccent}`}>
                      <span className={cardStyles.statusDot} />随 {clockFmt.format(suggested.startAt)}{" "}
                      时段自动编排
                    </span>
                  </div>
                </div>
              </div>
              <div className={cardStyles.body}>
                <dl className={cardStyles.kvBox}>
                  {event.organizer && (
                    <>
                      <dt>发起人</dt>
                      <dd>{event.organizer}</dd>
                    </>
                  )}
                  <dt>建议时段</dt>
                  <dd>{formatEventSpan(suggested.startAt, suggested.endAt)}</dd>
                </dl>
                <div className={insp.draftCopy}>{rescheduleDraftText}</div>
              </div>
              <div className={cardStyles.foot}>
                <div className={insp.cardFootBar}>
                  <div className={insp.footGroup}>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void copyContent(rescheduleDraftText, "已复制改期建议")}
                    >
                      <Copy size={13} />
                      复制消息
                    </Button>
                  </div>
                  <div className={insp.footGroup}>
                    <Button size="sm" variant="primary" onClick={fillReschedulePrompt}>
                      在对话中起草回复
                    </Button>
                  </div>
                </div>
              </div>
            </article>
          )}
        </div>

        <RightAgentWorkEvidence agent={agent} card={card} originals={originals} stale={stale} />
      </div>
    </div>
  );
}

export function ArtifactInspector({
  artifact,
  agent,
  card,
  originals,
  stale,
  onOpenFile,
  project,
  loomiName = "Loomi",
}: {
  artifact: LiteArtifactView;
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
  onOpenFile?: (filePath: string) => void;
  project?: { id: string; path: string } | null;
  loomiName?: string;
}) {
  const [htmlMode, setHtmlMode] = useState<"preview" | "code">("preview");
  const [editing, setEditing] = useState<WorkProductEdit>();
  const pinned =
    card && artifact.revision !== undefined
      ? { cardId: card.id, productId: artifact.id, revision: artifact.revision }
      : undefined;
  const workbench = !!(
    onOpenFile &&
    artifact.filePath &&
    (project === undefined ||
      (project &&
        (!artifact.projectId || artifact.projectId === project.id) &&
        artifact.filePath
          .replaceAll("\\", "/")
          .startsWith(project.path.replaceAll("\\", "/").replace(/\/+$/, "") + "/")))
  );
  const isMap = artifact.kind === "mindmap";
  const isHtml = artifact.kind === "html";
  const Icon = isMap ? GitBranch : isHtml ? Code2 : FileText;
  const iconTone = isMap ? cardStyles.toneMap : isHtml ? cardStyles.toneHtml : cardStyles.toneDoc;
  const safeHtml = isHtml && artifact.content ? injectSrcDocCsp(artifact.content) : undefined;

  return (
    <div className={insp.canvasScroll}>
      <div className={insp.canvasInner}>
        <article className={`${cardStyles.card} ${insp.paneCard}`} aria-label={artifact.title}>
          <div className={cardStyles.head}>
            <span className={`${cardStyles.icon} ${iconTone}`}>
              <Icon size={15} />
            </span>
            <div className={cardStyles.headMain}>
              <h2 className={insp.cardTitleLg}>{artifact.title}</h2>
              <div className={insp.propRow}>
                <span
                  className={`${cardStyles.tag} ${
                    isMap ? cardStyles.tagTeal : isHtml ? cardStyles.tagPurple : ""
                  }`}
                >
                  {artifactLabel(artifact)}
                </span>
                {safeHtml && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                    <span className={cardStyles.statusDot} />
                    CSP 沙箱隔离
                  </span>
                )}
                {pinned && (
                  <span className={cardStyles.tag}>
                    v{pinned.revision}
                    {artifact.edited && " · 已编辑"}
                  </span>
                )}
                {artifact.meta && artifact.meta !== artifact.title && (
                  <span className={cardStyles.tag}>{artifact.meta}</span>
                )}
              </div>
            </div>
            {isHtml && artifact.content && (
              <div className={insp.deckPills} role="tablist" aria-label="HTML 视图模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={htmlMode === "preview"}
                  className={insp.deckPill}
                  onClick={() => setHtmlMode("preview")}
                >
                  <span>实时预览</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={htmlMode === "code"}
                  className={insp.deckPill}
                  onClick={() => setHtmlMode("code")}
                >
                  <span>查看源码</span>
                </button>
              </div>
            )}
          </div>

          <div className={cardStyles.body}>
            {artifact.filePath && pinned && !stale && card?.state === "open" && artifact.digest ? (
              <LoomiFilePreview
                key={JSON.stringify(pinned)}
                pin={pinned}
                title={artifact.title}
                agent={agent}
                loomiName={loomiName}
              />
            ) : isHtml && safeHtml ? (
              htmlMode === "preview" ? (
                <iframe
                  title={artifact.title}
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  srcDoc={safeHtml}
                  className={insp.sandboxFrame}
                />
              ) : (
                <pre className={insp.codeBlock}>{artifact.content}</pre>
              )
            ) : isMap && artifact.branches?.length ? (
              <div className={cardStyles.mapPreview}>
                {artifact.branches.map((b, idx) => (
                  <div key={idx} className={cardStyles.mapBranch}>
                    <span>{b.title}</span>
                    {typeof b.count === "number" && <small>{b.count} 节点</small>}
                  </div>
                ))}
              </div>
            ) : artifact.content ? (
              <MarkdownView passive content={artifact.content} />
            ) : (
              artifact.summary && <div className={insp.draftCopy}>{artifact.summary}</div>
            )}
          </div>

          {(artifact.content || artifact.summary || artifact.filePath) && (
            <div className={cardStyles.foot}>
              <div className={insp.cardFootBar}>
                <div className={insp.footGroup}>
                  {(artifact.content || artifact.summary) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void copyContent(
                          artifact.content || artifact.summary || artifact.title,
                          isHtml ? "已复制 HTML 源码" : "已复制内容"
                        )
                      }
                    >
                      <Copy size={13} />
                      {isHtml ? "复制源码" : "复制内容"}
                    </Button>
                  )}
                </div>
                <div className={insp.footGroup}>
                  {pinned &&
                    !stale &&
                    card?.state === "open" &&
                    artifact.kind === "document" &&
                    artifact.content &&
                    !artifact.filePath && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!!agent.pending}
                        onClick={() =>
                          setEditing({
                            cardId: pinned.cardId,
                            product: {
                              id: artifact.id,
                              revision: pinned.revision,
                              content: artifact.content!,
                            },
                          })
                        }
                      >
                        编辑文档
                      </Button>
                    )}
                  {artifact.filePath && !stale && (
                    <>
                      {pinned && card?.state === "open" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!!agent.pending}
                          onClick={() => void agent.run({ op: "saveProduct", ...pinned })}
                        >
                          另存为
                        </Button>
                      )}
                      {workbench ? (
                        <Button size="sm" variant="primary" onClick={() => onOpenFile?.(artifact.filePath!)}>
                          在工作台打开
                        </Button>
                      ) : pinned && card?.state === "open" ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!!agent.pending}
                          onClick={() => void agent.run({ op: "openProduct", ...pinned })}
                        >
                          在本机查看
                        </Button>
                      ) : (
                        <span className={common.meta}>请在原项目查看</span>
                      )}
                    </>
                  )}
                  {artifact.filePath && stale && (
                    <span className={common.meta}>历史版本，仅显示当时的记录</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </article>

        {editing && <ProductEditDialog agent={agent} edit={editing} close={() => setEditing(undefined)} />}
        <RightAgentWorkEvidence agent={agent} card={card} originals={originals} stale={stale} />
      </div>
    </div>
  );
}
