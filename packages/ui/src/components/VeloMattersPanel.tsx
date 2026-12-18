import type { DeliveryReceipt } from "@veloom/shared/LoomDelivery";
import type { LiteCardView, LiteView, LiteWorkView } from "@veloom/shared/LoomLite";
import { BellOff, Check, ChevronRight, FileDiff, FolderOpen, Layers, Search, Terminal } from "lucide-react";
import { useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { type AgentController, type AgentFilter, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { useDeliveryHistory } from "./AgentDelivery.js";
import { canRevoke, canVerify, needsAttention, statuses, time } from "./CoreDeliveryReviewParts.js";
import { workDateFormatter } from "./RightAgentWorkEditors.js";
import styles from "./VeloMattersPanel.module.css";
import { openCard, type Product, ProductIcon, productName, products, Risk } from "./VeloProducts.js";

export interface VeloMatterItem {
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
 * Velo's internal tracking (standing_watch & passive awaiting_other without deliverables/decisions) stays hidden.
 */
export function collectVeloMatters(view?: LiteView): VeloMatterItem[] {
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

  const items: VeloMatterItem[] = [];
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
    if (c.facets.memoryInspect && !c.workId) continue;

    const deliverables = products(c);
    const advice = hasCardAdvice(c);
    // Passive awaiting_other without drafts, file plans, or advice stays in Velo's background memory
    if (!deliverables.length && !advice) continue;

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
      {needsAttention(receipt) && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act()}>
          {canVerify(receipt.status) ? "核对结果" : receipt.status === "attempting" ? "尝试撤销" : "撤销预约"}
        </Button>
      )}
    </div>
  );
}

export interface VeloMattersPanelProps {
  agent: AgentController;
  refreshSignal: number;
  active?: boolean;
  pendingDraftsCount?: number;
  onOpenFiles?: () => void;
  onOpenCatalog?: () => void;
  onOpenChanges?: () => void;
  onOpenTerminal?: () => void;
  onOpenGlobalSearch?: () => void;
}

export function VeloMattersPanel({
  agent,
  refreshSignal,
  active = true,
  pendingDraftsCount = 0,
  onOpenFiles,
  onOpenCatalog,
  onOpenChanges,
  onOpenTerminal,
  onOpenGlobalSearch,
}: VeloMattersPanelProps) {
  const { view, filter, setFilter, pending, run } = agent;
  const { records, reload } = useDeliveryHistory(active ? refreshSignal : -1, agent.refresh);
  const allItems = collectVeloMatters(view);

  const counts = {
    all: allItems.length,
    owner_todo: allItems.filter((i) => i.isTodo).length,
    deliverables: allItems.filter((i) => i.deliverables.length > 0).length,
    advice: allItems.filter((i) => i.hasAdvice).length,
  };

  const activeFilter: AgentFilter =
    filter === "owner_todo" || filter === "deliverables" || filter === "advice" ? filter : "all";

  const filtered = allItems.filter((item) => {
    if (activeFilter === "owner_todo") return item.isTodo;
    if (activeFilter === "deliverables") return item.deliverables.length > 0;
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
            <span>Velo 自己的后台跟进不会打扰这里，有需要你拍板的草稿、方案或待办时会自动生成事项卡。</span>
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
            const optionCount = card?.facets.advice?.options?.length ?? 0;

            return (
              <article key={item.key} className={styles.card}>
                <div className={styles.cardHead}>
                  {isTodo && work && (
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
                      <Check size={11} strokeWidth={2.4} />
                    </button>
                  )}

                  <button
                    type="button"
                    className={styles.mainBtn}
                    onClick={() => {
                      if (card) openCard(agent, card);
                      else if (work) agent.focusWork(work.id);
                    }}
                  >
                    <span className={styles.titleLine}>
                      <span className={styles.titleText}>{title}</span>
                      <ChevronRight size={14} className={styles.chevron} />
                    </span>

                    <span className={styles.tags}>
                      {isTodo && (
                        <span className={styles.tag} data-kind="todo">
                          待办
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
                          {optionCount > 0 ? `建议 · ${optionCount} 选 1` : "建议"}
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
                  <div className={styles.deliverables}>
                    {deliverables.slice(0, 2).map((p) => {
                      const isDraft = "bodyText" in p;
                      const label = productName(card, p);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={styles.productBtn}
                          onClick={() => openCard(agent, card, p.id)}
                        >
                          <ProductIcon product={p} />
                          <span className={styles.productTitle}>
                            {isDraft && p.recipient ? `${p.recipient} · ` : ""}
                            {label}
                          </span>
                          <span className={styles.productMeta}>
                            {isDraft ? "审阅草稿" : p.verified ? "预览方案" : "待核验"}
                          </span>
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
        </section>
      )}
    </div>
  );
}
