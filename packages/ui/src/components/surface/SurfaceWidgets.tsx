import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  Check,
  Clock3,
  Copy,
  FileSpreadsheet,
  FileText,
  Lightbulb,
  Mail,
  MapPin,
  ShieldCheck,
} from "lucide-react";
import type { Widget, SurfaceState } from "@veloom/shared/surface/SurfaceProtocol.js";
import { prepareSurfaceChart } from "@veloom/shared/surface/SurfaceChart.js";
import { useT } from "../../app/UseLocale.js";
import { Input } from "../../primitives/Input.js";
import { VeloomChartCard } from "../charts/VeloomChartCard.js";
import { pushFloatingToast } from "../FloatingToast.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import surfaceStyles from "./Surface.module.css";
import styles from "./SurfaceWidgets.module.css";

type PropsFor<K extends Widget["type"]> = Extract<Widget, { type: K }>["props"];

// i18n-allow-cjk: parse numeric table cells with Chinese currency/unit suffixes
const NUMERIC_UNITS = ["%", "‰", "万元", "亿元", "美元", "万", "亿", "元", "$", "€", "¥"];

function isNumericCell(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string") return false;
  let trimmed = value.trim();
  if (!trimmed) return false;
  for (const unit of NUMERIC_UNITS) {
    if (trimmed.endsWith(unit)) {
      trimmed = trimmed.slice(0, -unit.length).trim();
      break;
    }
  }
  return /^-?\d[\d,]*(?:\.\d+)?$/.test(trimmed);
}

