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
  Mail,
  Search,
  Terminal,
} from "lucide-react";
import { useMemo, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { type AgentController, type AgentFilter, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { useDeliveryHistory } from "./AgentDelivery.js";
import { canRevoke, canVerify, needsAttention, statuses, time } from "./CoreDeliveryReviewParts.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { workDateFormatter } from "./LoomDateFormat.js";
import styles from "./LoomiMattersPanel.module.css";
import { focusPublishedLoomiBriefTurn, publishLoomiPreMeetingBrief } from "./LoomiMemoryEvents.js";
import { isWorkbookPlanOp, openCard, type Product, productName, products, Risk } from "./LoomiProducts.js";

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
export const MATTERS_PAGE_SIZE = 60;

export function collectLoomiMatters(view?: LiteView): LoomiMatterItem[] {
  if (!view) return [];
  const workById = new Map<string, LiteWorkView>();
  for (const w of view.work) {
    workById.set(w.id, w);
  }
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
    const linkedWork = c.workId ? workById.get(c.workId) : undefined;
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
  const { t } = useT();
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
      setErr(formatIpcError(e, t("lc.mat.actionIncomplete")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.deliveryRow}>
      <div className={styles.deliveryTitle}>
        <strong>{label}</strong>
        <small>
          {receipt.status === "accepted" ? t("lc.mat.acceptedVerify") : statuses[receipt.status]} ·{" "}
          {time(receipt.status === "authorized" ? receipt.notBefore : receipt.updatedAt)}
          {receipt.pendingSubject ? t("lc.mat.onlyIfPending", { subject: receipt.pendingSubject }) : ""}
        </small>
        {err && <small role="alert">{err}</small>}
      </div>
      {receipt.readback === "manual" ? (
        <small>{t("lc.mat.verifyManual")}</small>
      ) : (
        needsAttention(receipt) && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act()}>
            {canVerify(receipt.status)
              ? t("lc.mat.verifyResult")
              : receipt.status === "attempting"
                ? t("lc.mat.tryRevoke")
                : t("lc.mat.cancelSchedule")}
          </Button>
        )
      )}
    </div>
  );
}

