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
  FileSpreadsheet,
  FileText,
  GitBranch,
  Lightbulb,
  MapPin,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useState } from "react";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { InlineFactEditor, workDateFormatter } from "./RightAgentWorkEditors.js";
import styles from "./VeloCards.module.css";
import { openCard } from "./VeloProducts.js";

const timeRangeFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const clockOnlyFmt = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
});

export function formatEventSpan(startAt: number, endAt: number): string {
  return `${timeRangeFmt.format(startAt)} – ${clockOnlyFmt.format(endAt)}`;
}

export function tableToMarkdown(table: LiteTableView): string {
  const header = `| ${table.columns.map((c) => c.label).join(" | ")} |`;
  const sep = `| ${table.columns.map((c) => (c.align === "right" ? "---:" : "---")).join(" | ")} |`;
  const body = table.rows.map(
    (row) => `| ${table.columns.map((c) => String(row[c.key] ?? "")).join(" | ")} |`
  );
  return [header, sep, ...body].join("\n");
}

async function copyText(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    pushFloatingToast(okMsg, { tone: "success" });
  } catch {
    pushFloatingToast("复制失败，请手动选中复制", { tone: "error" });
  }
}

export function VeloDataTableCard({
  table,
  card,
  agent,
}: {
  table: LiteTableView;
  card: LiteCardView;
  agent: AgentController;
}) {
  const previewRows = table.rows.slice(0, 4);
  const total = table.totalRows ?? table.rows.length;
  const openFull = () => agent.focus({ workId: card.workId, cardId: card.id, tableId: table.id });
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
              数据表 · {table.columns.length} 列 × {total} 行
            </span>
            {table.sourceLabel && <span>{table.sourceLabel}</span>}
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                {table.columns.map((col) => (
                  <th key={col.key} className={col.align === "right" ? styles.cellRight : undefined}>
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {previewRows.map((row, idx) => (
                <tr key={idx}>
                  {table.columns.map((col) => (
                    <td key={col.key} className={col.align === "right" ? styles.cellRight : undefined}>
                      {String(row[col.key] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {(total > previewRows.length || table.summary) && (
            <div className={styles.tableMore}>
              <span>{table.summary || `已展示前 ${previewRows.length} 行，共 ${total} 行`}</span>
              <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={openFull}>
                查看全部
                <ChevronRight size={12} />
              </button>
            </div>
          )}
        </div>
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <button
            type="button"
            className={styles.btn}
            onClick={() => void copyText(tableToMarkdown(table), "已复制 Markdown 表格")}
          >
            <Copy size={12} />
            复制表格
          </button>
        </div>
        <div className={styles.footRight}>
          <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={openFull}>
            在右栏打开完整表格
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export function VeloEventCard({
  event,
  card,
  agent,
}: {
  event: LiteEventProposal;
  card: LiteCardView;
  agent: AgentController;
}) {
  const openDetail = () => agent.focus({ workId: card.workId, cardId: card.id, eventId: event.id });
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
                <span className={styles.statusDot} />与 1 项日程冲突
              </span>
            ) : (
              <span className={`${styles.tag} ${styles.tagSuccess}`}>
                <span className={styles.statusDot} />
                时段空闲
              </span>
            )}
            {event.sourceLabel && <span>{event.sourceLabel}</span>}
            {event.organizer && <span>{event.organizer} 发起</span>}
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.calBox}>
          <div className={styles.calRow}>
            <Clock3 size={13} />
            <span>{formatEventSpan(event.startAt, event.endAt)}</span>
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
                {event.attendees.slice(0, 3).join("、")}
                {event.attendees.length > 3 ? ` 等 ${event.attendees.length} 人` : ""}
              </span>
            </div>
          )}
        </div>
        {event.conflict && (
          <div className={styles.riskBar} role="note">
            <AlertTriangle size={13} />
            <span>
              与「{event.conflict.title}」
              {event.conflict.overlapMinutes ? `重叠 ${event.conflict.overlapMinutes} 分钟` : "时段重叠"}
              {event.conflict.suggestedSlot
                ? `；建议改至 ${clockOnlyFmt.format(event.conflict.suggestedSlot.startAt)}–${clockOnlyFmt.format(event.conflict.suggestedSlot.endAt)}`
                : ""}
            </span>
          </div>
        )}
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          {event.conflict?.suggestedSlot && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => {
                const slot = event.conflict?.suggestedSlot;
                if (!slot) return;
                agent.setMode("chat");
                agent.edit(agent.chatKey, {
                  text: `请帮我把「${event.title}」提议改期到 ${formatEventSpan(slot.startAt, slot.endAt)}`,
                });
                document.getElementById("agent-input")?.focus();
              }}
            >
              提议改期
            </button>
          )}
        </div>
        <div className={styles.footRight}>
          <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={openDetail}>
            查看忙闲与详情
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}

export function VeloArtifactCard({
  artifact,
  card,
  agent,
}: {
  artifact: LiteArtifactView;
  card: LiteCardView;
  agent: AgentController;
}) {
  const openArtifact = () => agent.focus({ workId: card.workId, cardId: card.id, artifactId: artifact.id });
  const isMap = artifact.kind === "mindmap";
  const isHtml = artifact.kind === "html";
  const iconTone = isMap ? styles.toneMap : isHtml ? styles.toneHtml : styles.toneDoc;
  const Icon = isMap ? GitBranch : isHtml ? Code2 : FileText;
  const kindLabel = isMap ? "思维导图" : isHtml ? "HTML 交互视图" : "Markdown 文档";
  const openLabel = isMap ? "打开导图" : isHtml ? "展开预览" : "在右栏阅读";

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
            {isHtml && (
              <span className={`${styles.tag} ${styles.tagSuccess}`}>
                <span className={styles.statusDot} />
                CSP 沙箱隔离
              </span>
            )}
            {artifact.meta && <span>{artifact.meta}</span>}
          </div>
        </div>
      </div>
      {(artifact.summary || artifact.branches?.length || isHtml) && (
        <div className={styles.body}>
          {isMap && artifact.branches?.length ? (
            <div className={styles.mapPreview}>
              {artifact.branches.slice(0, 4).map((b, idx) => (
                <div key={idx} className={styles.mapBranch}>
                  <span>{b.title}</span>
                  {typeof b.count === "number" && <small>{b.count} 节点</small>}
                </div>
              ))}
            </div>
          ) : isHtml ? (
            <div className={styles.htmlStage}>
              <div className={styles.htmlChrome}>
                <span>{artifact.filePath?.split(/[\\/]/).at(-1) || "interactive-view.html"}</span>
                <span>安全沙箱</span>
              </div>
              {artifact.summary && <div className={styles.htmlPreviewBody}>{artifact.summary}</div>}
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
                  isHtml ? "已复制源码" : "已复制摘要"
                )
              }
            >
              <Copy size={12} />
              {isHtml ? "复制源码" : isMap ? "复制大纲" : "复制摘要"}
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

export function VeloConfirmCard({
  confirm,
  card,
  agent,
}: {
  confirm: LiteConfirmProposal;
  card: LiteCardView;
  agent: AgentController;
}) {
  const [localStatus, setLocalStatus] = useState(confirm.status ?? "pending");
  const statusTag =
    localStatus === "confirmed"
      ? { label: "已确认", cls: styles.tagSuccess }
      : localStatus === "declined"
        ? { label: "已暂缓", cls: "" }
        : { label: "等待你的确认", cls: styles.tagAccent };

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
        <div className={styles.footLeft}>
          {localStatus === "pending" && (
            <button
              type="button"
              className={styles.btn}
              disabled={!!agent.pending}
              onClick={() => {
                setLocalStatus("declined");
                void agent.run({ op: "dismiss", cardId: card.id });
              }}
            >
              {confirm.declineLabel || "暂不"}
            </button>
          )}
        </div>
        <div className={styles.footRight}>
          <button type="button" className={styles.btn} onClick={() => openCard(agent, card)}>
            查看详情
            <ChevronRight size={13} />
          </button>
          {localStatus === "pending" && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={!!agent.pending}
              onClick={() => {
                setLocalStatus("confirmed");
                openCard(agent, card);
              }}
            >
              {confirm.confirmLabel || "确认并继续"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export function VeloMemoryCard({
  card,
  facts,
  agent,
}: {
  card: LiteCardView;
  facts: LiteFactView[];
  agent: AgentController;
}) {
  const [editingId, setEditingId] = useState<string>();
  const shown = facts.slice(0, 3);
  return (
    <section className={styles.card} aria-label="记忆与事实">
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
            <span className={styles.title}>{card.title || `已记下的相关事实 · ${facts.length} 条`}</span>
          </button>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagTeal}`}>记忆与事实 · {facts.length} 条</span>
          </div>
        </div>
      </div>
      {shown.length > 0 && (
        <div className={styles.body}>
          <div className={styles.factList}>
            {shown.map((fact) => (
              <div key={fact.id} className={styles.factRow}>
                {editingId === fact.id ? (
                  <InlineFactEditor agent={agent} fact={fact} close={() => setEditingId(undefined)} />
                ) : (
                  <>
                    <div className={styles.factText}>{fact.text}</div>
                    <div className={styles.factMeta}>
                      <span>
                        {workDateFormatter.format(fact.validFrom)} 起生效
                        {fact.citations[0]?.title ? ` · ${fact.citations[0].title}` : ""}
                      </span>
                      {!fact.recordedUntil && (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs}`}
                          disabled={!!agent.pending}
                          onClick={() => setEditingId(fact.id)}
                        >
                          更正
                        </button>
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
          <span className={styles.footHint}>更正后会保留修订版本，可随时撤销</span>
        </div>
        <div className={styles.footRight}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSoft}`}
            onClick={() => openCard(agent, card, undefined, true)}
          >
            查看记忆与依据
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </section>
  );
}
