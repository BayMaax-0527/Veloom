import type { I18nKey } from "@veloom/shared/I18n.js";
import type { LiteCardView, LiteState, LiteTurn } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  Bell,
  BellOff,
  Check,
  ChevronRight,
  Clock3,
  Code2,
  Copy,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Mail,
  Package,
  PencilLine,
} from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { copyRichMarkdownToClipboard } from "./markdown/RichClipboardCopy.js";
import { workDateFormatter } from "./RightAgentWorkEditors.js";
import styles from "./LoomiCards.module.css";
import { LoomiDuePill } from "./LoomiDuePill.js";
import { LoomiMultiBriefCard } from "./LoomiMultiBriefCard.js";
import { outcomeItems, LoomiOutcomeList } from "./LoomiOutcomeList.js";
import {
  isWorkbookPlanOp,
  openCard,
  type Product,
  productName,
  products,
  Workbook,
} from "./LoomiProducts.js";
import { LoomiSupplementCandidates } from "./LoomiSupplementCandidates.js";
import {
  TablePreview,
  LoomiArtifactCard,
  LoomiConfirmCard,
  LoomiDataTableCard,
  LoomiEventCard,
  LoomiMemoryCard,
} from "./LoomiRichCards.js";

const PROGRESS_TEXT_KEYS: Record<LiteState, I18nKey> = {
  open: "lc.pending",
  acknowledged: "lc.acknowledged",
  in_progress: "lc.inProgress",
  done: "lc.done",
  cancelled: "lc.cancelled",
};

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
  const isSheet = !isDraft && isWorkbookPlanOp(product.intent.op);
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
  const singlePlanIsSheet = Boolean(singlePlan && isWorkbookPlanOp(singlePlan.intent.op));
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

  async function copyDraftText(mode: "rich" | "raw" = "rich") {
    if (!singleDraft) return;
    const content = singleDraft.subject
      ? t("lc.card.copySubject", { subject: singleDraft.subject, body: singleDraft.bodyText })
      : singleDraft.bodyText;
    const ok = await copyRichMarkdownToClipboard(content, mode);
    if (ok) {
      pushFloatingToast(mode === "raw" ? t("lc.card.copiedDraftRaw") : t("lc.card.copiedDraft"), {
        tone: "success",
      });
    } else {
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
                    ? singlePlanIsSheet
                      ? styles.toneSheet
                      : styles.toneDoc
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
                singlePlanIsSheet ? (
                  <FileSpreadsheet size={15} />
                ) : (
                  <FileText size={15} />
                )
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
                        {o.recommended && (
                          <span className={`${styles.tag} ${styles.tagSuccess}`}>
                            {t("lc.card.recommended")}
                          </span>
                        )}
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
                  {singlePlan.intent.after !== "" && (
                    <div className={styles.diffAdd}>+ {singlePlan.intent.after}</div>
                  )}
                </div>
              ) : singlePlan.intent.op === "replace_hunks" ? (
                <div className={styles.diffBox}>
                  {singlePlan.intent.hunks.slice(0, 2).map((h, idx) => (
                    <div key={idx}>
                      <div className={styles.diffDel}>− {h.before}</div>
                      {h.after !== "" && <div className={styles.diffAdd}>+ {h.after}</div>}
                    </div>
                  ))}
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
        <LoomiSupplementCandidates card={card} agent={agent} />

        {/* Unified Split Footer */}
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            {singleDraft && (
              <>
                <button type="button" className={styles.btn} onClick={() => void copyDraftText("rich")}>
                  <Copy size={12} />
                  {t("lc.card.copyDraft")}
                </button>
                <button
                  type="button"
                  className={styles.iconBtn}
                  title={t("lc.card.copyRawMarkdown")}
                  aria-label={t("lc.card.copyRawMarkdown")}
                  onClick={() => void copyDraftText("raw")}
                >
                  <Code2 size={13} aria-hidden="true" />
                </button>
              </>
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
    return <LoomiMultiBriefCard cards={cards} agent={agent} turn={turn} onExportBrief={onExportBrief} />;
  return <SingleTurnCard card={cards[0]} agent={agent} reply={turn.text} />;
}
