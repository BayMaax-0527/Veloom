import type { SearchLocation } from "@veloom/shared";
import { formatLocaleDateTime, getActiveLocale, t as translate } from "@veloom/shared/I18n.js";
import type {
  LiteArtifactView,
  LiteCardView,
  LiteCitation,
  LiteEventProposal,
  LiteTableView,
} from "@veloom/shared/LoomLite";
import type { CalendarFeedConfig } from "@veloom/shared/OfficeConnectorTypes";
import { isPathWithinRoot } from "@veloom/shared/WorkspacePath.js";
import { Calendar, Code2, Copy, Download, FileSpreadsheet, FileText, GitBranch, Mail } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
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
  ReviewContent,
  type ReviewMaterial,
  requestDelivery,
} from "./CoreDeliveryReviewParts.js";
import { pushFloatingToast } from "./FloatingToast.js";
import cardStyles from "./LoomiCards.module.css";
import { LoomiFilePreview } from "./LoomiFilePreview.js";
import { artifactLabel } from "./LoomiOutcomeList.js";
import { exportEventAsIcs, formatEventSpan, tableToMarkdown } from "./LoomiRichCards.js";
import previewStyles from "./LoomiRichPreviews.module.css";
import { type EditableTable, LoomiTableEditor } from "./LoomiTableEditor.js";
import { MarkdownView } from "./MarkdownView.js";
import common from "./ProactiveAgentView.module.css";
import { ProductEditDialog, type WorkProductEdit } from "./RightAgentWorkEditors.js";
import { RightAgentWorkEvidence } from "./RightAgentWorkEvidence.js";
import insp from "./RightAgentWorkInspector.module.css";
import { SandboxHtmlFrame } from "./SandboxHtmlFrame.js";

const clockFmt = {
  format: (value: Date | number) => formatLocaleDateTime(value, { hour: "2-digit", minute: "2-digit" }),
};

async function copyContent(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushFloatingToast(okMsg, { tone: "success" });
  } catch {
    pushFloatingToast(translate("dr.copyFailed"), { tone: "error" });
  }
}

