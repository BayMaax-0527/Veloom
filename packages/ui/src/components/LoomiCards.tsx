import type { I18nKey } from "@veloom/shared/I18n.js";
import type { LiteCardView, LiteState, LiteTurn, LiteWorkView } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  Bell,
  BellOff,
  Calendar,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  FileDown,
  FileSpreadsheet,
  FileText,
  GitBranch,
  ListChecks,
  Mail,
  Package,
  PencilLine,
} from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { workDateFormatter } from "./RightAgentWorkEditors.js";
import styles from "./LoomiCards.module.css";
import { LoomiDuePill } from "./LoomiDuePill.js";
import { outcomeItems, LoomiOutcomeList } from "./LoomiOutcomeList.js";
import { openCard, type Product, productName, products, Risk, Workbook } from "./LoomiProducts.js";
import {
  TablePreview,
  LoomiArtifactCard,
  LoomiConfirmCard,
  LoomiDataTableCard,
  LoomiEventCard,
  LoomiMemoryCard,
} from "./LoomiRichCards.js";

type BriefFilter = "all" | "todo" | "deliverables" | "advice";

const PROGRESS_TEXT_KEYS: Record<LiteState, I18nKey> = {
  open: "lc.pending",
  acknowledged: "lc.acknowledged",
  in_progress: "lc.inProgress",
  done: "lc.done",
  cancelled: "lc.cancelled",
};

function cardBriefKind(card: LiteCardView, work?: LiteWorkView) {
  const isTodo = work?.kind === "owner_todo";
  const hasDeliverables = products(card).length > 0 || outcomeItems(card).length > 0;
  const hasAdvice = Boolean(card.facets.advice?.options?.length || card.facets.advice?.summary);
  return { isTodo, hasDeliverables, hasAdvice };
}

