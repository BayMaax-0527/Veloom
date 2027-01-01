import { formatLocaleDateTime, t as translate } from "@veloom/shared/I18n.js";
import type {
  LiteArtifactView,
  LiteCardView,
  LiteConfirmProposal,
  LiteEventProposal,
  LiteFactView,
  LiteTableView,
} from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  Calendar,
  ChevronRight,
  Clock3,
  Code2,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Lightbulb,
  MapPin,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiCards.module.css";
import { artifactLabel } from "./LoomiOutcomeList.js";
import { openCard } from "./LoomiProducts.js";
import previewStyles from "./LoomiRichPreviews.module.css";
import { InlineFactEditor, workDateFormatter } from "./RightAgentWorkEditors.js";

const dateOnlyFmt = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, { month: "numeric", day: "numeric", weekday: "short" }),
};
const timeRangeFmt = {
  format: (value: Date | number) =>
    formatLocaleDateTime(value, {
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    }),
};
const clockOnlyFmt = {
  format: (value: Date | number) => formatLocaleDateTime(value, { hour: "2-digit", minute: "2-digit" }),
};

function isLocalMidnight(ts: number, timeZone?: string): boolean {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      ...(timeZone ? { timeZone } : {}),
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ts));
    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const h = pick("hour");
    return (h === "00" || h === "24") && pick("minute") === "00" && pick("second") === "00";
  } catch {
    const d = new Date(ts);
    return d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
  }
}

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
  );
}

export function formatEventSpan(startAt: number, endAt: number, allDay = false): string {
  if (allDay) {
    const inclusiveEnd = endAt > startAt && isLocalMidnight(endAt) ? endAt - 1 : Math.max(startAt, endAt);
    if (sameLocalDay(startAt, inclusiveEnd)) {
      return translate("lc.rich.allDaySingle", { date: dateOnlyFmt.format(startAt) });
    }
    return translate("lc.rich.allDayRange", {
      start: dateOnlyFmt.format(startAt),
      end: dateOnlyFmt.format(inclusiveEnd),
    });
  }
  if (!sameLocalDay(startAt, endAt)) {
    return `${timeRangeFmt.format(startAt)} – ${timeRangeFmt.format(endAt)}`;
  }
  return `${timeRangeFmt.format(startAt)} – ${clockOnlyFmt.format(endAt)}`;
}

export function tableToMarkdown(table: LiteTableView): string {
  const format = (text: string | number) =>
    String(text).replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r?\n/g, "<br>");
  const header = `| ${table.columns.map((c) => format(c.label)).join(" | ")} |`;
  const sep = `| ${table.columns.map((c) => (c.align === "right" ? "---:" : "---")).join(" | ")} |`;
  const body = table.rows.map(
    (row) => `| ${table.columns.map((c) => format(row[c.key] ?? "")).join(" | ")} |`
  );
  return [header, sep, ...body].join("\n");
}

async function copyText(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushFloatingToast(okMsg, { tone: "success" });
  } catch {
    pushFloatingToast(translate("lc.copyFailed"), { tone: "error" });
  }
}

