import type { LiteCardView, LiteTurn, LiteWorkView } from "@veloom/shared/LoomLite";
import {
  Calendar,
  Check,
  ChevronRight,
  Clock3,
  FileDown,
  FileSpreadsheet,
  FileText,
  GitBranch,
  ListChecks,
  Mail,
} from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import styles from "./LoomiCards.module.css";
import { outcomeItems } from "./LoomiOutcomeList.js";
import { isWorkbookPlanOp, openCard, products, Risk } from "./LoomiProducts.js";
import { LoomiSupplementCandidates, supplementCandidatesOf } from "./LoomiSupplementCandidates.js";

type BriefFilter = "all" | "todo" | "deliverables" | "advice";

function cardBriefKind(card: LiteCardView, work?: LiteWorkView) {
  const isTodo = work?.kind === "owner_todo";
  const hasDeliverables = products(card).length > 0 || outcomeItems(card).length > 0;
  const hasAdvice = Boolean(card.facets.advice?.options?.length || card.facets.advice?.summary);
  return { isTodo, hasDeliverables, hasAdvice };
}

export function LoomiMultiBriefCard({
  cards,
  agent,
  turn,
  onExportBrief,
}: {
  cards: LiteCardView[];
  agent: AgentController;
  turn: LiteTurn;
  onExportBrief?: (turn: LiteTurn) => void;
}) {
  const { t } = useT();
  const [filter, setFilter] = useState<BriefFilter>("all");
  const rows = cards.map((card, index) => {
    const work = agent.view?.work.find((w) => w.id === card.workId);
    const kinds = cardBriefKind(card, work);
    return { card, work, index, ...kinds };
  });

  const counts = {
    all: rows.length,
    todo: rows.filter((r) => r.isTodo).length,
    deliverables: rows.filter((r) => r.hasDeliverables).length,
    advice: rows.filter((r) => r.hasAdvice).length,
  };
  const showFilters =
    rows.length >= 3 && [counts.todo, counts.deliverables, counts.advice].filter((n) => n > 0).length >= 2;
  const visibleRows = rows.filter((r) => {
    if (filter === "todo") return r.isTodo;
    if (filter === "deliverables") return r.hasDeliverables;
    if (filter === "advice") return r.hasAdvice;
    return true;
  });

  return (
    <section
      className={`${styles.card} ${styles.cardWide}`}
      aria-label={t("lc.card.summaryAria", { count: cards.length })}
    >
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneDecide}`}>
          <ListChecks size={15} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{t("lc.card.briefTitle", { count: cards.length })}</span>
          <div className={styles.metaRow}>
            <span>{t("lc.card.briefSub")}</span>
          </div>
        </div>
      </div>

      {showFilters && (
        <div className={styles.filterBar} role="toolbar" aria-label={t("lc.card.briefFilterAria")}>
          {(
            [
              ["all", t("palette.scopeAll"), counts.all],
              ["todo", t("nav.todo"), counts.todo],
              ["deliverables", t("lc.card.draftsAndTables"), counts.deliverables],
              ["advice", t("lc.advice"), counts.advice],
            ] as const
          )
            .filter(([id, , n]) => id === "all" || n > 0)
            .map(([id, label, n]) => (
              <button
                key={id}
                type="button"
                className={styles.filterPill}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label} {n}
              </button>
            ))}
        </div>
      )}

      <div className={styles.sublist}>
        {visibleRows.map(({ card, work, index, isTodo }) => {
          const done = work ? !unfinished(work) : false;
          const allProducts = products(card);
          const firstDraft = card.facets.replyDrafts?.[0];
          const firstEvent = card.facets.events?.[0];
          const firstPlan = card.facets.filePlans?.[0];
          const firstPlanIsSheet = Boolean(firstPlan && isWorkbookPlanOp(firstPlan.intent.op));
          const supplementCount = supplementCandidatesOf(card).length;
          const optionCount = card.facets.advice?.options?.length ?? 0;
          const isWaiting = work?.kind === "awaiting_other";
          const isPureTodo =
            isTodo && Boolean(work) && allProducts.length === 0 && optionCount === 0 && !firstEvent;
          const due = card.dueLabel || work?.dueLabel;
          const subSummary =
            card.preparedSummary && card.preparedSummary !== card.title ? card.preparedSummary : "";
          const risk = card.facets.sensitive || work?.sensitive;
          return (
            <div key={card.id} className={`${styles.subitem}${done ? ` ${styles.subitemDone}` : ""}`}>
              {isPureTodo && work ? (
                <button
                  type="button"
                  className={`${styles.check}${done ? ` ${styles.checkChecked}` : ""}`}
                  aria-label={
                    done
                      ? t("lc.reopenItem", { title: card.title })
                      : t("lc.completeItem", { title: card.title })
                  }
                  disabled={!!agent.pending}
                  onClick={() =>
                    void agent.run({
                      op: "update",
                      workId: work.id,
                      revision: work.revision,
                      progress: done ? "open" : "done",
                    })
                  }
                >
                  <Check size={11} strokeWidth={2.6} />
                </button>
              ) : (
                <span
                  className={`${styles.subIcon} ${
                    firstDraft
                      ? styles.subIconComm
                      : firstPlan
                        ? firstPlanIsSheet
                          ? styles.subIconSheet
                          : styles.subIconDoc
                        : firstEvent || isWaiting
                          ? styles.subIconEvent
                          : optionCount > 0
                            ? styles.subIconDecide
                            : styles.subIconDoc
                  }`}
                >
                  {firstDraft ? (
                    <Mail size={13} />
                  ) : firstPlan ? (
                    firstPlanIsSheet ? (
                      <FileSpreadsheet size={13} />
                    ) : (
                      <FileText size={13} />
                    )
                  ) : firstEvent ? (
                    <Calendar size={13} />
                  ) : isWaiting ? (
                    <Clock3 size={13} />
                  ) : optionCount > 0 ? (
                    <GitBranch size={13} />
                  ) : (
                    <FileText size={13} />
                  )}
                </span>
              )}
              <button
                type="button"
                className={styles.subMain}
                aria-pressed={agent.card?.id === card.id}
                onClick={() => openCard(agent, card)}
              >
                <span className={styles.subTitle}>
                  <span className={styles.subIndex}>{index + 1}. </span>
                  {card.title}
                </span>
                {(due || subSummary || risk || allProducts.length > 0 || supplementCount > 0) && (
                  <span className={styles.subMeta}>
                    {due && <time>{due}</time>}
                    {subSummary && <span>{subSummary}</span>}
                    {allProducts.length > 0 && (
                      <span>{t("lc.materialsCount", { count: allProducts.length })}</span>
                    )}
                    {supplementCount > 0 && (
                      <span className={`${styles.tag} ${styles.tagWarn}`}>
                        {t("lc.supplement.pendingCount", { count: supplementCount })}
                      </span>
                    )}
                    <Risk compact risk={risk} />
                  </span>
                )}
              </button>
              {done ? (
                <span className={`${styles.tag} ${styles.tagSuccess}`}>{t("lc.done")}</span>
              ) : firstDraft ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
                  onClick={() => openCard(agent, card, firstDraft.id)}
                >
                  {t("lc.check")}
                </button>
              ) : firstPlan ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
                  onClick={() => openCard(agent, card, firstPlan.id)}
                >
                  {t("lc.check")}
                </button>
              ) : firstEvent?.conflict ? (
                <span className={`${styles.tag} ${styles.tagWarn}`}>{t("lc.card.conflict")}</span>
              ) : optionCount > 0 ? (
                <span className={`${styles.tag} ${styles.tagPurple}`}>
                  {t("lc.chooseOneOf", { count: optionCount })}
                </span>
              ) : isWaiting ? (
                <span className={`${styles.tag} ${styles.tagWarn}`}>{t("lc.card.tracking")}</span>
              ) : due ? (
                <span className={`${styles.tag} ${styles.tagAccent}`}>{due}</span>
              ) : (
                <ChevronRight size={14} className={styles.subChevron} />
              )}
            </div>
          );
        })}
      </div>

      {visibleRows.map(({ card }) =>
        supplementCandidatesOf(card).length > 0 ? (
          <LoomiSupplementCandidates key={`supp:${card.id}`} card={card} agent={agent} />
        ) : null
      )}

      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <span className={styles.footHint}>{t("lc.card.briefFootHint")}</span>
        </div>
        <div className={styles.footRight}>
          {onExportBrief && (
            <button type="button" className={styles.btn} onClick={() => onExportBrief(turn)}>
              <FileDown size={13} />
              {t("export.brief")}
            </button>
          )}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnAccent}`}
            onClick={() => {
              agent.focus();
              agent.setBrief({ id: turn.id, cardIds: cards.map((c) => c.id) });
              agent.setMode("chat");
              document.getElementById("agent-input")?.focus();
            }}
          >
            {t("lc.arrangeTogether", { count: cards.length })}
          </button>
        </div>
      </div>
    </section>
  );
}