export function TableInspector({
  table,
  agent,
  card,
  originals,
  stale,
  project,
  onOpenFile,
}: {
  table: LiteTableView;
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
  project?: { id: string; path: string } | null;
  onOpenFile?: (filePath: string, location?: SearchLocation) => void;
}) {
  const { t } = useT();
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
                  {t("dr.insp.tableSize", {
                    cols: table.columns.length,
                    rows: table.totalRows ?? table.rows.length,
                  })}
                </span>
                {table.revision !== undefined && (
                  <span className={cardStyles.tag}>
                    v{table.revision}
                    {table.edited && t("dr.editedSuffix")}
                  </span>
                )}
                {partial && (
                  <span className={cardStyles.tag}>
                    {t("dr.insp.tablePartial", { count: table.rows.length })}
                  </span>
                )}
                {table.sourceLabel && <span className={cardStyles.tag}>{table.sourceLabel}</span>}
              </div>
            </div>
          </div>
          <div className={cardStyles.body}>
            <Input
              aria-label={t("dr.insp.tableFilterAria")}
              placeholder={t("dr.insp.tableFilterPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className={previewStyles.tableWrap}>
              <table className={previewStyles.table}>
                <thead>
                  <tr>
                    {table.columns.map((col) => (
                      <th
                        key={col.key}
                        aria-sort={
                          sort?.key === col.key ? (sort.descending ? "descending" : "ascending") : "none"
                        }
                        className={col.align === "right" ? previewStyles.cellRight : undefined}
                      >
                        <button
                          type="button"
                          className={previewStyles.sortHeading}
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
                          className={col.align === "right" ? previewStyles.cellRight : undefined}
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
                  onClick={() => void copyContent(tableToMarkdown(table), t("dr.insp.tableCopied"))}
                >
                  <Copy size={13} />
                  {t("dr.insp.copyTable")}
                </Button>
                {!partial && card && table.revision !== undefined && !stale && card.state === "open" && (
                  <Button
                    size="sm"
                    disabled={!!agent.pending}
                    onClick={() => setEditing({ cardId: card.id, table, revision: table.revision! })}
                  >
                    {t("dr.insp.editTable")}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </article>
        {editing && <LoomiTableEditor edit={editing} agent={agent} close={() => setEditing(undefined)} />}
        <RightAgentWorkEvidence
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
          project={project}
          onOpenFile={onOpenFile}
        />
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
  project,
  onOpenFile,
}: {
  event: LiteEventProposal;
  agent: AgentController;
  card?: LiteCardView;
  originals: LiteCitation[];
  stale: boolean;
  project?: { id: string; path: string } | null;
  onOpenFile?: (filePath: string, location?: SearchLocation) => void;
}) {
  const { t } = useT();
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
      setCalError(formatIpcError(e, t("dr.insp.bindCalFailed")));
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
        throw new Error(t("dr.err.reviewExpired"));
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
      setCalError(formatIpcError(e, t("dr.insp.calReviewFailed")));
    } finally {
      setCalBusy(false);
    }
  }

  async function issueCalendarWrite() {
    if (!calReview || calBusy) return;
    if (!(Date.parse(calReview.view.expiresAt) > Date.now())) {
      setCalReview(null);
      setCalError(t("dr.insp.calReviewExpired"));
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
      setCalError(formatIpcError(e, t("dr.insp.calWriteFailed")));
      history.reload();
    } finally {
      setCalBusy(false);
    }
  }
  const rescheduleDraftText = suggested
    ? t("dr.insp.rescheduleDraft", {
        title: event.title,
        start: clockFmt.format(event.startAt),
        end: clockFmt.format(event.endAt),
        conflictTitle: event.conflict?.title ?? t("dr.insp.existingEvent"),
        suggestedSpan: formatEventSpan(suggested.startAt, suggested.endAt),
      })
    : "";

  const fillReschedulePrompt = () => {
    if (!suggested) return;
    agent.setMode("chat");
    agent.edit(agent.chatKey, {
      text: t("dr.insp.reschedulePrompt", {
        title: event.title,
        suggestedSpan: formatEventSpan(suggested.startAt, suggested.endAt),
      }),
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
                        ? t("dr.insp.overlapMinutes", { minutes: event.conflict.overlapMinutes })
                        : t("dr.insp.hasConflict")}
                    </span>
                  ) : (
                    <span className={cardStyles.tag}>{t("dr.insp.busyUnverified")}</span>
                  )}
                  {canWriteMacCalendar && (
                    <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                      {t("delivery.calendar.writeBadge")}
                    </span>
                  )}
                  {event.sourceLabel && <span className={cardStyles.tag}>{event.sourceLabel}</span>}
                </div>
              </div>
            </div>

            <div className={cardStyles.body}>
              <div className={insp.calTimeline} role="group" aria-label={t("dr.insp.timelineAria")}>
                <div className={`${insp.calSlot}${event.conflict ? ` ${insp.calSlotConflict}` : ""}`}>
                  <span className={insp.calSlotTime}>
                    {event.allDay
                      ? t("dr.cal.allDay")
                      : `${clockFmt.format(event.startAt)}–${clockFmt.format(event.endAt)}`}
                  </span>
                  <div className={insp.calSlotMain}>
                    <strong>{event.title}</strong>
                    <small>
                      {[
                        event.location,
                        event.organizer ? t("dr.insp.organizedBy", { organizer: event.organizer }) : "",
                      ]
                        .filter(Boolean)
                        .join(" · ") || formatEventSpan(event.startAt, event.endAt, event.allDay)}
                    </small>
                  </div>
                  {!preferSuggested && (
                    <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>
                      {t("dr.insp.originalSlot")}
                    </span>
                  )}
                </div>

                {event.conflict && (
                  <div className={insp.calSlot}>
                    <span className={insp.calSlotTime}>
                      {clockFmt.format(event.conflict.startAt)}–{clockFmt.format(event.conflict.endAt)}
                    </span>
                    <div className={insp.calSlotMain}>
                      <strong>{event.conflict.title}</strong>
                      <small>{t("dr.insp.existingEvent")}</small>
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
                      <strong>{t("dr.insp.suggestedSlot")}</strong>
                      <small>
                        {preferSuggested
                          ? t("dr.insp.slotSelectedHint")
                          : suggested.note || t("dr.insp.slotSelectHint")}
                      </small>
                    </div>
                    <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                      {preferSuggested ? t("dr.insp.selected") : t("dr.insp.free")}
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
                  {t("dr.insp.includeAttendees", { count: event.attendeeEmails.length })}
                </label>
              )}
              {canBindCalendar && writableCalendars.length > 0 && (
                <label className={common.meta} htmlFor={`target-cal-${event.id}`}>
                  <span>{t("dr.insp.bindCalLabel")}</span>
                  <Select
                    id={`target-cal-${event.id}`}
                    size="sm"
                    aria-label={t("dr.insp.bindCalAria")}
                    value={event.targetCalendarId ?? ""}
                    disabled={bindingCal || calBusy || hasBlockingReceipt}
                    onChange={(e) => {
                      if (e.target.value) void handleBindTargetCalendar(e.target.value);
                    }}
                  >
                    <option value="">{t("dr.insp.noBindCal")}</option>
                    {writableCalendars.map((feed) => (
                      <option key={feed.id} value={feed.id}>
                        {feed.sourceTitle
                          ? t("dr.insp.calOptionWithSource", { name: feed.name, source: feed.sourceTitle })
                          : feed.name}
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
                    {exportingIcs ? t("dr.insp.exporting") : t("dr.insp.exportIcs")}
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
                      {t("delivery.calendar.writeButton")}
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
                      {t("dr.insp.proposeMoveTo", { time: clockFmt.format(suggested.startAt) })}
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
                  <DialogTitle>{t("delivery.calendar.writeTitle")}</DialogTitle>
                  <DialogDescription>{t("dr.insp.calWriteDesc")}</DialogDescription>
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
                    {t("common.cancel")}
                  </Button>
                  <Button variant="primary" loading={calBusy} onClick={() => void issueCalendarWrite()}>
                    {t("dr.insp.confirmWrite")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}

          {preferSuggested && suggested && (
            <article
              className={`${cardStyles.card} ${insp.paneCard} ${insp.cardFocused} ${insp.cardSynced}`}
              aria-label={t("dr.insp.rescheduleCardAria")}
            >
              <div className={cardStyles.head}>
                <span className={`${cardStyles.icon} ${cardStyles.toneComm}`}>
                  <Mail size={15} />
                </span>
                <div className={cardStyles.headMain}>
                  <div className={insp.cardTitle}>{t("dr.insp.rescheduleCardTitle")}</div>
                  <div className={cardStyles.metaRow}>
                    <span className={`${cardStyles.tag} ${cardStyles.tagAccent}`}>
                      <span className={cardStyles.statusDot} />
                      {t("dr.insp.autoArrangedSlot", { time: clockFmt.format(suggested.startAt) })}
                    </span>
                  </div>
                </div>
              </div>
              <div className={cardStyles.body}>
                <dl className={cardStyles.kvBox}>
                  {event.organizer && (
                    <>
                      <dt>{t("dr.insp.organizer")}</dt>
                      <dd>{event.organizer}</dd>
                    </>
                  )}
                  <dt>{t("dr.insp.proposedTime")}</dt>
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
                      onClick={() => void copyContent(rescheduleDraftText, t("dr.insp.rescheduleCopied"))}
                    >
                      <Copy size={13} />
                      {t("dr.insp.copyMessage")}
                    </Button>
                  </div>
                  <div className={insp.footGroup}>
                    <Button size="sm" variant="primary" onClick={fillReschedulePrompt}>
                      {t("dr.insp.draftInChat")}
                    </Button>
                  </div>
                </div>
              </div>
            </article>
          )}
        </div>

        <RightAgentWorkEvidence
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
          project={project}
          onOpenFile={onOpenFile}
        />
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
  onOpenFile?: (filePath: string, location?: SearchLocation) => void;
  project?: { id: string; path: string } | null;
  loomiName?: string;
}) {
  const { t } = useT();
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
        isPathWithinRoot(artifact.filePath, project.path)))
  );
  const isMap = artifact.kind === "mindmap";
  const isHtml = artifact.kind === "html";
  const Icon = isMap ? GitBranch : isHtml ? Code2 : FileText;
  const iconTone = isMap ? cardStyles.toneMap : isHtml ? cardStyles.toneHtml : cardStyles.toneDoc;
  const hasHtmlContent = isHtml && Boolean(artifact.content);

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
                {hasHtmlContent && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                    <span className={cardStyles.statusDot} />
                    {t("dr.insp.cspSandbox")}
                  </span>
                )}
                {pinned && (
                  <span className={cardStyles.tag}>
                    v{pinned.revision}
                    {artifact.edited && t("dr.editedSuffix")}
                  </span>
                )}
                {artifact.meta && artifact.meta !== artifact.title && (
                  <span className={cardStyles.tag}>{artifact.meta}</span>
                )}
              </div>
            </div>
            {isHtml && artifact.content && (
              <div className={insp.deckPills} role="tablist" aria-label={t("dr.insp.htmlViewModeAria")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={htmlMode === "preview"}
                  className={insp.deckPill}
                  onClick={() => setHtmlMode("preview")}
                >
                  <span>{t("dr.insp.livePreview")}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={htmlMode === "code"}
                  className={insp.deckPill}
                  onClick={() => setHtmlMode("code")}
                >
                  <span>{t("dr.insp.viewSource")}</span>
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
            ) : hasHtmlContent && artifact.content ? (
              htmlMode === "preview" ? (
                <SandboxHtmlFrame
                  title={artifact.title}
                  html={artifact.content}
                  mode="raw"
                  className={insp.sandboxFrame}
                />
              ) : (
                <pre className={insp.codeBlock}>{artifact.content}</pre>
              )
            ) : isMap && artifact.branches?.length ? (
              <div className={previewStyles.mapPreview}>
                {artifact.branches.map((b, idx) => (
                  <div key={idx} className={previewStyles.mapBranch}>
                    <span>{b.title}</span>
                    {typeof b.count === "number" && (
                      <small>{t("dr.insp.nodeCount", { count: b.count })}</small>
                    )}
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
                          isHtml ? t("dr.insp.htmlCopied") : t("dr.insp.contentCopied")
                        )
                      }
                    >
                      <Copy size={13} />
                      {isHtml ? t("dr.insp.copySource") : t("dr.insp.copyContent")}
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
                        {t("dr.editDoc")}
                      </Button>
                    )}
                  {!stale &&
                    pinned &&
                    card?.state === "open" &&
                    (artifact.filePath || (artifact.kind === "document" && artifact.content)) && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!!agent.pending}
                        onClick={() => void agent.run({ op: "saveProduct", ...pinned })}
                      >
                        {t("dr.insp.saveAs")}
                      </Button>
                    )}
                  {artifact.filePath &&
                    !stale &&
                    (workbench ? (
                      <Button size="sm" variant="primary" onClick={() => onOpenFile?.(artifact.filePath!)}>
                        {t("dr.insp.openInWorkbench")}
                      </Button>
                    ) : pinned && card?.state === "open" ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!!agent.pending}
                        onClick={() => void agent.run({ op: "openProduct", ...pinned })}
                      >
                        {t("dr.insp.viewLocally")}
                      </Button>
                    ) : (
                      <span className={common.meta}>{t("dr.insp.viewInOriginProject")}</span>
                    ))}
                  {artifact.filePath && stale && (
                    <span className={common.meta}>{t("dr.insp.staleHistoryNote")}</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </article>

        {editing && <ProductEditDialog agent={agent} edit={editing} close={() => setEditing(undefined)} />}
        <RightAgentWorkEvidence
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
          project={project}
          onOpenFile={onOpenFile}
        />
      </div>
    </div>
  );
}