function MultiBriefCard({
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
                        ? styles.subIconSheet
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
                    <FileSpreadsheet size={13} />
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
                {(due || subSummary || risk || allProducts.length > 0) && (
                  <span className={styles.subMeta}>
                    {due && <time>{due}</time>}
                    {subSummary && <span>{subSummary}</span>}
                    {allProducts.length > 0 && (
                      <span>{t("lc.materialsCount", { count: allProducts.length })}</span>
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

function DeliverableSubRow({
  card,
  product,
  agent,
}: {
  card: LiteCardView;
  product: Product;
  agent: AgentController;
}) {
  const { t } = useT();
  const isDraft = "bodyText" in product;
  const isSheet = !isDraft && product.intent.op === "move_detail";
  const title = productName(card, product);
  return (
    <div className={styles.subitem}>
      <span
        className={`${styles.subIcon} ${
          isDraft ? styles.subIconComm : isSheet ? styles.subIconSheet : styles.subIconDoc
        }`}
      >
        {isDraft ? <Mail size={13} /> : isSheet ? <FileSpreadsheet size={13} /> : <FileText size={13} />}
      </span>
      <button
        type="button"
        className={styles.subMain}
        aria-pressed={agent.card?.id === card.id && agent.selection?.productId === product.id}
        onClick={() => openCard(agent, card, product.id)}
      >
        <span className={styles.subTitle}>{title}</span>
        <span className={styles.subMeta}>
          {isDraft ? (
            <>
              <span>{product.channel === "plugin" ? t("lc.msgDraft") : t("lc.mailDraft")}</span>
              {product.recipient && <bdi>{product.recipient}</bdi>}
            </>
          ) : (
            <span>{product.verified ? t("lc.verified") : t("lc.card.fileRevPreview")}</span>
          )}
        </span>
      </button>
      <button
        type="button"
        className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
        onClick={() => openCard(agent, card, product.id)}
      >
        {isDraft ? t("lc.review") : t("lc.check")}
      </button>
    </div>
  );
}

function SingleTurnCard({
  card,
  agent,
  reply,
}: {
  card: LiteCardView;
  agent: AgentController;
  reply: string;
}) {
  const { t } = useT();
  const allProducts = products(card);
  const count = allProducts.length;
  const { advice, sensitive, chosenOptionId, tables, events, artifacts, confirm } = card.facets;
  const current = card.state === "open" || card.state === "prepared";
  const memoryOnly = !!card.facets.memoryInspect && !card.workId;
  const work = card.state === "superseded" ? undefined : agent.view?.work.find((w) => w.id === card.workId);
  const isTodo = work?.kind === "owner_todo";
  const isWaiting = work?.kind === "awaiting_other";
  const isInProgress = work?.progress === "in_progress";
  const done = work?.progress === "done";
  const cancelled = work?.progress === "cancelled";
  const due = card.dueLabel || work?.dueLabel || (work?.dueAt ? workDateFormatter.format(work.dueAt) : "");
  const risk = sensitive || work?.sensitive;

  const updateWork = (patch: { progress?: LiteState; muted?: boolean; dueAt?: number | null }) => {
    if (!work) return;
    void agent.run({ op: "update", workId: work.id, revision: work.revision, ...patch });
  };

  // Pure memory inspection card
  if (
    memoryOnly &&
    !count &&
    !advice?.options?.length &&
    !tables?.length &&
    !events?.length &&
    !artifacts?.length &&
    !confirm
  ) {
    return <LoomiMemoryCard card={card} facts={card.facts} agent={agent} />;
  }

  // Dedicated rich facet cards alongside or standalone
  const richCount = outcomeItems(card).length;
  const combined = Boolean(card.facets.execution && (richCount || confirm));
  const richBlocks = !combined && (
    <>
      {confirm && <LoomiConfirmCard confirm={confirm} card={card} agent={agent} />}
      {events?.map((ev) => (
        <LoomiEventCard key={ev.id} event={ev} card={card} agent={agent} />
      ))}
      {tables?.map((tbl) => (
        <LoomiDataTableCard key={tbl.id} table={tbl} card={card} agent={agent} />
      ))}
      {artifacts?.map((art) => (
        <LoomiArtifactCard key={art.id} artifact={art} card={card} agent={agent} />
      ))}
    </>
  );

  // If this card ONLY exists to host dedicated rich facets with no work/advice/deliverables, return them directly
  const hasCoreSection = Boolean(
    combined ||
      work ||
      count > 0 ||
      advice?.options?.length ||
      advice?.summary ||
      (!confirm && !events?.length && !tables?.length && !artifacts?.length)
  );
  if (!hasCoreSection) return richBlocks;

  const firstDraft = card.facets.replyDrafts?.[0];
  const shownProducts =
    count <= 2
      ? allProducts
      : [allProducts[0], firstDraft && firstDraft !== allProducts[0] ? firstDraft : allProducts[1]];
  const singleProduct = count === 1 && !combined ? allProducts[0] : undefined;
  const singleDraft = singleProduct && "bodyText" in singleProduct ? singleProduct : undefined;
  const singlePlan = singleProduct && !("bodyText" in singleProduct) ? singleProduct : undefined;
  const hasOptions = Boolean(advice?.options?.length);
  const isPureTodo = isTodo && Boolean(work) && count === 0 && !hasOptions && !combined;
  const verifiedPlanCount = (card.facets.filePlans ?? []).filter((p) => p.verified).length;
  const draftCount = card.facets.replyDrafts?.length ?? 0;
  const summaryText =
    advice?.summary ||
    (card.preparedSummary &&
    card.preparedSummary !== card.title &&
    !reply.trim().startsWith(card.preparedSummary.trim())
      ? card.preparedSummary
      : "") ||
    (work?.note && work.note !== card.title ? work.note : "");

  const statusLabel =
    work && card.state !== "superseded"
      ? t(PROGRESS_TEXT_KEYS[work.progress])
      : !current
        ? card.state === "superseded"
          ? t("lc.historicalVersion")
          : t("lc.handled")
        : card.statusBadge || t("lc.pending");
  const statusTagCls = done
    ? styles.tagSuccess
    : cancelled || !current
      ? ""
      : isWaiting || isInProgress
        ? styles.tagWarn
        : hasOptions && !singleDraft && !singlePlan
          ? styles.tagPurple
          : singlePlan?.verified
            ? styles.tagSuccess
            : styles.tagAccent;

  async function copyDraftText() {
    if (!singleDraft) return;
    const content = singleDraft.subject
      ? t("lc.card.copySubject", { subject: singleDraft.subject, body: singleDraft.bodyText })
      : singleDraft.bodyText;
    try {
      await navigator.clipboard.writeText(content);
      pushFloatingToast(t("lc.card.copiedDraft"), { tone: "success" });
    } catch {
      pushFloatingToast(t("lc.copyFailed"), { tone: "error" });
    }
  }

  return (
    <>
      <section
        className={[
          styles.card,
          count > 1 || combined ? styles.cardWide : "",
          done ? styles.cardDone : "",
          cancelled ? styles.cardCancelled : "",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-label={card.title}
      >
        <div className={styles.head}>
          {isPureTodo && work ? (
            <button
              type="button"
              className={`${styles.check}${done ? ` ${styles.checkChecked}` : ""}`}
              aria-label={
                done ? t("lc.reopenItem", { title: card.title }) : t("lc.completeItem", { title: card.title })
              }
              disabled={!!agent.pending}
              onClick={() => updateWork({ progress: done ? "open" : "done" })}
            >
              <Check size={12} strokeWidth={2.6} />
            </button>
          ) : (
            <span
              className={`${styles.icon} ${
                singleDraft
                  ? styles.toneComm
                  : singlePlan
                    ? styles.toneSheet
                    : count > 1
                      ? styles.toneAction
                      : hasOptions
                        ? styles.toneDecide
                        : isWaiting
                          ? styles.toneEvent
                          : styles.toneDoc
              }`}
            >
              {singleDraft ? (
                <Mail size={15} />
              ) : singlePlan ? (
                <FileSpreadsheet size={15} />
              ) : count > 1 ? (
                <Package size={15} />
              ) : hasOptions ? (
                <GitBranch size={15} />
              ) : isWaiting ? (
                <Clock3 size={15} />
              ) : (
                <FileText size={15} />
              )}
            </span>
          )}

          <div className={styles.headMain}>
            <button
              type="button"
              className={styles.titleBtn}
              onClick={() => openCard(agent, card, singleProduct?.id, memoryOnly)}
            >
              <span className={styles.title}>{card.title}</span>
              <ChevronRight size={13} />
            </button>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${statusTagCls}`}>
                <span className={styles.statusDot} />
                {statusLabel}
              </span>
              {singleDraft && (
                <span className={styles.tag}>
                  {singleDraft.channel === "plugin" ? t("lc.msgDraft") : t("lc.mailDraft")}
                </span>
              )}
              {singlePlan && (
                <span className={`${styles.tag} ${singlePlan.verified ? styles.tagSuccess : styles.tagWarn}`}>
                  {singlePlan.verified ? t("lc.verified") : t("lc.pendingVerify")}
                </span>
              )}
              {count > 1 && verifiedPlanCount > 0 && (
                <span className={`${styles.tag} ${styles.tagSuccess}`}>
                  <span className={styles.statusDot} />
                  {t("lc.card.verifiedCount", { count: verifiedPlanCount })}
                </span>
              )}
              {count > 1 && draftCount > 0 && (
                <span className={`${styles.tag} ${styles.tagWarn}`}>
                  {t("lc.card.draftsToReview", { count: draftCount })}
                </span>
              )}
              {count > 1 && verifiedPlanCount === 0 && draftCount === 0 && (
                <span className={`${styles.tag} ${styles.tagAccent}`}>
                  {t("lc.materialsCount", { count })}
                </span>
              )}
              {work && unfinished(work) ? (
                <LoomiDuePill
                  dueLabel={due}
                  hasDue={Boolean(work.dueAt || due)}
                  disabled={!!agent.pending}
                  onSelect={(at) => updateWork({ dueAt: at })}
                  onClear={work.dueAt != null ? () => updateWork({ dueAt: null }) : undefined}
                />
              ) : (
                due && <time>{due}</time>
              )}
              <span>{card.domain === "personal" ? t("common.personal") : t("common.work")}</span>
            </div>
          </div>

          {work && unfinished(work) && (
            <div className={styles.headTools}>
              <button
                type="button"
                className={`${styles.iconBtn}${work.muted ? ` ${styles.iconBtnMuted}` : ""}`}
                aria-label={work.muted ? t("lc.card.unmuteReminder") : t("lc.card.muteReminder")}
                aria-pressed={work.muted}
                title={work.muted ? t("lc.card.mutedTitle") : t("lc.card.muteReminder")}
                disabled={!!agent.pending}
                onClick={() => updateWork({ muted: !work.muted })}
              >
                {work.muted ? <BellOff size={14} /> : <Bell size={14} />}
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t("lc.card.openInRightAria", { title: card.title })}
                title={t("lc.card.openInRightTitle")}
                onClick={() => openCard(agent, card)}
              >
                <PencilLine size={14} />
              </button>
            </div>
          )}
        </div>

        {/* Body: Summary / Proposal Options / Single Draft / Single Patch / Risk */}
        {(summaryText || advice?.options?.length || singleDraft || singlePlan || risk) && (
          <div className={`${styles.body}${isPureTodo ? ` ${styles.bodyIndented}` : ""}`}>
            {summaryText && !singleDraft && <div className={styles.summary2L}>{summaryText}</div>}

            {current &&
              (card.workId || card.facets.execution) &&
              advice?.options &&
              advice.options.length > 0 && (
                <div className={styles.options} role="group" aria-label={t("lc.card.optionsAria")}>
                  {advice.options.map((o) => {
                    const selected = chosenOptionId === o.id;
                    return (
                      <button
                        key={o.id}
                        type="button"
                        aria-pressed={selected}
                        className={styles.option}
                        disabled={!!agent.pending || selected}
                        title={t("lc.card.optionTip")}
                        onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
                      >
                        <span className={styles.radioDot} aria-hidden="true" />
                        <span className={styles.optionTitle}>{o.title}</span>
                        {selected && <span className={styles.optionBadge}>{t("lc.card.selected")}</span>}
                      </button>
                    );
                  })}
                </div>
              )}

            {singleDraft && (
              <>
                <dl className={styles.kvBox}>
                  {singleDraft.recipient && (
                    <>
                      <dt>{t("lc.card.recipient")}</dt>
                      <dd>
                        <bdi>{singleDraft.recipient}</bdi>
                      </dd>
                    </>
                  )}
                  <dt>{t("lc.card.subject")}</dt>
                  <dd>
                    <button
                      type="button"
                      className={styles.titleBtn}
                      onClick={() => openCard(agent, card, singleDraft.id)}
                    >
                      {productName(card, singleDraft)}
                    </button>
                  </dd>
                  {singleDraft.cc && singleDraft.cc.length > 0 && (
                    <>
                      <dt>{t("lc.card.cc")}</dt>
                      <dd>
                        <bdi dir="ltr">{singleDraft.cc.join(t("lc.listSep"))}</bdi>
                      </dd>
                    </>
                  )}
                  {singleDraft.attachmentRefs && singleDraft.attachmentRefs.length > 0 && (
                    <>
                      <dt>{t("lc.card.attachments")}</dt>
                      <dd>{t("lc.card.spaceFilesCount", { count: singleDraft.attachmentRefs.length })}</dd>
                    </>
                  )}
                </dl>
                {singleDraft.bodyText && (
                  <div className={`${styles.mailExcerpt} ${styles.summary2L}`}>{singleDraft.bodyText}</div>
                )}
              </>
            )}

            {singlePlan &&
              (singlePlan.verified && singlePlan.workbook ? (
                <div className={styles.sheetProof}>
                  <Workbook plan={singlePlan} compact />
                </div>
              ) : singlePlan.intent.op === "replace_text" ? (
                <div className={styles.diffBox}>
                  <div className={styles.diffDel}>− {singlePlan.intent.before}</div>
                  <div className={styles.diffAdd}>+ {singlePlan.intent.after}</div>
                </div>
              ) : null)}

            {risk && (
              <div className={styles.riskBar} role="note">
                <AlertTriangle size={13} />
                <span>{t("lc.card.sensitiveRisk", { risk })}</span>
              </div>
            )}
          </div>
        )}

        {combined && tables?.[0] && (
          <div className={styles.body}>
            <TablePreview table={tables[0]} openFull={() => openCard(agent, card, tables[0].id)} />
          </div>
        )}
        {combined && <LoomiOutcomeList agent={agent} card={card} />}
        {(count > 1 || (combined && count > 0)) && (
          <div className={styles.sublist}>
            {shownProducts.map((product) => (
              <DeliverableSubRow key={product.id} card={card} product={product} agent={agent} />
            ))}
          </div>
        )}

        {/* Unified Split Footer */}
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            {singleDraft && (
              <button type="button" className={styles.btn} onClick={() => void copyDraftText()}>
                <Copy size={12} />
                {t("lc.card.copyDraft")}
              </button>
            )}
            {work && unfinished(work) && !singleDraft && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: "cancelled" })}
              >
                {t("lc.card.cancelWork")}
              </button>
            )}
            {count > 2 && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => openCard(agent, card)}
              >
                {t("lc.card.viewAllCount", { count })}
              </button>
            )}
          </div>
          <div className={styles.footRight}>
            <button type="button" className={styles.btn} onClick={() => openCard(agent, card)}>
              {t("lc.card.detailsAndBasis")}
              <ChevronRight size={13} />
            </button>
            {singleDraft ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => openCard(agent, card, singleDraft.id)}
              >
                {t("lc.card.reviewDraft")}
              </button>
            ) : singlePlan ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => openCard(agent, card, singlePlan.id)}
              >
                {t("lc.card.checkChanges")}
              </button>
            ) : count === 0 && isTodo && work ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSoft}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: done ? "open" : "done" })}
              >
                {done ? t("lc.reopen") : t("lc.markDone")}
              </button>
            ) : count === 0 && isWaiting && work ? (
              <button
                type="button"
                className={`${styles.btn} ${done ? styles.btnSoft : styles.btnPrimary}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: done ? "open" : "done" })}
              >
                {done ? t("lc.reopen") : t("lc.card.receivedDone")}
              </button>
            ) : null}
          </div>
        </div>
      </section>
      {richBlocks}
    </>
  );
}

export function LoomiTurnCards({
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
  if (!cards.length) return null;
  if (cards.length > 1)
    return <MultiBriefCard cards={cards} agent={agent} turn={turn} onExportBrief={onExportBrief} />;
  return <SingleTurnCard card={cards[0]} agent={agent} reply={turn.text} />;
}