export function collectLoomiWaitingItems(view?: LiteView): LoomiMatterItem[] {
  if (!view) return [];
  const items: LoomiMatterItem[] = [];
  for (const w of view.work) {
    if (!unfinished(w) || (w.kind !== "awaiting_other" && w.kind !== "standing_watch")) continue;
    items.push({
      key: `waiting:${w.id}`,
      work: w,
      isTodo: false,
      hasAdvice: false,
      deliverables: [],
      updatedAt: w.updatedAt,
    });
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface LoomiMattersPanelProps {
  agent: AgentController;
  refreshSignal: number;
  loomiName?: string;
  active?: boolean;
  pendingDraftsCount?: number;
  onOpenFiles?: () => void;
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
  onOpenChanges,
  onOpenTerminal,
  onOpenGlobalSearch,
}: LoomiMattersPanelProps) {
  const { t } = useT();
  const client = useVeloomClient();
  const { view, filter, setFilter, pending, run } = agent;
  const { records, reload } = useDeliveryHistory(active ? refreshSignal : -1, agent.refresh);
  const allItems = useMemo(() => collectLoomiMatters(view), [view]);
  const waitingItems = useMemo(() => collectLoomiWaitingItems(view), [view]);

  const hasDeliverable = (item: LoomiMatterItem) =>
    Boolean(
      item.deliverables.length || item.card?.facets.tables?.length || item.card?.facets.artifacts?.length
    );
  const counts = {
    all: allItems.length,
    owner_todo: allItems.filter((i) => i.isTodo).length,
    deliverables: allItems.filter(hasDeliverable).length,
    advice: allItems.filter((i) => i.hasAdvice).length,
    awaiting_other: waitingItems.length,
  };

  const activeFilter: AgentFilter =
    filter === "owner_todo" || filter === "deliverables" || filter === "advice" || filter === "awaiting_other"
      ? filter
      : "all";

  const [pagination, setPagination] = useState<{ filter: AgentFilter; count: number }>({
    filter: activeFilter,
    count: MATTERS_PAGE_SIZE,
  });
  const visibleCount = pagination.filter === activeFilter ? pagination.count : MATTERS_PAGE_SIZE;

  const filtered =
    activeFilter === "awaiting_other"
      ? waitingItems
      : allItems.filter((item) => {
          if (activeFilter === "owner_todo") return item.isTodo;
          if (activeFilter === "deliverables") return hasDeliverable(item);
          if (activeFilter === "advice") return item.hasAdvice;
          return true;
        });
  const visibleFiltered = filtered.slice(0, visibleCount);
  const remainingCount = filtered.length - visibleFiltered.length;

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
    return r.kind === "draft" ? t("lc.mat.receiptDraft") : t("lc.mat.receiptFile");
  }

  const hasTools = Boolean(onOpenFiles || onOpenChanges || onOpenTerminal);
  const [publishingBrief, setPublishingBrief] = useState(false);
  const upcomingMeeting = view?.upcomingMeetings?.[0] ?? null;

  async function handlePublishUpcomingBrief() {
    if (!upcomingMeeting || publishingBrief) return;
    setPublishingBrief(true);
    try {
      const res = await publishLoomiPreMeetingBrief(client.loom2.core.lite, {
        domain: upcomingMeeting.domain ?? "work",
        meetingOriginalId: upcomingMeeting.originalId,
      });
      const focused = await focusPublishedLoomiBriefTurn(agent, res);
      if (!focused) await agent.refresh();
    } catch (error) {
      pushFloatingToast(formatIpcError(error, t("error.actionFailed")), { tone: "error" });
    } finally {
      setPublishingBrief(false);
    }
  }

  return (
    <div className={styles.root} style={{ display: active ? "flex" : "none" }}>
      <div className={styles.filterBar} role="toolbar" aria-label={t("lc.mat.filterAria")}>
        <div className={styles.filters}>
          {(
            [
              ["all", t("palette.scopeAll"), counts.all],
              ["owner_todo", t("nav.todo"), counts.owner_todo],
              ["deliverables", t("lc.mat.deliverablesFilter"), counts.deliverables],
              ["advice", t("lc.advice"), counts.advice],
              ["awaiting_other", t("lc.mat.waitingFilter"), counts.awaiting_other],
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
            title={t("lc.mat.globalSearchTip")}
            aria-label={t("lc.mat.fullTextSearch")}
            onClick={onOpenGlobalSearch}
          >
            <Search size={13} />
          </button>
        )}
      </div>

      <div className={styles.scroll}>
        {upcomingMeeting && (
          <section className={styles.deliveryBox} aria-label={t("lt.brief.title")}>
            <div className={styles.deliveryRow}>
              <span className={styles.deliveryTitle}>
                <Calendar size={12} aria-hidden="true" />{" "}
                {t("lt.brief.upcomingBanner", { title: upcomingMeeting.title })}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={publishingBrief}
                onClick={() => void handlePublishUpcomingBrief()}
              >
                {publishingBrief ? t("lt.brief.loading") : t("lt.brief.upcomingAction")}
              </Button>
            </div>
          </section>
        )}

        {attentionReceipts.length > 0 && (
          <section className={styles.deliveryBox} aria-label={t("lc.mat.attentionAria")}>
            {attentionReceipts.map((r) => (
              <DeliveryAlertRow key={r.ticket} receipt={r} label={receiptLabel(r)} onReload={reload} />
            ))}
          </section>
        )}

        {!view ? (
          <div className={styles.emptyState}>{t("lc.mat.loading")}</div>
        ) : filtered.length === 0 ? (
          <div className={styles.emptyState}>
            <strong>
              {activeFilter === "owner_todo"
                ? t("lc.mat.emptyTodo")
                : activeFilter === "deliverables"
                  ? t("lc.mat.emptyDeliverables")
                  : activeFilter === "advice"
                    ? t("lc.mat.emptyAdvice")
                    : activeFilter === "awaiting_other"
                      ? t("lc.mat.emptyWaiting")
                      : t("lc.mat.emptyAll")}
            </strong>
            <span>{t("lc.mat.emptyDesc", { loomiName })}</span>
          </div>
        ) : (
          visibleFiltered.map((item) => {
            const { work, card, deliverables, isTodo, hasAdvice } = item;
            const title = card?.title || work?.title || t("lc.mat.untitled");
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
                      aria-label={t("lc.completeItem", { title })}
                      title={t("lc.markDone")}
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
                          {inProgress ? t("lc.inProgress") : t("nav.todo")}
                        </span>
                      )}
                      {!isTodo && work?.kind === "awaiting_other" && (
                        <span className={styles.tag} data-kind="warn">
                          <span className={styles.statusDot} />
                          {t("lc.mat.awaitingReplyTag")}
                        </span>
                      )}
                      {!isTodo && work?.kind === "standing_watch" && (
                        <span className={styles.tag} data-kind="plan">
                          <span className={styles.statusDot} />
                          {t("lc.mat.watchingTag")}
                        </span>
                      )}
                      {work?.waitingLabel && (
                        <span
                          className={styles.tag}
                          data-kind="warn"
                          title={work.waitingCondition || work.waitingLabel}
                        >
                          <span className={styles.statusDot} />
                          {work.waitingLabel}
                        </span>
                      )}
                      {firstEvent && (
                        <span className={styles.tag} data-kind={firstEvent.conflict ? "warn" : "plan"}>
                          <span className={styles.statusDot} />
                          {firstEvent.conflict ? t("lc.eventConflict") : t("lc.schedule")}
                        </span>
                      )}
                      {tableCount > 0 && (
                        <span className={styles.tag} data-kind="plan">
                          {firstTable
                            ? t("lc.tableRows", { count: firstTable.totalRows ?? firstTable.rows.length })
                            : t("lc.mat.dataTable")}
                        </span>
                      )}
                      {draftCount > 0 && (
                        <span className={styles.tag} data-kind="draft">
                          {`${t("lc.draft")}${draftCount > 1 ? ` ${draftCount}` : ""}`}
                        </span>
                      )}
                      {planCount > 0 && (
                        <span className={styles.tag} data-kind="plan">
                          {`${t("lc.plan")}${planCount > 1 ? ` ${planCount}` : ""}`}
                        </span>
                      )}
                      {hasAdvice && (
                        <span className={styles.tag} data-kind="advice">
                          {optionCount > 0 ? t("lc.chooseOneOf", { count: optionCount }) : t("lc.advice")}
                        </span>
                      )}
                      {domain === "personal" && <span>{t("common.personal")}</span>}
                      {due && <time>{due}</time>}
                      {work?.muted && <BellOff size={12} aria-label={t("lc.mat.mutedAria")} />}
                      <Risk compact risk={risk} />
                    </span>
                  </button>
                  {activeFilter === "awaiting_other" && work && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(pending)}
                      onClick={() =>
                        void run({
                          op: "update",
                          workId: work.id,
                          revision: work.revision,
                          progress: "cancelled",
                        })
                      }
                    >
                      {t("lc.mat.cancelTracking")}
                    </Button>
                  )}
                </div>

                {card && deliverables.length > 0 && (
                  <div className={styles.quickChips}>
                    {deliverables.slice(0, 2).map((p) => {
                      const isDraft = "bodyText" in p;
                      const isSheet = !isDraft && isWorkbookPlanOp(p.intent.op);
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

        {remainingCount > 0 && (
          <div className={styles.deliveryRow}>
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                setPagination((prev) => ({
                  filter: activeFilter,
                  count: (prev.filter === activeFilter ? prev.count : MATTERS_PAGE_SIZE) + MATTERS_PAGE_SIZE,
                }))
              }
            >
              {t("lc.mat.loadMore", { count: remainingCount })}
            </Button>
          </div>
        )}

        {settledReceipts.length > 0 && (
          <details className={styles.historyFold}>
            <summary>{t("lc.mat.recentReceipts", { count: settledReceipts.length })}</summary>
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
        <section className={styles.toolsFooter} aria-label={t("lc.mat.toolsAria")}>
          <div className={styles.toolsRow}>
            {onOpenFiles && (
              <button type="button" className={styles.toolChip} onClick={onOpenFiles}>
                <FolderOpen size={13} />
                <span>{t("lc.mat.localFiles")}</span>
              </button>
            )}
            {onOpenChanges && (
              <button type="button" className={styles.toolChip} onClick={onOpenChanges}>
                <FileDiff size={13} />
                <span>{t("lc.mat.changes")}</span>
                {pendingDraftsCount > 0 && (
                  <span
                    className={styles.toolDot}
                    role="status"
                    aria-label={t("lc.mat.pendingDraftsAria", { count: pendingDraftsCount })}
                  />
                )}
              </button>
            )}
            {onOpenTerminal && (
              <button type="button" className={styles.toolChip} onClick={onOpenTerminal}>
                <Terminal size={13} />
                <span>{t("lc.mat.terminal")}</span>
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