function tableToMarkdown(
  columns: PropsFor<"LoomiDataTable">["columns"],
  rows: Array<Record<string, unknown>>,
  numericCols: Set<string>
): string {
  const esc = (raw: unknown) =>
    String(raw ?? "")
      .replaceAll("\\", "\\\\")
      .replaceAll("|", "\\|")
      .replace(/\r?\n/g, "<br>");
  const header = `| ${columns.map((c) => esc(c.label)).join(" | ")} |`;
  const sep = `| ${columns.map((c) => (numericCols.has(c.key) ? "---:" : "---")).join(" | ")} |`;
  const body = rows.map((row) => `| ${columns.map((c) => esc(row[c.key])).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

export function SurfaceChart({
  data,
  ask,
}: {
  data: PropsFor<"VeloomChart">;
  ask?: (message: string) => void;
}) {
  const { t } = useT();
  const deferred = useDeferredValue(data);
  const chart = useMemo(() => {
    try {
      return prepareSurfaceChart(deferred);
    } catch {
      return null;
    }
  }, [deferred]);
  if (!chart)
    return (
      <div role="status" className={surfaceStyles.errorInline}>
        {t("ms.surface.chartMismatch")}
      </div>
    );
  return (
    <VeloomChartCard
      block={chart}
      flush
      onAskAiAboutHotspot={
        ask
          ? (hs) => ask(t("ms.surface.askAnalyzeItem", { summary: hs.summaryText.slice(0, 120) }))
          : undefined
      }
    />
  );
}

function CopyButton({ text }: { text: string }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setDone(false);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [text]);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    []
  );
  return (
    <button
      type="button"
      className={styles.btn}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            setDone(false);
            timerRef.current = null;
          }, 1800);
        } catch {
          pushFloatingToast(t("ms.surface.copyManual"), { tone: "error" });
        }
      }}
    >
      {done ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.75} />}
      {done ? t("ms.common.copied") : t("ms.common.copy")}
    </button>
  );
}

function TableCard({ data }: { data: PropsFor<"LoomiDataTable"> }) {
  const { t, locale } = useT();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState({ key: "", direction: 1 });
  const indexedRows = useMemo(() => data.rows.map((row, idx) => ({ row, idx })), [data.rows]);
  const numericCols = useMemo(() => {
    const set = new Set<string>();
    for (const col of data.columns) {
      const nonEmpty = data.rows.filter(
        (r) => r[col.key] !== null && r[col.key] !== undefined && String(r[col.key]).trim() !== ""
      );
      if (nonEmpty.length > 0 && nonEmpty.every((r) => isNumericCell(r[col.key]))) set.add(col.key);
    }
    return set;
  }, [data.columns, data.rows]);
  const query = filter.trim().toLowerCase();
  const visible = indexedRows.filter(
    ({ row }) =>
      !query ||
      data.columns.some((c) =>
        String(row[c.key] ?? "")
          .toLowerCase()
          .includes(query)
      )
  );
  if (sort.key)
    visible.sort(
      (a, b) =>
        sort.direction *
        String(a.row[sort.key] ?? "").localeCompare(String(b.row[sort.key] ?? ""), locale, {
          numeric: true,
        })
    );
  const copyPayload = tableToMarkdown(
    data.columns,
    visible.map(({ row }) => row),
    numericCols
  );
  return (
    <section className={styles.card} aria-label={data.title} data-loomi-suggestion="LoomiDataTable">
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneSheet}`} aria-hidden="true">
          <FileSpreadsheet size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{data.title}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagSuccess}`}>
              {t("ms.surface.tableMeta", { cols: data.columns.length, rows: data.rows.length })}
            </span>
            <span>{t("ms.surface.simulatedSuggestion")}</span>
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.tableToolbar}>
          <div className={styles.tableSearch}>
            <Input
              size="sm"
              aria-label={t("ms.surface.filterRows")}
              placeholder={t("ms.surface.filterRows")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          {query && (
            <span className={styles.footHint}>
              {t("ms.surface.matchedRows", { visible: visible.length, total: data.rows.length })}
            </span>
          )}
        </div>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                {data.columns.map((c) => {
                  const isRight = numericCols.has(c.key);
                  return (
                    <th
                      key={c.key}
                      className={isRight ? styles.cellRight : undefined}
                      aria-sort={
                        sort.key === c.key ? (sort.direction === 1 ? "ascending" : "descending") : "none"
                      }
                    >
                      <button
                        type="button"
                        className={styles.sortHeading}
                        onClick={() =>
                          setSort({ key: c.key, direction: sort.key === c.key ? -sort.direction : 1 })
                        }
                      >
                        {c.label} {sort.key === c.key ? (sort.direction === 1 ? "↑" : "↓") : "↕"}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visible.map(({ row, idx }) => (
                <tr key={idx}>
                  {data.columns.map((c) => (
                    <td key={c.key} className={numericCols.has(c.key) ? styles.cellRight : undefined}>
                      {String(row[c.key] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && <span className={styles.emptyTable}>{t("ms.surface.noMatchingData")}</span>}
        </div>
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <CopyButton text={copyPayload} />
        </div>
        <div className={styles.footRight}>
          <span className={styles.footHint}>{t("ms.surface.clickHeaderToSort")}</span>
        </div>
      </div>
    </section>
  );
}

function Promote({ title, bridge }: { title: string; bridge: SurfaceBridge }) {
  const { t } = useT();
  const [status, setStatus] = useState<"ready" | "choose" | "pending" | "done" | "failed">("ready");
  if (!bridge.promote) return null;
  if (status === "done")
    return (
      <span role="status" className={`${styles.tag} ${styles.tagSuccess}`}>
        <span className={styles.statusDot} />
        {t("ms.surface.addedToLoomiTodo")}
      </span>
    );
  if (status === "ready")
    return (
      <button
        type="button"
        className={`${styles.btn} ${styles.btnAccent}`}
        onClick={() => setStatus("choose")}
      >
        {t("ms.surface.promoteToLoomiTodo")}
      </button>
    );
  return (
    <div className={styles.promoteGroup}>
      <span>{status === "failed" ? t("ms.surface.promoteFailed") : t("ms.surface.addTo")}</span>
      {(["work", "personal"] as const)
        .filter((domain) => !bridge.domain || bridge.domain === domain)
        .map((domain) => (
          <button
            key={domain}
            type="button"
            className={`${styles.btn} ${styles.btnSoft}`}
            disabled={status === "pending"}
            onClick={async () => {
              setStatus("pending");
              try {
                setStatus((await bridge.promote?.(title, domain)) ? "done" : "failed");
              } catch {
                setStatus("failed");
              }
            }}
          >
            {domain === "work" ? t("ms.common.work") : t("ms.common.personal")}
          </button>
        ))}
      <button
        type="button"
        className={styles.btn}
        disabled={status === "pending"}
        onClick={() => setStatus("ready")}
      >
        {t("ms.common.cancel")}
      </button>
    </div>
  );
}

function DraftSendAction({
  node,
  bridge,
}: {
  node: Extract<Suggestion, { type: "LoomiDraft" }>;
  bridge: SurfaceBridge;
}) {
  const { t } = useT();
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const recipient = node.props.to?.trim() ?? "";
  if (!bridge.sendMail || !recipient) return null;
  if (status === "sent") {
    return (
      <span role="status" className={`${styles.tag} ${styles.tagSuccess}`}>
        <span className={styles.statusDot} />
        {t("ms.surface.mailSent")}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${styles.btn} ${styles.btnAccent}`}
      disabled={status === "sending"}
      onClick={async () => {
        setStatus("sending");
        try {
          const res = await bridge.sendMail?.({
            accountId: node.props.account,
            to: recipient,
            cc: node.props.cc,
            subject: node.props.title,
            body: node.props.body,
            inReplyTo: node.props.inReplyTo,
          });
          if (res?.ok) {
            setStatus("sent");
          } else {
            setStatus("idle");
            pushFloatingToast(t("ms.surface.mailSendFailed", { error: res?.error || "Unknown error" }), {
              tone: "error",
            });
          }
        } catch (err) {
          setStatus("idle");
          pushFloatingToast(
            t("ms.surface.mailSendFailed", { error: err instanceof Error ? err.message : String(err) }),
            { tone: "error" }
          );
        }
      }}
    >
      {status === "sending" ? t("ms.surface.mailSending") : t("ms.surface.mailConfirmSend")}
    </button>
  );
}