export function TablePreview({ table, openFull }: { table: LiteTableView; openFull: () => void }) {
  const { t } = useT();
  const previewRows = table.rows.slice(0, 4);
  const total = table.totalRows ?? table.rows.length;
  return (
    <div className={previewStyles.tableWrap}>
      <table className={previewStyles.table}>
        <thead>
          <tr>
            {table.columns.map((col) => (
              <th key={col.key} className={col.align === "right" ? previewStyles.cellRight : undefined}>
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {previewRows.map((row, idx) => (
            <tr key={idx}>
              {table.columns.map((col) => (
                <td key={col.key} className={col.align === "right" ? previewStyles.cellRight : undefined}>
                  {String(row[col.key] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(total > previewRows.length || table.summary) && (
        <div className={previewStyles.tableMore}>
          <span>{table.summary || t("lc.rich.tableShowing", { shown: previewRows.length, total })}</span>
          <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={openFull}>
            {t("lc.viewDetails")}
            <ChevronRight size={12} />
          </button>
        </div>
      )}
    </div>
  );
}

export function LoomiDataTableCard({
  table,
  card,
  agent,
}: {
  table: LiteTableView;
  card: LiteCardView;
  agent: AgentController;
}) {
  const { t } = useT();
  const total = table.totalRows ?? table.rows.length;
  const partial = total > table.rows.length;
  const openFull = () => openCard(agent, card, table.id);
  return (
    <section className={`${styles.card} ${styles.cardWide}`} aria-label={table.title}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneSheet}`}>
          <FileSpreadsheet size={15} />
        </span>
        <div className={styles.headMain}>
          <button type="button" className={styles.titleBtn} onClick={openFull}>
            <span className={styles.title}>{table.title}</span>
          </button>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagSuccess}`}>
              {t("lc.rich.tableDims", { cols: table.columns.length, rows: total })}
            </span>
            {table.sourceLabel && <span>{table.sourceLabel}</span>}
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <TablePreview table={table} openFull={openFull} />
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <button
            type="button"
            className={styles.btn}
            disabled={partial}
            title={partial ? t("lc.rich.partialCopyTip") : undefined}
            onClick={() => void copyText(tableToMarkdown(table), t("lc.rich.copiedMdTable"))}
          >
            <Copy size={12} />
            {t("lc.rich.copyTable")}
          </button>
        </div>
        <div className={styles.footRight}>
          <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={openFull}>
            {partial ? t("lc.rich.openPartialRows") : t("lc.rich.openFullTable")}
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export async function exportEventAsIcs(
  event: LiteEventProposal,
  opts?: { includeAttendeeEmails?: boolean }
): Promise<boolean> {
  try {
    const client = getVeloomClient();
    const resolvedTz = event.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    const endIsExclusive = Boolean(
      event.allDay && event.endAt > event.startAt && isLocalMidnight(event.endAt, resolvedTz)
    );
    const res = await client.extensions.exportCalendarIcs({
      uidSeed: event.id,
      title: event.title,
      startIso: new Date(event.startAt).toISOString(),
      endIso: new Date(event.endAt).toISOString(),
      allDay: event.allDay,
      ...(event.allDay ? { endIsExclusive } : {}),
      timezone: resolvedTz,
      location: event.location,
      description: event.notes,
      attendeeEmails: opts?.includeAttendeeEmails ? event.attendeeEmails : undefined,
    });
    if (res.canceled) return false;
    if (!res.ok) {
      pushFloatingToast(res.error || translate("lc.exportIcsFailed"), { tone: "error" });
      return false;
    }
    pushFloatingToast(
      translate("lc.rich.exportedIcs", { name: res.fileName || res.path || "schedule.ics" }),
      { tone: "success" }
    );
    return true;
  } catch (err) {
    pushFloatingToast(err instanceof Error ? err.message : translate("lc.exportIcsFailed"), {
      tone: "error",
    });
    return false;
  }
}

export function LoomiEventCard({
  event,
  card,
  agent,
}: {
  event: LiteEventProposal;
  card: LiteCardView;
  agent: AgentController;
}) {
  const { t } = useT();
  const [exportingIcs, setExportingIcs] = useState(false);
  const openDetail = () => agent.focus({ workId: card.workId, cardId: card.id, productId: event.id });
  return (
    <section className={styles.card} aria-label={event.title}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneEvent}`}>
          <Calendar size={15} />
        </span>
        <div className={styles.headMain}>
          <button type="button" className={styles.titleBtn} onClick={openDetail}>
            <span className={styles.title}>{event.title}</span>
          </button>
          <div className={styles.metaRow}>
            {event.conflict ? (
              <span className={`${styles.tag} ${styles.tagWarn}`}>
                <span className={styles.statusDot} />
                {t("lc.rich.conflictOne")}
              </span>
            ) : (
              <span className={styles.tag}>{t("lc.rich.busyUnverified")}</span>
            )}
            {event.sourceLabel && <span>{event.sourceLabel}</span>}
            {event.organizer && <span>{t("lc.rich.organizer", { name: event.organizer })}</span>}
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.calBox}>
          <div className={styles.calRow}>
            <Clock3 size={13} />
            <span>{formatEventSpan(event.startAt, event.endAt, event.allDay)}</span>
          </div>
          {event.location && (
            <div className={styles.calRow}>
              <MapPin size={13} />
              <span>{event.location}</span>
            </div>
          )}
          {event.attendees && event.attendees.length > 0 && (
            <div className={styles.calRow}>
              <Users size={13} />
              <span>
                {event.attendees.length > 3
                  ? t("lc.rich.attendeesMore", {
                      names: event.attendees.slice(0, 3).join(t("lc.listSep")),
                      count: event.attendees.length,
                    })
                  : event.attendees.join(t("lc.listSep"))}
              </span>
            </div>
          )}
        </div>
        {event.conflict && (
          <div className={styles.riskBar} role="note">
            <AlertTriangle size={13} />
            <span>
              {t("lc.rich.conflictDetail", {
                title: event.conflict.title,
                overlap: event.conflict.overlapMinutes
                  ? t("lc.rich.overlapMins", { mins: event.conflict.overlapMinutes })
                  : t("lc.rich.overlapSlot"),
                suggested: event.conflict.suggestedSlot
                  ? t("lc.rich.suggestSlot", {
                      start: clockOnlyFmt.format(event.conflict.suggestedSlot.startAt),
                      end: clockOnlyFmt.format(event.conflict.suggestedSlot.endAt),
                    })
                  : "",
              })}
            </span>
          </div>
        )}
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <button
            type="button"
            className={styles.btn}
            disabled={exportingIcs}
            onClick={() => {
              setExportingIcs(true);
              void exportEventAsIcs(event, { includeAttendeeEmails: false }).finally(() =>
                setExportingIcs(false)
              );
            }}
          >
            <Download size={12} />
            {exportingIcs ? t("lc.rich.exporting") : t("lc.rich.exportIcs")}
          </button>
          {event.conflict?.suggestedSlot && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => {
                const slot = event.conflict?.suggestedSlot;
                if (!slot) return;
                agent.setMode("chat");
                agent.edit(agent.chatKey, {
                  text: t("lc.rich.reschedulePrompt", {
                    title: event.title,
                    span: formatEventSpan(slot.startAt, slot.endAt),
                  }),
                });
                document.getElementById("agent-input")?.focus();
              }}
            >
              {t("lc.rich.proposeReschedule")}
            </button>
          )}
        </div>
        <div className={styles.footRight}>
          <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={openDetail}>
            {t("lc.rich.viewAvailability")}
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export function LoomiArtifactCard({
  artifact,
  card,
  agent,
}: {
  artifact: LiteArtifactView;
  card: LiteCardView;
  agent: AgentController;
}) {
  const { t } = useT();
  const openArtifact = () => agent.focus({ workId: card.workId, cardId: card.id, productId: artifact.id });
  const isMap = artifact.kind === "mindmap";
  const isHtml = artifact.kind === "html";
  const iconTone = isMap ? styles.toneMap : isHtml ? styles.toneHtml : styles.toneDoc;
  const Icon = isMap ? GitBranch : isHtml ? Code2 : FileText;
  const kindLabel = artifactLabel(artifact);
  const openLabel = isMap
    ? t("lc.rich.viewMindmap")
    : isHtml && artifact.content
      ? t("lc.rich.expandPreview")
      : t("lc.rich.readInRight");

  return (
    <section className={styles.card} aria-label={artifact.title}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${iconTone}`}>
          <Icon size={15} />
        </span>
        <div className={styles.headMain}>
          <button type="button" className={styles.titleBtn} onClick={openArtifact}>
            <span className={styles.title}>{artifact.title}</span>
          </button>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${isMap ? styles.tagTeal : isHtml ? styles.tagPurple : ""}`}>
              {kindLabel}
            </span>
            {isHtml && artifact.content && (
              <span className={`${styles.tag} ${styles.tagSuccess}`}>
                <span className={styles.statusDot} />
                {t("lc.rich.cspSandbox")}
              </span>
            )}
            {artifact.meta && <span>{artifact.meta}</span>}
          </div>
        </div>
      </div>
      {(artifact.summary || artifact.branches?.length || isHtml) && (
        <div className={styles.body}>
          {isMap && artifact.branches?.length ? (
            <div className={previewStyles.mapPreview}>
              {artifact.branches.slice(0, 4).map((b, idx) => (
                <div key={idx} className={previewStyles.mapBranch}>
                  <span>{b.title}</span>
                  {typeof b.count === "number" && (
                    <small>{t("lc.rich.nodesCount", { count: b.count })}</small>
                  )}
                </div>
              ))}
            </div>
          ) : isHtml ? (
            <div className={previewStyles.htmlStage}>
              <div className={previewStyles.htmlChrome}>
                <span>{artifact.filePath?.split(/[\\/]/).at(-1) || "interactive-view.html"}</span>
                <span>{t("lc.rich.safeSandbox")}</span>
              </div>
              {artifact.summary && <div className={previewStyles.htmlPreviewBody}>{artifact.summary}</div>}
            </div>
          ) : (
            artifact.summary && <div className={styles.summary2L}>{artifact.summary}</div>
          )}
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          {(artifact.summary || artifact.content) && (
            <button
              type="button"
              className={styles.btn}
              onClick={() =>
                void copyText(
                  artifact.content || artifact.summary || artifact.title,
                  isHtml ? t("lc.rich.copiedSource") : t("lc.rich.copiedSummary")
                )
              }
            >
              <Copy size={12} />
              {isHtml ? t("lc.rich.copySource") : isMap ? t("lc.rich.copyOutline") : t("lc.rich.copySummary")}
            </button>
          )}
        </div>
        <div className={styles.footRight}>
          <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={openArtifact}>
            {openLabel}
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export function LoomiConfirmCard({
  confirm,
  card,
  agent,
}: {
  confirm: LiteConfirmProposal;
  card: LiteCardView;
  agent: AgentController;
}) {
  const { t } = useT();
  const status = card.facets.execution ? undefined : confirm.status;
  const statusTag =
    status === "confirmed"
      ? { label: t("lc.rich.confirmed"), cls: styles.tagSuccess }
      : status === "declined"
        ? { label: t("lc.rich.deferred"), cls: "" }
        : { label: t("lc.rich.pendingReview"), cls: styles.tagAccent };

  return (
    <section className={styles.card} aria-label={confirm.title}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneAction}`}>
          <ShieldCheck size={15} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{confirm.title}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${statusTag.cls}`}>
              <span className={styles.statusDot} />
              {statusTag.label}
            </span>
            {confirm.subtitle && <span>{confirm.subtitle}</span>}
          </div>
        </div>
      </div>
      {confirm.impacts?.length ? (
        <div className={styles.body}>
          <div className={styles.impactList}>
            {confirm.impacts.map((row, idx) => (
              <div key={idx} className={styles.impactRow}>
                <span>{row.label}</span>
                <strong>{row.value}</strong>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <div className={styles.foot}>
        <div className={styles.footLeft}>{t("lc.rich.receiptTruth")}</div>
        <div className={styles.footRight}>
          <button type="button" className={styles.btn} onClick={() => openCard(agent, card)}>
            {t("lc.rich.viewImpactReview")}
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export function LoomiMemoryCard({
  card,
  facts,
  agent,
}: {
  card: LiteCardView;
  facts: LiteFactView[];
  agent: AgentController;
}) {
  const { t } = useT();
  const [editingId, setEditingId] = useState<string>();
  const now = Date.now();
  const current = (fact: LiteFactView) =>
    fact.validFrom <= now && (fact.invalidAt ?? Infinity) > now && (fact.recordedUntil ?? Infinity) > now;
  const shown = [...facts]
    .sort(
      (a, b) =>
        Number(current(b)) - Number(current(a)) || b.validFrom - a.validFrom || b.createdAt - a.createdAt
    )
    .slice(0, 3);
  return (
    <section className={styles.card} aria-label={t("lc.rich.memoryFacts")}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneMemory}`}>
          <Lightbulb size={15} />
        </span>
        <div className={styles.headMain}>
          <button
            type="button"
            className={styles.titleBtn}
            onClick={() => openCard(agent, card, undefined, true)}
          >
            <span className={styles.title}>
              {card.title || t("lc.rich.savedFactsTitle", { count: facts.length })}
            </span>
          </button>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagTeal}`}>
              {t("lc.rich.memoryFactsCount", { count: facts.length })}
            </span>
          </div>
        </div>
      </div>
      {shown.length > 0 && (
        <div className={styles.body}>
          <div className={previewStyles.factList}>
            {shown.map((fact) => (
              <div key={fact.id} className={previewStyles.factRow}>
                {editingId === fact.id ? (
                  <InlineFactEditor agent={agent} fact={fact} close={() => setEditingId(undefined)} />
                ) : (
                  <>
                    <div className={previewStyles.factText}>{fact.text}</div>
                    <div className={previewStyles.factMeta}>
                      <span>
                        {fact.factKind === "preference" &&
                          (fact.basisKind === "owner"
                            ? `${t("lc.rich.ownerExplicit")} · `
                            : fact.basisKind === "inferred"
                              ? `${t("lc.rich.inferredPreferenceBasis", { count: fact.preferenceEvidenceCount ?? 1 })} · `
                              : "")}
                        {fact.scopeTarget
                          ? `${t("lc.rich.preferenceTarget", { target: fact.scopeTarget })} · `
                          : ""}
                        {fact.invalidAt != null
                          ? t("lc.rich.effectiveRange", {
                              start: workDateFormatter.format(fact.validFrom),
                              end: workDateFormatter.format(fact.invalidAt),
                            })
                          : t("lc.rich.effectiveFrom", { date: workDateFormatter.format(fact.validFrom) })}
                        {fact.preferenceStopped
                          ? ` · ${t("lc.rich.preferenceStopped")}`
                          : fact.recordedUntil != null &&
                            " · " +
                              t("lc.rich.superseded", { date: workDateFormatter.format(fact.recordedUntil) })}
                        {fact.citations[0]?.title ? ` · ${fact.citations[0].title}` : ""}
                      </span>
                      {!fact.recordedUntil && !fact.preferenceStopped && (
                        <span>
                          {fact.factKind === "preference" && fact.basisKind === "inferred" && (
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnXs}`}
                              disabled={!!agent.pending}
                              onClick={() => void agent.run({ op: "stopPreference", factId: fact.id })}
                            >
                              {t("lc.rich.stopPreference")}
                            </button>
                          )}
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnXs}`}
                            disabled={!!agent.pending}
                            onClick={() => setEditingId(fact.id)}
                          >
                            {t("lc.rich.correct")}
                          </button>
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <span className={styles.footHint}>{t("lc.rich.correctionHint")}</span>
        </div>
        <div className={styles.footRight}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSoft}`}
            onClick={() => openCard(agent, card, undefined, true)}
          >
            {t("lc.rich.viewMemoryBasis")}
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}
