import type { SearchLocation } from "@veloom/shared";
import type { I18nKey } from "@veloom/shared/I18n.js";
import type { LiteCardView, LiteState } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  ChevronLeft,
  Clock3,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitBranch,
  Mail,
  Maximize,
  Minimize,
  PanelRight,
  PencilLine,
} from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { Popover } from "../primitives/Popover.js";
import { useDeliveryHistory } from "./AgentDelivery.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./ProactiveAgentView.module.css";
import { ArtifactInspector, EventInspector, TableInspector } from "./RightAgentRichInspector.js";
import { DeliverableCard } from "./RightAgentWorkCards.js";
import {
  InlineWorkEditor,
  ProductEditDialog,
  workDateFormatter as date,
  type WorkProduct as Product,
  type WorkProductEdit as ProductEdit,
} from "./RightAgentWorkEditors.js";
import { RightAgentWorkEvidence } from "./RightAgentWorkEvidence.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./LoomiCards.module.css";
import { LoomiDismissActionButton } from "./LoomiDismissFeedback.js";
import { LoomiDuePill } from "./LoomiDuePill.js";
import { LoomiOutcomeList, VersionLinks } from "./LoomiOutcomeList.js";
import { isWorkbookPlanOp, products } from "./LoomiProducts.js";
import { LoomiSupplementCandidates } from "./LoomiSupplementCandidates.js";

const progressKeys: Record<LiteState, I18nKey> = {
  open: "dr.work.stateOpen",
  acknowledged: "dr.work.stateAck",
  in_progress: "dr.work.stateInProgress",
  done: "dr.work.stateDone",
  cancelled: "dr.work.stateCancelled",
};

interface Props {
  agent: AgentController;
  refreshSignal: number;
  fullscreen?: boolean;
  onToggle?(): void;
  onShowWorkbench?(): void;
  onClose?(): void;
  project?: { id: string; path: string } | null;
  loomiName?: string;
  onOpenFile?(filePath: string, location?: SearchLocation): void;
  onRevealFile?(filePath: string): void;
}