function EventCreateAction({
  node,
  bridge,
}: {
  node: Extract<Suggestion, { type: "LoomiEvent" }>;
  bridge: SurfaceBridge;
}) {
  const { t } = useT();
  const [status, setStatus] = useState<"idle" | "creating" | "created">("idle");
  const startIso = node.props.startIso?.trim() ?? "";
  const endIso = node.props.endIso?.trim() ?? "";
  if (!bridge.createCalendarEvent || !startIso || !endIso) return null;
  if (status === "created") {
    return (
      <span role="status" className={`${styles.tag} ${styles.tagSuccess}`}>
        <span className={styles.statusDot} />
        {t("ms.surface.eventCreated")}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${styles.btn} ${styles.btnAccent}`}
      disabled={status === "creating"}
      onClick={async () => {
        setStatus("creating");
        try {
          const res = await bridge.createCalendarEvent?.({
            calendarId: node.props.calendarId,
            title: node.props.title,
            startIso,
            endIso,
            location: node.props.location,
            notes: node.props.body,
            allDay: node.props.allDay,
          });
          if (res?.ok) {
            setStatus("created");
          } else {
            setStatus("idle");
            pushFloatingToast(t("ms.surface.eventCreateFailed", { error: res?.error || "Unknown error" }), {
              tone: "error",
            });
          }
        } catch (err) {
          setStatus("idle");
          pushFloatingToast(
            t("ms.surface.eventCreateFailed", { error: err instanceof Error ? err.message : String(err) }),
            { tone: "error" }
          );
        }
      }}
    >
      {status === "creating" ? t("ms.surface.eventCreating") : t("ms.surface.eventConfirmCreate")}
    </button>
  );
}

export type Suggestion = Extract<Widget, { type: `Loomi${string}` }>;
export function SurfaceSuggestion({
  node,
  bridge,
  ask,
  state,
  update,
}: {
  node: Suggestion;
  bridge: SurfaceBridge;
  ask?: (text: string) => void;
  state: SurfaceState;
  update: (patch: SurfaceState) => void;
}) {
  const { t } = useT();
  const todoId = useId();
  if (node.type === "LoomiDataTable") return <TableCard data={node.props} />;

  const { title } = node.props;
  if (node.type === "LoomiTodo") {
    const field = node.props.bind.slice(1);
    const done = state[field] === true;
    return (
      <section
        className={`${styles.card}${done ? ` ${styles.cardDone}` : ""}`}
        aria-label={title}
        data-loomi-suggestion="LoomiTodo"
      >
        <div className={styles.head}>
          <span className={styles.checkWrap}>
            <input
              id={todoId}
              type="checkbox"
              className={styles.checkInput}
              aria-label={
                done ? t("ms.surface.uncompleteTodo", { title }) : t("ms.surface.completeTodo", { title })
              }
              checked={done}
              onChange={(e) => update({ [field]: e.target.checked })}
            />
            <span className={styles.checkCircle} aria-hidden="true">
              <Check size={12} strokeWidth={2.6} />
            </span>
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${done ? styles.tagSuccess : styles.tagAccent}`}>
                <span className={styles.statusDot} />
                {done ? t("ms.surface.completed") : t("ms.surface.todoSuggestion")}
              </span>
              <span>{t("ms.surface.simulatedSuggestion")}</span>
            </div>
          </div>
        </div>
        {node.props.body && (
          <div className={`${styles.body} ${styles.bodyIndented}`}>
            <div className={styles.bodyText}>{node.props.body}</div>
          </div>
        )}
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <label htmlFor={todoId} className={`${styles.btn} ${styles.btnSoft}`}>
              {done ? t("ms.surface.unmarkLocalDone") : t("ms.surface.markLocalDone")}
            </label>
          </div>
          <div className={styles.footRight}>
            <Promote key={JSON.stringify([title, false])} title={title} bridge={bridge} />
          </div>
        </div>
      </section>
    );
  }

  if (node.type === "LoomiEvent") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiEvent">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneEvent}`} aria-hidden="true">
            <Calendar size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagWarn}`}>
                <span className={styles.statusDot} />
                {t("ms.surface.eventSuggestion")}
              </span>
              <span>{t("ms.surface.simulatedSuggestion")}</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.calBox}>
            <div className={styles.calRow}>
              <Clock3 size={13} strokeWidth={1.75} />
              <span>{node.props.time}</span>
            </div>
            {node.props.location && (
              <div className={styles.calRow}>
                <MapPin size={13} strokeWidth={1.75} />
                <span>{node.props.location}</span>
              </div>
            )}
          </div>
          {node.props.body && <div className={styles.bodyText}>{node.props.body}</div>}
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>{t("ms.surface.eventPreviewOnly")}</span>
          </div>
          <div className={styles.footRight}>
            <EventCreateAction node={node} bridge={bridge} />
            <Promote
              key={JSON.stringify([title, node.props.time])}
              title={title + " · " + node.props.time}
              bridge={bridge}
            />
          </div>
        </div>
      </section>
    );
  }

  if (node.type === "LoomiConfirm") {
    return (
      <section
        className={`${styles.card} ${styles.cardHighRisk}`}
        aria-label={title}
        data-loomi-suggestion="LoomiConfirm"
      >
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneEvent}`} aria-hidden="true">
            <ShieldCheck size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagWarn}`}>
                <span className={styles.statusDot} />
                {t("ms.surface.pendingCompare")}
              </span>
              <span>{t("ms.surface.simulatedSuggestion")}</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          {node.props.body && <div className={styles.bodyText}>{node.props.body}</div>}
          {node.props.impacts.length > 0 && (
            <ul className={styles.impactList}>
              {node.props.impacts.map((x, idx) => (
                <li key={`${idx}:${x}`} className={styles.impactItem}>
                  <span className={styles.impactIdx}>{idx + 1}.</span>
                  <span>{x}</span>
                </li>
              ))}
            </ul>
          )}
          <div className={styles.riskBar} role="note">
            <AlertTriangle size={13} strokeWidth={1.75} />
            <span>{t("ms.surface.compareOnlyNote")}</span>
          </div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>{t("ms.surface.noExternalBeforeConfirm")}</span>
          </div>
          {ask && (
            <div className={styles.footRight}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => ask(t("ms.surface.askContinueEval", { title }))}
              >
                {t("ms.surface.draftFollowUp")}
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (node.type === "LoomiDraft") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiDraft">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneComm}`} aria-hidden="true">
            <Mail size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagAccent}`}>{t("ms.surface.draftSuggestion")}</span>
              <span>{t("ms.surface.simulatedSuggestion")}</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          {(node.props.to || (node.props.cc && node.props.cc.length > 0)) && (
            <div className={styles.calBox}>
              {node.props.to && (
                <div className={styles.calRow}>
                  <span>
                    {t("ms.surface.mailTo")}: {node.props.to}
                  </span>
                </div>
              )}
              {node.props.cc && node.props.cc.length > 0 && (
                <div className={styles.calRow}>
                  <span>
                    {t("ms.surface.mailCc")}: {node.props.cc.join(", ")}
                  </span>
                </div>
              )}
            </div>
          )}
          <div className={styles.mailExcerpt}>{node.props.body}</div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <CopyButton text={node.props.body} />
          </div>
          <div className={styles.footRight}>
            <DraftSendAction node={node} bridge={bridge} />
            {ask && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => ask(t("ms.surface.askContinueEval", { title }))}
              >
                {t("ms.surface.draftFollowUp")}
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (node.type === "LoomiMemory") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiMemory">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneMemory}`} aria-hidden="true">
            <Lightbulb size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagTeal}`}>{t("ms.surface.memoryClue")}</span>
              <span>{t("ms.surface.unverified")}</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.factRow}>
            <div className={styles.factText}>{node.props.body}</div>
            <div className={styles.factMeta}>
              <span>
                {t("ms.surface.memoryUnverified")}
                {node.props.source ? ` · ${node.props.source}` : ""}
              </span>
            </div>
          </div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>{t("ms.surface.memoryRefOnly")}</span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiArtifact">
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneDoc}`} aria-hidden="true">
          <FileText size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{title}</span>
          <div className={styles.metaRow}>
            <span className={styles.tag}>{t("ms.surface.contentSummary")}</span>
            <span>{t("ms.surface.simulatedSuggestion")}</span>
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.mailExcerpt}>{node.props.body}</div>
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <CopyButton text={node.props.body} />
        </div>
        <div className={styles.footRight}>
          <span className={styles.footHint}>{t("ms.surface.simulatedPreview")}</span>
        </div>
      </div>
    </section>
  );
}
