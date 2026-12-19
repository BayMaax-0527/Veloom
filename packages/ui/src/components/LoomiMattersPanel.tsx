import type { DeliveryReceipt } from "@veloom/shared/LoomDelivery";
import type { LiteCardView, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import {
  BellOff,
  Calendar,
  Check,
  ChevronRight,
  Code2,
  FileDiff,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitBranch,
  Layers,
  Mail,
  Search,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { type AgentController, type AgentFilter, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { useDeliveryHistory } from "./AgentDelivery.js";
import { canRevoke, canVerify, needsAttention, statuses, time } from "./CoreDeliveryReviewParts.js";
import { workDateFormatter } from "./RightAgentWorkEditors.js";
import styles from "./LoomiMattersPanel.module.css";
import { openCard, type Product, productName, products, Risk } from "./LoomiProducts.js";

export interface LoomiMatterItem {
  key: string;
  work?: LiteWorkView;
  card?: LiteCardView;
  isTodo: boolean;
  hasAdvice: boolean;
  deliverables: Product[];
  updatedAt: number;
}

function hasCardAdvice(card?: LiteCardView): boolean {
  const adv = card?.facets.advice;
  return Boolean(adv?.summary || adv?.options?.length || adv?.steps?.length);
}

/**
 * Collects user-actionable Matter Cards (待办 / 草稿 / 方案 / 建议).
 * Loomi's internal tracking (standing_watch & passive awaiting_other without deliverables/decisions) stays hidden.
 */
export function collectLoomiMatters(view?: LiteView): LoomiMatterItem[] {
  if (!view) return [];
  const activeCards = view.cards
    .filter((c) => c.state === "open" || c.state === "prepared")
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const cardByWork = new Map<string, LiteCardView>();
  for (const c of activeCards) {
    if (c.workId && !cardByWork.has(c.workId)) {
      cardByWork.set(c.workId, c);
    }
  }

  const items: LoomiMatterItem[] = [];
  const coveredCardIds = new Set<string>();

  // 1. User's genuine todos (owner_todo), paired with any prepared card/draft/plan/advice
  for (const w of view.work) {
    if (w.kind !== "owner_todo" || !unfinished(w)) continue;
    const card = cardByWork.get(w.id);
    if (card) coveredCardIds.add(card.id);
    const deliverables = card ? products(card) : [];
    items.push({
      key: `work:${w.id}`,
      work: w,
      card,
      isTodo: true,
      hasAdvice: hasCardAdvice(card),
      deliverables,
      updatedAt: Math.max(w.updatedAt, card?.updatedAt ?? 0),
    });
  }

  // 2. Standalone or decision/draft/plan cards awaiting user action (excluding pure memory lookups & duplicate work cards)
  const seenWorkIds = new Set<string>(items.flatMap((i) => (i.work ? [i.work.id] : [])));
  for (const c of activeCards) {
    if (coveredCardIds.has(c.id)) continue;
    if (c.workId && seenWorkIds.has(c.workId)) continue;
    const linkedWork = c.workId ? view.work.find((w) => w.id === c.workId) : undefined;
    if (linkedWork && (!unfinished(linkedWork) || linkedWork.kind === "standing_watch")) continue;
    // A user-requested deliverable with no continuing responsibility belongs to its conversation.
    if (!c.workId && (c.facets.memoryInspect || c.facets.execution)) continue;

    const deliverables = products(c);
    const advice = hasCardAdvice(c);
    const hasRich = Boolean(
      c.facets.events?.length || c.facets.tables?.length || c.facets.artifacts?.length || c.facets.confirm
    );
    // Passive awaiting_other without drafts, file plans, advice, or rich facets stays in Loomi's background memory
    if (!deliverables.length && !advice && !hasRich) continue;

    if (c.workId) seenWorkIds.add(c.workId);
    items.push({
      key: c.workId ? `work:${c.workId}` : `card:${c.id}`,
      work: linkedWork?.kind === "owner_todo" ? linkedWork : undefined,
      card: c,
      isTodo: false,
      hasAdvice: advice,
      deliverables,
      updatedAt: Math.max(c.updatedAt, linkedWork?.updatedAt ?? 0),
    });
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

function DeliveryAlertRow({
  receipt,
  label,
  onReload,
}: {
  receipt: DeliveryReceipt;
  label: string;
  onReload: () => void;
}) {
  const core = useVeloomClient().loom2.core;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function act() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      if (canVerify(receipt.status)) await core.deliveryVerify(receipt.ticket);
      else if (canRevoke(receipt.status)) await core.deliveryRevoke(receipt.ticket);
      onReload();
    } catch (e) {
      setErr(formatIpcError(e, "操作未完成，请稍后刷新核对"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.deliveryRow}>
      <div className={styles.deliveryTitle}>
        <strong>{label}</strong>
        <small>
          {receipt.status === "accepted" ? "已受理，待核验" : statuses[receipt.status]} ·{" "}
          {time(receipt.status === "authorized" ? receipt.notBefore : receipt.updatedAt)}
          {receipt.pendingSubject ? ` · 仅当「${receipt.pendingSubject}」届时未交才发送` : ""}
        </small>
        {err && <small role="alert">{err}</small>}
      </div>
      {receipt.readback === "manual" ? (
        <small>请在原服务核对结果</small>
      ) : (
        needsAttention(receipt) && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act()}>
            {canVerify(receipt.status)
              ? "核对结果"
              : receipt.status === "attempting"
                ? "尝试撤销"
                : "撤销预约"}
          </Button>
        )
      )}
    </div>
  );
}

export interface LoomiMattersPanelProps {
  agent: AgentController;
  refreshSignal: number;
  loomiName?: string;
  active?: boolean;
  pendingDraftsCount?: number;
  onOpenFiles?: () => void;
  onOpenCatalog?: () => void;
  onOpenChanges?: () => void;
  onOpenTerminal?: () => void;
  onOpenGlobalSearch?: () => void;
}

export function LoomiMattersPanel({
  agent,
  refreshSignal,
  loomiName = "Loomi",
  active = true,
  pendingDraftsCount = 0,
  onOpenFiles,
  onOpenCatalog,
  onOpenChanges,
  onOpenTerminal,
  onOpenGlobalSearch,
}: LoomiMattersPanelProps) {
  const { view, filter, setFilter, pending, run } = agent;
  const { records, reload } = useDeliveryHistory(active ? refreshSignal : -1, agent.refresh);
  const allItems = collectLoomiMatters(view);

  const hasDeliverable = (item: LoomiMatterItem) =>
    Boolean(
      item.deliverables.length || item.card?.facets.tables?.length || item.card?.facets.artifacts?.length
    );
  const counts = {
    all: allItems.length,
    owner_todo: allItems.filter((i) => i.isTodo).length,
    deliverables: allItems.filter(hasDeliverable).length,
    advice: allItems.filter((i) => i.hasAdvice).length,
  };

  const activeFilter: AgentFilter =
    filter === "owner_todo" || filter === "deliverables" || filter === "advice" ? filter : "all";

  const filtered = allItems.filter((item) => {
    if (activeFilter === "owner_todo") return item.isTodo;
    if (activeFilter === "deliverables") return hasDeliverable(item);
    if (activeFilter === "advice") return item.hasAdvice;
    return true;
  });

  const attentionReceipts = (records ?? []).filter((r) => needsAttention(r));
  const settledReceipts = (records ?? []).filter((r) => !needsAttention(r)).slice(0, 6);

  function receiptLabel(r: DeliveryReceipt): string {
    const c = view?.cards.find((card) => card.id === r.item.id);
    const p =
      c &&
      [...(c.facets.filePlans ?? []), ...(c.facets.replyDrafts ?? [])].find(
        (item) => item.id === r.item.proposal && item.revision === r.item.revision
      );
    if (p && c) return "bodyText" in p ? p.recipient || productName(c, p) : productName(c, p);
    return r.kind === "draft" ? "预约/外发回信" : "文件修订回执";
  }

  const hasTools = Boolean(onOpenFiles || onOpenCatalog || onOpenChanges || onOpenTerminal);

  return (
    <div className={styles.root} style={{ display: active ? "flex" : "none" }}>
      <div className={styles.filterBar} role="toolbar" aria-label="事项筛选">
        <div className={styles.filters}>
          {(
            [
              ["all", "全部", counts.all],
              ["owner_todo", "待办", counts.owner_todo],
              ["deliverables", "草稿与方案", counts.deliverables],
              ["advice", "建议", counts.advice],
            ] as const
          ).map(([id, label, num]) => (
            <button
              key={id}
              type="button"
              className={styles.filterPill}
              aria-pressed={activeFilter === id}
              onClick={() => setFilter(id)}
            >
              <span>{label}</span>
              {num > 0 && <span className={styles.filterCount}>{num}</span>}
            </button>
          ))}
        </div>
        {onOpenGlobalSearch && (
          <button
            type="button"
            className={styles.toolSearchBtn}
            title="打开全局全文搜索 (⌘⇧F)"
            aria-label="全文搜索"
            onClick={onOpenGlobalSearch}
          >
            <Search size={13} />
          </button>
        )}
      </div>

      <div className={styles.scroll}>
        {attentionReceipts.length > 0 && (
          <section className={styles.deliveryBox} aria-label="待执行与待核对动作">
            {attentionReceipts.map((r) => (
              <DeliveryAlertRow key={r.ticket} receipt={r} label={receiptLabel(r)} onReload={reload} />
            ))}
          </section>
        )}

        {!view ? (
          <div className={styles.emptyState}>正在读取事项…</div>
        ) : filtered.length === 0 ? (
          <div className={styles.emptyState}>
            <strong>
              {activeFilter === "owner_todo"
                ? "当前没有未完成的待办"
                : activeFilter === "deliverables"
                  ? "当前没有待确认的草稿或文件方案"
                  : activeFilter === "advice"
                    ? "当前没有待拍板的建议"
                    : "当前没有需要你处理的事项"}
            </strong>
            <span>
              {loomiName} 自己的后台跟进不会打扰这里，有需要你拍板的草稿、方案或待办时会自动生成事项卡。
            </span>
          </div>
        ) : (
          filtered.map((item) => {
            const { work, card, deliverables, isTodo, hasAdvice } = item;
            const title = card?.title || work?.title || "未命名事项";
            const due =
              card?.dueLabel || work?.dueLabel || (work?.dueAt ? workDateFormatter.format(work.dueAt) : "");
            const domain = card?.domain ?? work?.domain ?? "work";
            const risk = card?.facets.sensitive || work?.sensitive;
            const draftCount = card?.facets.replyDrafts?.length ?? 0;
            const planCount = card?.facets.filePlans?.length ?? 0;
            const tableCount = card?.facets.tables?.length ?? 0;
            const firstEvent = card?.facets.events?.[0];
            const firstTable = card?.facets.tables?.[0];
            const firstArtifact = card?.facets.artifacts?.[0];
            const optionCount = card?.facets.advice?.options?.length ?? 0;
            const inProgress = work?.progress === "in_progress";

            const openMatter = () => {
              if (card) {
                if (
                  !work &&
                  !deliverables.length &&
                  !hasAdvice &&
                  (card.facets.events?.length ?? 0) +
                    (card.facets.tables?.length ?? 0) +
                    (card.facets.artifacts?.length ?? 0) ===
                    1
                ) {
                  if (firstEvent) {
                    agent.focus({ workId: card.workId, cardId: card.id, productId: firstEvent.id });
                    return;
                  }
                  if (firstTable) {
                    agent.focus({ workId: card.workId, cardId: card.id, productId: firstTable.id });
                    return;
                  }
                  if (firstArtifact) {
                    agent.focus({ workId: card.workId, cardId: card.id, productId: firstArtifact.id });
                    return;
                  }
                }
                openCard(agent, card);
              } else if (work) {
                agent.focusWork(work.id);
              }
            };

            const iconTone = firstEvent
              ? "warn"
              : draftCount > 0
                ? "blue"
                : planCount > 0 || tableCount > 0
                  ? "green"
                  : firstArtifact?.kind === "html" || hasAdvice
                    ? "purple"
                    : firstArtifact?.kind === "mindmap"
                      ? "teal"
                      : "neutral";

            return (
              <article key={item.key} className={styles.card}>
                <div className={styles.cardHead}>
                  {isTodo && work ? (
                    <button
                      type="button"
                      className={styles.checkBtn}
                      aria-label={`完成 ${title}`}
                      title="标记完成"
                      disabled={Boolean(pending)}
                      onClick={() =>
                        void run({
                          op: "update",
                          workId: work.id,
                          revision: work.revision,
                          progress: "done",
                        })
                      }
                    >
                      <Check size={11} strokeWidth={2.6} />
                    </button>
                  ) : (
                    <span className={styles.kindIcon} data-tone={iconTone} aria-hidden="true">
                      {firstEvent ? (
                        <Calendar size={13} />
                      ) : draftCount > 0 ? (
                        <Mail size={13} />
                      ) : planCount > 0 || tableCount > 0 ? (
                        <FileSpreadsheet size={13} />
                      ) : firstArtifact?.kind === "html" ? (
                        <Code2 size={13} />
                      ) : hasAdvice || firstArtifact?.kind === "mindmap" ? (
                        <GitBranch size={13} />
                      ) : (
                        <FileText size={13} />
                      )}
                    </span>
                  )}

                  <button type="button" className={styles.mainBtn} onClick={openMatter}>
                    <span className={styles.titleLine}>
                      <span className={styles.titleText}>{title}</span>
                      <ChevronRight size={14} className={styles.chevron} />
                    </span>

                    <span className={styles.tags}>
                      {isTodo && (
                        <span className={styles.tag} data-kind={inProgress ? "warn" : "todo"}>
                          <span className={styles.statusDot} />
                          {inProgress ? "进行中" : "待办"}
                        </span>
                      )}
                      {firstEvent && (
                        <span className={styles.tag} data-kind={firstEvent.conflict ? "warn" : "plan"}>
                          <span className={styles.statusDot} />
                          {firstEvent.conflict ? "日程冲突" : "日程"}
                        </span>
                      )}
                      {tableCount > 0 && (
                        <span className={styles.tag} data-kind="plan">
                          数据表{firstTable ? ` · ${firstTable.totalRows ?? firstTable.rows.length} 行` : ""}
                        </span>
                      )}
                      {draftCount > 0 && (
                        <span className={styles.tag} data-kind="draft">
                          草稿{draftCount > 1 ? ` ${draftCount}` : ""}
                        </span>
                      )}
                      {planCount > 0 && (
                        <span className={styles.tag} data-kind="plan">
                          方案{planCount > 1 ? ` ${planCount}` : ""}
                        </span>
                      )}
                      {hasAdvice && (
                        <span className={styles.tag} data-kind="advice">
                          {optionCount > 0 ? `${optionCount} 选 1` : "建议"}
                        </span>
                      )}
                      {domain === "personal" && <span>个人</span>}
                      {due && <time>{due}</time>}
                      {work?.muted && <BellOff size={12} aria-label="已静音" />}
                      <Risk compact risk={risk} />
                    </span>
                  </button>
                </div>

                {card && deliverables.length > 0 && (
                  <div className={styles.quickChips}>
                    {deliverables.slice(0, 2).map((p) => {
                      const isDraft = "bodyText" in p;
                      const isSheet = !isDraft && p.intent.op === "move_detail";
                      const label = productName(card, p);
                      const fullLabel = isDraft && p.recipient ? `${p.recipient} · ${label}` : label;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={styles.prodChip}
                          title={fullLabel}
                          onClick={() => openCard(agent, card, p.id)}
                        >
                          <span
                            className={styles.prodChipIcon}
                            data-tone={isDraft ? "blue" : isSheet ? "green" : "neutral"}
                          >
                            {isDraft ? (
                              <Mail size={12} />
                            ) : isSheet ? (
                              <FileSpreadsheet size={12} />
                            ) : (
                              <FileText size={12} />
                            )}
                          </span>
                          <span className={styles.prodChipText}>{fullLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })
        )}

        {settledReceipts.length > 0 && (
          <details className={styles.historyFold}>
            <summary>最近交付回执 ({settledReceipts.length})</summary>
            <div className={styles.historyList}>
              {settledReceipts.map((r) => (
                <div key={r.ticket} className={styles.historyItem}>
                  <span>{receiptLabel(r)}</span>
                  <span>
                    {statuses[r.status]} · {time(r.updatedAt)}
                  </span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>

      {hasTools && (
        <section className={styles.toolsFooter} aria-label="本地空间工具">
          <div className={styles.toolsRow}>
            {onOpenFiles && (
              <button type="button" className={styles.toolChip} onClick={onOpenFiles}>
                <FolderOpen size={13} />
                <span>本地文件</span>
              </button>
            )}
            {onOpenCatalog && (
              <button type="button" className={styles.toolChip} onClick={onOpenCatalog}>
                <Layers size={13} />
                <span>内容索引</span>
              </button>
            )}
            {onOpenChanges && (
              <button type="button" className={styles.toolChip} onClick={onOpenChanges}>
                <FileDiff size={13} />
                <span>变更</span>
                {pendingDraftsCount > 0 && (
                  <span
                    className={styles.toolDot}
                    role="status"
                    aria-label={`${pendingDraftsCount} 条待审草稿`}
                  />
                )}
              </button>
            )}
            {onOpenTerminal && (
              <button type="button" className={styles.toolChip} onClick={onOpenTerminal}>
                <Terminal size={13} />
                <span>终端</span>
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