function Advice({
  card,
  agent,
  onChosen,
}: {
  card: LiteCardView;
  agent: AgentController;
  onChosen?: () => void;
}) {
  const { t } = useT();
  const { advice, chosenOptionId } = card.facets;
  const available = card.state === "open" || card.state === "prepared";
  if (!advice) return null;
  return (
    <>
      {advice.summary && <MarkdownView passive content={advice.summary} />}
      {advice.options && advice.options.length > 0 && (
        <div className={cardStyles.options} role="group" aria-label={t("dr.work.adviceOptionsAria")}>
          {advice.options.map((o) => {
            const selected = o.id === chosenOptionId;
            return (
              <button
                type="button"
                key={o.id}
                className={cardStyles.option}
                aria-pressed={selected}
                disabled={!!agent.pending || !available || selected}
                onClick={async () => {
                  const ok = await agent.run({ op: "choose", cardId: card.id, optionId: o.id });
                  if (ok) onChosen?.();
                }}
              >
                <span className={cardStyles.radioDot} aria-hidden="true" />
                <span className={styles.adviceOptionBody}>
                  <span className={styles.adviceOptionHead}>
                    <span className={cardStyles.optionTitle}>{o.title}</span>
                    {o.recommended && (
                      <span className={`${cardStyles.tag} ${cardStyles.tagSuccess}`}>
                        {t("lc.card.recommended")}
                      </span>
                    )}
                  </span>
                  {o.pros && (
                    <span className={`${styles.adviceOptionDetail} ${styles.advicePros}`}>
                      {t("dr.work.optionPros", { text: o.pros })}
                    </span>
                  )}
                  {o.risk && (
                    <span className={`${styles.adviceOptionDetail} ${styles.adviceRisk}`}>
                      {t("dr.work.optionRisk", { text: o.risk })}
                    </span>
                  )}
                </span>
                {selected ? (
                  <Check size={15} aria-label={t("dr.work.chosen")} className={cardStyles.optionBadge} />
                ) : (
                  <small className={cardStyles.footHint}>{t("dr.work.choose")}</small>
                )}
              </button>
            );
          })}
        </div>
      )}
      {!!advice.options?.length && available && (
        <small className={styles.meta}>{t("dr.work.chooseHint")}</small>
      )}
      {!!advice.steps?.length && (
        <ol className={insp.stepsList}>
          {advice.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
      {!!advice.unknowns?.length && (
        <div className={styles.adviceUnknowns}>
          <div className={styles.adviceUnknownsTitle}>{t("dr.work.adviceUnknowns")}</div>
          <ul className={styles.adviceUnknownsList}>
            {advice.unknowns.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/**
 * Shared delivery history host mounted only when a card actually carries deliverables,
 * ensuring deliveryList() is fetched at most once across Overview and Focused views.
 */
function OrchestratedDeliverables({
  agent,
  card,
  allProducts,
  focusedProduct,
  refreshSignal,
  editProduct,
  syncTick,
  stale,
}: {
  agent: AgentController;
  card: LiteCardView;
  allProducts: Product[];
  focusedProduct?: Product;
  refreshSignal: number;
  editProduct: (e: ProductEdit) => void;
  syncTick: number;
  stale: boolean;
}) {
  const { t } = useT();
  const history = useDeliveryHistory(refreshSignal, agent.refresh, card.id);
  const draftTotal = allProducts.filter((p) => "bodyText" in p).length;
  const fileTotal = allProducts.length - draftTotal;

  let draftTabIdx = 0;
  let fileTabIdx = 0;
  const tabMeta = allProducts.map((p) => {
    const isDraft = "bodyText" in p;
    const label = isDraft
      ? draftTotal === 1
        ? t("dr.replyDraft")
        : t("dr.work.draftTabN", { n: ++draftTabIdx })
      : fileTotal === 1
        ? t("dr.work.fileChangeTab")
        : t("dr.work.fileTabN", { n: ++fileTabIdx });
    const orderLabel = isDraft
      ? draftTotal === 1
        ? p.channel === "plugin"
          ? t("dr.messageDraft")
          : t("dr.replyDraft")
        : t("dr.work.replyDraftN", { n: draftTabIdx })
      : undefined;
    return { product: p, isDraft, label, orderLabel };
  });

  const showDeckTabs = allProducts.length <= 3;

  const deckBar = (
    <div className={insp.deckBar}>
      <span className={insp.deckLabel}>
        {focusedProduct ? t("dr.work.focusedCard") : t("dr.work.deckCount", { count: allProducts.length })}
      </span>
      {showDeckTabs && (
        <div className={insp.deckPills} role="tablist" aria-label={t("dr.work.viewSwitchAria")}>
          <button
            type="button"
            role="tab"
            aria-selected={!focusedProduct}
            className={insp.deckPill}
            onClick={() => agent.focus({ workId: agent.selection?.workId, cardId: card.id })}
          >
            <span>{t("dr.work.overview")}</span>
          </button>
          {tabMeta.map(({ product: p, isDraft, label }) => {
            const selected = focusedProduct?.id === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={insp.deckPill}
                onClick={() =>
                  agent.focus({ workId: agent.selection?.workId, cardId: card.id, productId: p.id })
                }
              >
                {"bodyText" in p ? (
                  <Mail size={12} className={insp.subTabIconBlue} />
                ) : isWorkbookPlanOp(p.intent.op) ? (
                  <FileSpreadsheet size={12} className={insp.subTabIconGreen} />
                ) : (
                  <FileText size={12} className={insp.subTabIconBlue} />
                )}
                <span>{label}</span>
                {isDraft && !stale && <span className={insp.subDotBadge} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  const visibleEntries = focusedProduct ? tabMeta.filter((m) => m.product.id === focusedProduct.id) : tabMeta;

  return (
    <>
      {deckBar}
      <div
        className={`${insp.cardGrid}${!focusedProduct && visibleEntries.length >= 2 ? ` ${insp.cardGridPair}` : ""}`}
      >
        {visibleEntries.map(({ product: p, orderLabel }) => (
          <DeliverableCard
            key={p.id}
            agent={agent}
            card={card}
            product={p}
            history={history}
            editProduct={editProduct}
            orderLabel={orderLabel}
            focused={Boolean(focusedProduct)}
            synced={syncTick > 0}
            collapsible={!focusedProduct && visibleEntries.length > 1}
          />
        ))}
      </div>
    </>
  );
}

function AgentDetails({
  agent,
  refreshSignal,
  fullscreen,
  onToggle,
  onShowWorkbench,
  onClose,
  onOpenFile,
  onRevealFile,
  project,
  loomiName,
}: Props) {
  const { t } = useT();
  const { card, work, run, selection } = agent;
  const [editingWork, setEditingWork] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductEdit>();
  const [syncTick, setSyncTick] = useState(0);
  const f = card?.facets;
  const allProducts = card ? products(card) : [];
  const product = allProducts.find((p) => p.id === selection?.productId);
  const selectedTable = f?.tables?.find((t) => t.id === selection?.productId);
  const selectedEvent = f?.events?.find((ev) => ev.id === selection?.productId);
  const selectedArtifact = f?.artifacts?.find((a) => a.id === selection?.productId);
  const basis = Boolean(selection?.basis);
  const isFactInspect = Boolean(card?.id.startsWith("fact-inspect:"));
  const stale = !isFactInspect && (card?.state === "superseded" || card?.state === "dismissed");
  const deliveryStale = stale || isFactInspect;
  const risk = f?.sensitive || work?.sensitive;
  const citations = [
    ...(card?.citations ?? []),
    ...(!stale ? (work?.citations ?? []) : []),
    ...(f?.advice?.evidence ?? []),
  ];
  const originals = [
    ...new Map(citations.reverse().map((c) => [c.originalId + "\n" + (c.quote ?? ""), c])).values(),
  ];
  const update = (change: { progress?: LiteState; muted?: boolean; dueAt?: number | null }) =>
    work && void run({ op: "update", revision: work.revision, workId: work.id, ...change });
  const close = () => (onClose ? onClose() : agent.focus());

  const subViewActive = Boolean(product || selectedTable || selectedEvent || selectedArtifact);
  const topTitle = product
    ? "bodyText" in product
      ? t("dr.replyDraft")
      : t("dr.work.fileAdjustPreview")
    : selectedTable
      ? t("dr.work.dataTable")
      : selectedEvent
        ? t("dr.cal.eventDetail")
        : selectedArtifact
          ? selectedArtifact.kind === "mindmap"
            ? t("dr.work.mindmap")
            : selectedArtifact.kind === "html"
              ? t("dr.work.htmlPreview")
              : t("dr.work.docReader")
          : t("dr.work.matterDetail");

  const status = isFactInspect
    ? card?.statusBadge || t("dr.ev.memoryAndBasis")
    : stale
      ? t("dr.work.historyVersion")
      : card?.state === "handled"
        ? t("dr.work.handled")
        : work && !unfinished(work)
          ? t(progressKeys[work.progress])
          : card?.statusBadge || (work && t(progressKeys[work.progress]));
  const due = card?.dueLabel || work?.dueLabel || (work?.dueAt ? date.format(work.dueAt) : "");
  const warning = risk ? (
    <div className={cardStyles.riskBar} role="alert">
      <AlertTriangle size={14} />
      <span>
        {t("dr.sensitiveWarnPrefix")}
        {risk}
      </span>
    </div>
  ) : null;

  const isDone = work?.progress === "done";
  const isInProgress = work?.progress === "in_progress";
  const isWaiting = work?.kind === "awaiting_other";
  const isCancelled = work?.progress === "cancelled";
  const statusTone = isFactInspect
    ? cardStyles.tagTeal
    : isDone
      ? cardStyles.tagSuccess
      : isCancelled || stale
        ? ""
        : isInProgress || isWaiting
          ? cardStyles.tagWarn
          : cardStyles.tagAccent;
  const canDismiss =
    !deliveryStale &&
    Boolean(card && !card.facets.execution && (card.state === "open" || card.state === "prepared"));
  const canCancel = !deliveryStale && Boolean(work && unfinished(work));
  const headingTitle = stale ? card?.title : work?.title || card?.title;
  const domain = card?.domain ?? work?.domain ?? "work";
  const singleProduct = allProducts.length === 1 ? allProducts[0] : undefined;
  const singleDraft = singleProduct && "bodyText" in singleProduct;
  const singlePlan = singleProduct && !("bodyText" in singleProduct) ? singleProduct : undefined;
  const singlePlanIsSheet = Boolean(singlePlan && isWorkbookPlanOp(singlePlan.intent.op));
  const cleanNote =
    !stale && work?.note && work.note !== f?.advice?.summary && work.note !== headingTitle ? work.note : "";
  const cleanPrepared =
    card?.preparedSummary &&
    !f?.advice?.summary &&
    card.preparedSummary !== work?.note &&
    card.preparedSummary !== headingTitle
      ? card.preparedSummary
      : "";

  const leftIdentityControl =
    work?.kind === "owner_todo" && !stale ? (
      <button
        type="button"
        className={`${cardStyles.check}${isDone ? ` ${cardStyles.checkChecked}` : ""}`}
        aria-label={isDone ? t("dr.work.reopenWorkAria") : t("dr.work.quickDoneAria")}
        disabled={!!agent.pending}
        onClick={() => update({ progress: isDone ? "open" : "done" })}
      >
        <Check size={12} strokeWidth={2.6} />
      </button>
    ) : (
      <span
        className={`${cardStyles.icon} ${
          isFactInspect
            ? cardStyles.toneMemory
            : f?.advice?.options?.length
              ? cardStyles.toneDecide
              : singleDraft
                ? cardStyles.toneComm
                : singlePlan
                  ? singlePlanIsSheet
                    ? cardStyles.toneSheet
                    : cardStyles.toneDoc
                  : isWaiting
                    ? cardStyles.toneEvent
                    : cardStyles.toneAction
        }`}
      >
        {f?.advice?.options?.length ? (
          <GitBranch size={15} />
        ) : singleDraft ? (
          <Mail size={15} />
        ) : singlePlan ? (
          singlePlanIsSheet ? (
            <FileSpreadsheet size={15} />
          ) : (
            <FileText size={15} />
          )
        ) : isWaiting ? (
          <Clock3 size={15} />
        ) : (
          <FileText size={15} />
        )}
      </span>
    );

  const propertyPills = (
    <div className={insp.propRow}>
      {status &&
        (work && !stale ? (
          <Popover
            align="start"
            ariaLabel={t("dr.work.switchStatusAria")}
            panelClassName={cardStyles.duePanel}
            trigger={({ toggle, open: _, ...props }) => (
              <button
                type="button"
                {...props}
                disabled={!!agent.pending}
                aria-label={t("dr.work.switchStatusCurrentAria", { status })}
                className={`${cardStyles.tag} ${statusTone} ${insp.statusPopBtn}`}
                onClick={toggle}
              >
                <span className={cardStyles.statusDot} />
                <span>{status}</span>
              </button>
            )}
          >
            {({ close: closeMenu }) => (
              <>
                {(
                  [
                    ["open", t("dr.work.stateOpen"), insp.statusMenuDotOpen],
                    ["in_progress", t("dr.work.stateInProgress"), insp.statusMenuDotProgress],
                    ["done", t("dr.work.stateDone"), insp.statusMenuDotDone],
                  ] as const
                ).map(([nextState, label, dotCls]) => (
                  <button
                    key={nextState}
                    type="button"
                    disabled={!!agent.pending}
                    onClick={() => {
                      update({ progress: nextState });
                      closeMenu();
                    }}
                  >
                    <span className={`${insp.statusMenuDot} ${dotCls}`} />
                    <span>{label}</span>
                    {work.progress === nextState && <Check size={12} className={insp.statusMenuCheck} />}
                  </button>
                ))}
              </>
            )}
          </Popover>
        ) : (
          <span className={`${cardStyles.tag} ${statusTone}`}>
            <span className={cardStyles.statusDot} />
            {status}
          </span>
        ))}
      {work && !stale && unfinished(work) ? (
        <LoomiDuePill
          dueLabel={due}
          hasDue={Boolean(work.dueAt || due)}
          disabled={!!agent.pending}
          onSelect={(dueAt) => update({ dueAt })}
          onClear={work.dueAt != null ? () => update({ dueAt: null }) : undefined}
        />
      ) : (
        due && <span className={cardStyles.tag}>{due}</span>
      )}
      <span className={cardStyles.tag}>
        {domain === "personal" ? t("common.personal") : t("common.work")}
      </span>
      {risk && (
        <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>{t("dr.work.checkSensitiveTag")}</span>
      )}
    </div>
  );

  const hasMasterBody = Boolean(
    (work && editingWork) ||
      warning ||
      cleanNote ||
      cleanPrepared ||
      (!stale && work?.paths.length) ||
      f?.advice
  );

  const hasMasterFooter = Boolean(!editingWork && (canCancel || canDismiss || (work && !stale)));

  return (
    <div className={insp.canvasPanel}>
      {/* Unified 40px Shell Top Bar — Navigation + Pure Panel Controls Only */}
      <div className={insp.topBar}>
        <div className={insp.topLeft}>
          {subViewActive ? (
            <button
              type="button"
              className={insp.backBtn}
              aria-label={t("dr.work.backOverviewAria")}
              onClick={() => agent.focus({ workId: selection?.workId, cardId: selection?.cardId })}
            >
              <ChevronLeft size={14} />
              <span>{t("dr.work.overview")}</span>
            </button>
          ) : (
            onShowWorkbench && (
              <button
                type="button"
                className={insp.backBtn}
                data-tooltip={t("dr.work.backMatters")}
                aria-label={t("dr.work.backMatters")}
                onClick={onShowWorkbench}
              >
                <ChevronLeft size={14} />
                <span>{t("dr.matters")}</span>
              </button>
            )
          )}
          {(subViewActive || onShowWorkbench) && <span className={insp.crumbSep}>/</span>}
          <strong className={insp.topTitle}>{topTitle}</strong>
          {card && <VersionLinks agent={agent} card={card} />}
        </div>

        <div className={insp.topRight}>
          {onToggle && (
            <button
              type="button"
              className="vl-icon-button"
              onClick={onToggle}
              title={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
              aria-label={fullscreen ? t("dr.pane.restoreSplit") : t("dr.pane.expandRight")}
            >
              {fullscreen ? (
                <Minimize size={16} strokeWidth={1.75} />
              ) : (
                <Maximize size={16} strokeWidth={1.75} />
              )}
            </button>
          )}
          <button
            type="button"
            className="vl-icon-button"
            onClick={close}
            data-tooltip={t("dr.pane.collapseRight")}
            data-tooltip-align="end"
            aria-label={t("dr.pane.collapseRight")}
          >
            <PanelRight size={16} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {!work && !card ? (
        <div className={styles.empty}>{agent.view ? t("dr.work.notInScope") : t("loomi.loading")}</div>
      ) : selectedTable ? (
        <TableInspector
          key={selectedTable.id}
          table={selectedTable}
          agent={agent}
          card={card}
          originals={originals}
          stale={deliveryStale}
          project={project}
          onOpenFile={onOpenFile}
        />
      ) : selectedEvent ? (
        <EventInspector
          key={selectedEvent.id}
          event={selectedEvent}
          agent={agent}
          card={card}
          originals={originals}
          stale={deliveryStale}
          project={project}
          onOpenFile={onOpenFile}
        />
      ) : selectedArtifact ? (
        <ArtifactInspector
          key={selectedArtifact.id}
          artifact={selectedArtifact}
          project={project}
          agent={agent}
          card={card}
          originals={originals}
          stale={deliveryStale}
          loomiName={loomiName}
          onOpenFile={onOpenFile}
        />
      ) : (
        <div className={insp.canvasScroll}>
          <div className={insp.canvasInner}>
            {/* Card 1: Master Action & Decision Card (Compact Context Bar when focusing a single deliverable, Full Card in Overview) */}
            {product && card ? (
              <article className={`${cardStyles.card} ${insp.paneCard}`}>
                <div className={insp.contextHead}>
                  {leftIdentityControl}
                  <div className={insp.contextMain}>
                    <h2 className={`${insp.cardTitle}${isDone ? ` ${insp.cardTitleDone}` : ""}`}>
                      {headingTitle}
                    </h2>
                    {propertyPills}
                  </div>
                </div>
                <LoomiSupplementCandidates card={card} agent={agent} />
              </article>
            ) : (
              <article
                className={[
                  cardStyles.card,
                  insp.paneCard,
                  isDone ? cardStyles.cardDone : "",
                  isCancelled ? cardStyles.cardCancelled : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <div className={cardStyles.head}>
                  {leftIdentityControl}
                  <div className={cardStyles.headMain}>
                    <h2 className={`${insp.cardTitleLg}${isDone ? ` ${insp.cardTitleDone}` : ""}`}>
                      {headingTitle}
                    </h2>
                    {propertyPills}
                  </div>
                  {work && !stale && (
                    <div className={cardStyles.headTools}>
                      <button
                        type="button"
                        className={`${cardStyles.iconBtn}${work.muted ? ` ${cardStyles.iconBtnMuted}` : ""}`}
                        aria-label={work.muted ? t("dr.work.unmuteAria") : t("dr.work.mute")}
                        aria-pressed={work.muted}
                        title={work.muted ? t("dr.work.mutedTooltip") : t("dr.work.mute")}
                        disabled={!!agent.pending}
                        onClick={() => update({ muted: !work.muted })}
                      >
                        {work.muted ? <BellOff size={14} /> : <Bell size={14} />}
                      </button>
                      <button
                        type="button"
                        className={cardStyles.iconBtn}
                        aria-label={t("dr.work.inlineEditAria")}
                        title={t("dr.work.editTitleDueTooltip")}
                        disabled={!!agent.pending}
                        onClick={() => setEditingWork((v) => !v)}
                      >
                        <PencilLine size={14} />
                      </button>
                    </div>
                  )}
                </div>

                {hasMasterBody && (
                  <div className={cardStyles.body}>
                    {work && editingWork ? (
                      <InlineWorkEditor agent={agent} work={work} close={() => setEditingWork(false)} />
                    ) : (
                      <>
                        {warning}
                        {cleanNote && <div className={insp.draftCopy}>{cleanNote}</div>}
                        {cleanPrepared && <div className={insp.draftCopy}>{cleanPrepared}</div>}
                        {!stale && work?.paths && work.paths.length > 0 && (
                          <div className={insp.attachRow}>
                            {work.paths.map((p) => (
                              <div key={p} className={styles.pathRow}>
                                {onOpenFile ? (
                                  <button
                                    type="button"
                                    className={styles.pathPill}
                                    title={t("dr.work.previewInWorkbench", { path: p })}
                                    onClick={() => onOpenFile(p)}
                                  >
                                    <FileText size={13} />
                                    <span>{p}</span>
                                    <ArrowUpRight size={12} />
                                  </button>
                                ) : (
                                  <span className={insp.attachChip}>
                                    <FileText size={12} />
                                    <span>{p}</span>
                                  </span>
                                )}
                                {onRevealFile && (
                                  <button
                                    type="button"
                                    className="vl-icon-button"
                                    aria-label={t("dr.work.revealInFinderAria", { path: p })}
                                    title={t("dr.work.showInFileManager")}
                                    onClick={() => onRevealFile(p)}
                                  >
                                    <FolderOpen size={13} />
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {card && (
                          <Advice card={card} agent={agent} onChosen={() => setSyncTick((n) => n + 1)} />
                        )}
                      </>
                    )}
                  </div>
                )}

                {card && <LoomiOutcomeList agent={agent} card={card} overview />}
                {card && <LoomiSupplementCandidates card={card} agent={agent} />}
                {hasMasterFooter && (
                  <div className={cardStyles.foot}>
                    <div className={insp.cardFootBar}>
                      <div className={insp.footGroup}>
                        {canCancel && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className={insp.dangerGhostBtn}
                            disabled={!!agent.pending}
                            onClick={() => update({ progress: "cancelled" })}
                          >
                            {t("dr.work.cancelWork")}
                          </Button>
                        )}
                        {canDismiss && card && (
                          <LoomiDismissActionButton
                            card={card}
                            workCitations={work?.citations}
                            pending={!!agent.pending}
                            run={run}
                            close={close}
                          />
                        )}
                      </div>
                      <div className={insp.footGroup}>
                        {work && !stale && (
                          <Button
                            size="sm"
                            variant={unfinished(work) ? "primary" : "secondary"}
                            disabled={!!agent.pending}
                            onClick={() => update({ progress: unfinished(work) ? "done" : "open" })}
                          >
                            {unfinished(work) ? (
                              <>
                                <Check size={14} />
                                {t("dr.work.markDone")}
                              </>
                            ) : (
                              t("dr.work.reopen")
                            )}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </article>
            )}

            {/* Card 2+: Orchestrated Deliverable Cards Deck (Stacks at narrow/standard, 2-Col Bento at ≥620px!) */}
            {card && allProducts.length > 0 && (
              <OrchestratedDeliverables
                agent={agent}
                card={card}
                allProducts={allProducts}
                focusedProduct={product}
                refreshSignal={refreshSignal}
                editProduct={setEditingProduct}
                syncTick={syncTick}
                stale={deliveryStale}
              />
            )}

            {product && warning}

            {/* Card N: 1st-Class Collapsible Evidence & Memory Card */}
            <RightAgentWorkEvidence
              key={`${card?.id ?? work?.id ?? "ev"}:${basis || isFactInspect ? "open" : "closed"}`}
              agent={agent}
              card={card}
              originals={originals}
              stale={stale}
              defaultOpen={basis || isFactInspect}
              project={project}
              onOpenFile={onOpenFile}
            />
          </div>
        </div>
      )}

      {agent.error && (
        <div role="alert" className={styles.warning}>
          {agent.error}
        </div>
      )}
      {editingProduct && (
        <ProductEditDialog agent={agent} edit={editingProduct} close={() => setEditingProduct(undefined)} />
      )}
    </div>
  );
}

export function RightAgentWorkTab(props: Props) {
  const { work, card } = props.agent;
  return <AgentDetails key={card?.id ?? work?.id ?? "none"} {...props} />;
}
