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
import { LoomiDuePill } from "./LoomiDuePill.js";
import { LoomiOutcomeList, VersionLinks } from "./LoomiOutcomeList.js";
import { products } from "./LoomiProducts.js";

const progress: Record<LiteState, string> = {
  open: "待处理",
  acknowledged: "已知悉",
  in_progress: "进行中",
  done: "已完成",
  cancelled: "已取消",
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
  onOpenFile?(filePath: string): void;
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
  const { advice, chosenOptionId } = card.facets;
  const available = card.state === "open" || card.state === "prepared";
  if (!advice) return null;
  return (
    <>
      {advice.summary && <MarkdownView passive content={advice.summary} />}
      {advice.options && advice.options.length > 0 && (
        <div className={cardStyles.options} role="group" aria-label="建议方案">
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
                <span className={cardStyles.optionTitle}>{o.title}</span>
                {selected ? (
                  <Check size={15} aria-label="已选择" className={cardStyles.optionBadge} />
                ) : (
                  <small className={cardStyles.footHint}>选择</small>
                )}
              </button>
            );
          })}
        </div>
      )}
      {!!advice.options?.length && available && (
        <small className={styles.meta}>选择后更新方案，配套草稿与文件改动同步联动，外发需另行确认。</small>
      )}
      {!!advice.steps?.length && (
        <ol className={insp.stepsList}>
          {advice.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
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
  const history = useDeliveryHistory(refreshSignal, agent.refresh, card.id);
  const draftTotal = allProducts.filter((p) => "bodyText" in p).length;
  const fileTotal = allProducts.length - draftTotal;

  let draftTabIdx = 0;
  let fileTabIdx = 0;
  const tabMeta = allProducts.map((p) => {
    const isDraft = "bodyText" in p;
    const label = isDraft
      ? draftTotal === 1
        ? "回信草稿"
        : `回信 ${++draftTabIdx}`
      : fileTotal === 1
        ? "文件改动"
        : `文件 ${++fileTabIdx}`;
    const orderLabel = isDraft
      ? draftTotal === 1
        ? p.channel === "plugin"
          ? "消息草稿"
          : "回信草稿"
        : `回信草稿 ${draftTabIdx}`
      : undefined;
    return { product: p, isDraft, label, orderLabel };
  });

  const showDeckTabs = allProducts.length <= 3;

  const deckBar = (
    <div className={insp.deckBar}>
      <span className={insp.deckLabel}>
        {focusedProduct ? "当前聚焦卡片" : `配套交付编排 · ${allProducts.length} 张展开卡`}
      </span>
      {showDeckTabs && (
        <div className={insp.deckPills} role="tablist" aria-label="事项视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={!focusedProduct}
            className={insp.deckPill}
            onClick={() => agent.focus({ workId: agent.selection?.workId, cardId: card.id })}
          >
            <span>概览</span>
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
                {isDraft ? (
                  <Mail size={12} className={insp.subTabIconBlue} />
                ) : (
                  <FileSpreadsheet size={12} className={insp.subTabIconGreen} />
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
  const stale = card?.state === "superseded" || card?.state === "dismissed";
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
      ? "回信草稿"
      : "文件调整预览"
    : selectedTable
      ? "数据表格"
      : selectedEvent
        ? "日程详情"
        : selectedArtifact
          ? selectedArtifact.kind === "mindmap"
            ? "思维导图"
            : selectedArtifact.kind === "html"
              ? "HTML 预览"
              : "文档阅读"
          : "事项详情";

  const status = stale
    ? "历史版本"
    : card?.state === "handled"
      ? "已处理"
      : work && !unfinished(work)
        ? progress[work.progress]
        : card?.statusBadge || (work && progress[work.progress]);
  const due = card?.dueLabel || work?.dueLabel || (work?.dueAt ? date.format(work.dueAt) : "");
  const warning = risk ? (
    <div className={cardStyles.riskBar} role="alert">
      <AlertTriangle size={14} />
      <span>可能含敏感信息，请核对外发范围。{risk}</span>
    </div>
  ) : null;

  const isDone = work?.progress === "done";
  const isInProgress = work?.progress === "in_progress";
  const isWaiting = work?.kind === "awaiting_other";
  const isCancelled = work?.progress === "cancelled";
  const statusTone = isDone
    ? cardStyles.tagSuccess
    : isCancelled || stale
      ? ""
      : isInProgress || isWaiting
        ? cardStyles.tagWarn
        : cardStyles.tagAccent;
  const canDismiss =
    !stale && Boolean(card && !card.facets.execution && (card.state === "open" || card.state === "prepared"));
  const canCancel = !stale && Boolean(work && unfinished(work));
  const headingTitle = stale ? card?.title : work?.title || card?.title;
  const domain = card?.domain ?? work?.domain ?? "work";
  const singleProduct = allProducts.length === 1 ? allProducts[0] : undefined;
  const singleDraft = singleProduct && "bodyText" in singleProduct;
  const singlePlan = singleProduct && !("bodyText" in singleProduct);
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
        aria-label={isDone ? "重新打开工作" : "快捷标记完成"}
        disabled={!!agent.pending}
        onClick={() => update({ progress: isDone ? "open" : "done" })}
      >
        <Check size={12} strokeWidth={2.6} />
      </button>
    ) : (
      <span
        className={`${cardStyles.icon} ${
          f?.advice?.options?.length
            ? cardStyles.toneDecide
            : singleDraft
              ? cardStyles.toneComm
              : singlePlan
                ? cardStyles.toneSheet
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
          <FileSpreadsheet size={15} />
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
            ariaLabel="切换工作状态"
            panelClassName={cardStyles.duePanel}
            trigger={({ toggle, open: _, ...props }) => (
              <button
                type="button"
                {...props}
                disabled={!!agent.pending}
                aria-label={`切换工作状态，当前${status}`}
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
                    ["open", "待处理", insp.statusMenuDotOpen],
                    ["in_progress", "进行中", insp.statusMenuDotProgress],
                    ["done", "已完成", insp.statusMenuDotDone],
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
      <span className={cardStyles.tag}>{domain === "personal" ? "个人" : "工作"}</span>
      {risk && <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>需核对敏感信息</span>}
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
              aria-label="返回概览"
              onClick={() => agent.focus({ workId: selection?.workId, cardId: selection?.cardId })}
            >
              <ChevronLeft size={14} />
              <span>概览</span>
            </button>
          ) : (
            onShowWorkbench && (
              <button
                type="button"
                className={insp.backBtn}
                data-tooltip="返回事项列表"
                aria-label="返回事项列表"
                onClick={onShowWorkbench}
              >
                <ChevronLeft size={14} />
                <span>事项</span>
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
              title={fullscreen ? "恢复分栏" : "放大右栏"}
              aria-label={fullscreen ? "恢复分栏" : "放大右栏"}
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
            data-tooltip="收起右侧栏"
            data-tooltip-align="end"
            aria-label="收起右侧栏"
          >
            <PanelRight size={16} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {!work && !card ? (
        <div className={styles.empty}>{agent.view ? "当前范围内没有这项工作" : "正在读取…"}</div>
      ) : selectedTable ? (
        <TableInspector
          key={selectedTable.id}
          table={selectedTable}
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
        />
      ) : selectedEvent ? (
        <EventInspector
          key={selectedEvent.id}
          event={selectedEvent}
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
        />
      ) : selectedArtifact ? (
        <ArtifactInspector
          key={selectedArtifact.id}
          artifact={selectedArtifact}
          project={project}
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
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
                        aria-label={work.muted ? "恢复提醒" : "静音提醒"}
                        aria-pressed={work.muted}
                        title={work.muted ? "已静音，点击恢复提醒" : "静音提醒"}
                        disabled={!!agent.pending}
                        onClick={() => update({ muted: !work.muted })}
                      >
                        {work.muted ? <BellOff size={14} /> : <Bell size={14} />}
                      </button>
                      <button
                        type="button"
                        className={cardStyles.iconBtn}
                        aria-label="内联编辑工作"
                        title="编辑标题与截止时间"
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
                                    title={"在工作台预览 " + p}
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
                                    aria-label={"在访达中定位 " + p}
                                    title="在文件管理器中显示"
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
                            取消工作
                          </Button>
                        )}
                        {canDismiss && card && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!!agent.pending}
                            onClick={async () => {
                              if (await run({ op: "dismiss", cardId: card.id })) close();
                            }}
                          >
                            {card.workId ? "忽略并静音" : "忽略这条建议"}
                          </Button>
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
                                标记完成
                              </>
                            ) : (
                              "重新打开"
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
                stale={stale}
              />
            )}

            {product && warning}

            {/* Card N: 1st-Class Collapsible Evidence & Memory Card */}
            <RightAgentWorkEvidence
              key={`${card?.id ?? work?.id ?? "ev"}:${basis ? "open" : "closed"}`}
              agent={agent}
              card={card}
              originals={originals}
              stale={stale}
              defaultOpen={basis}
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
