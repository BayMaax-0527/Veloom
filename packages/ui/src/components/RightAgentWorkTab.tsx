import type { LiteCardView, LiteCitation, LiteState } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  ChevronLeft,
  Clock3,
  Copy,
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
import { AgentDelivery, useDeliveryHistory } from "./AgentDelivery.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./ProactiveAgentView.module.css";
import { ArtifactInspector, EventInspector, TableInspector } from "./RightAgentRichInspector.js";
import {
  InlineWorkEditor,
  ProductEditDialog,
  workDateFormatter as date,
  type WorkProduct as Product,
  type WorkProductEdit as ProductEdit,
} from "./RightAgentWorkEditors.js";
import { RightAgentWorkEvidence } from "./RightAgentWorkEvidence.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./VeloCards.module.css";
import { VeloDuePill } from "./VeloDuePill.js";
import { productName, products, VeloProducts, Workbook } from "./VeloProducts.js";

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
  onOpenFile?(filePath: string): void;
  onRevealFile?(filePath: string): void;
}

function Advice({ card, agent }: { card: LiteCardView; agent: AgentController }) {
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
                onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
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
        <small className={styles.meta}>选择后更新方案，文件和回信需另行确认。</small>
      )}
      {!!advice.steps?.length && (
        <ol>
          {advice.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
    </>
  );
}

function ObjectDetail({
  agent,
  card,
  product: p,
  refreshSignal,
  editProduct,
  warning,
  objectHeader,
  subSeg,
  originals,
  stale,
}: Props & {
  card: LiteCardView;
  product: Product;
  editProduct: (e: ProductEdit) => void;
  warning: React.ReactNode;
  objectHeader: React.ReactNode;
  subSeg: React.ReactNode;
  originals: LiteCitation[];
  stale: boolean;
}) {
  const history = useDeliveryHistory(refreshSignal, agent.refresh, card.id);
  const draft = "bodyText" in p;
  const current = card.state === "open" || card.state === "prepared";
  const rewrite = !draft && p.intent.op === "replace_text" ? p.intent : undefined;
  const option =
    !draft && p.optionId && p.optionId !== card.facets.chosenOptionId
      ? card.facets.advice?.options?.find((o) => o.id === p.optionId)
      : undefined;

  async function copyReplyDraft() {
    if (!draft) return;
    const content = p.subject ? `主题：${p.subject}\n\n${p.bodyText}` : p.bodyText;
    try {
      await navigator.clipboard.writeText(content);
      pushFloatingToast("已复制回信草稿", { tone: "success" });
    } catch {
      pushFloatingToast("复制失败，请手动选中文本复制", { tone: "error" });
    }
  }

  return (
    <>
      <div className={styles.body}>
        {objectHeader}
        {subSeg}
        {draft ? (
          <>
            <dl className={cardStyles.kvBox}>
              <dt>收件人</dt>
              <dd>
                <bdi>{p.recipient || "待核对"}</bdi>
              </dd>
              <dt>主题</dt>
              <dd>{p.subject || productName(card, p)}</dd>
            </dl>
            <div className={insp.draftCopy}>{p.bodyText}</div>
            {p.attachmentRefs && p.attachmentRefs.length > 0 && (
              <div className={insp.attachRow}>
                {p.attachmentRefs.map((ref) => (
                  <span key={ref} className={insp.attachChip}>
                    <FileText size={12} />
                    <span>{card.citations.find((c) => c.originalId === ref)?.title || "待核实附件"}</span>
                  </span>
                ))}
              </div>
            )}
            {warning}
          </>
        ) : (
          <>
            <div className={insp.proofBox}>
              <div className={insp.proofHead}>
                <strong>{productName(card, p)}</strong>
                <span
                  className={`${cardStyles.tag} ${p.verified ? cardStyles.tagSuccess : cardStyles.tagWarn}`}
                >
                  <span className={cardStyles.statusDot} />
                  {p.verified ? "已独立核验" : "待核验"}
                </span>
              </div>
              {rewrite ? (
                <div className={cardStyles.diffBox} role="group" aria-label="文件修改对比">
                  <div className={cardStyles.diffDel}>− {rewrite.before}</div>
                  <div className={cardStyles.diffAdd}>+ {rewrite.after}</div>
                </div>
              ) : p.verified && p.workbook ? (
                <>
                  <Workbook plan={p} />
                  <details>
                    <summary>核对原行及公式</summary>
                    <div className={insp.draftCopy}>{p.preview}</div>
                  </details>
                </>
              ) : (
                p.preview && <div className={insp.draftCopy}>{p.preview}</div>
              )}
            </div>
            {!p.verified && (
              <div className={cardStyles.riskBar} role="alert">
                <AlertTriangle size={14} />
                <span>{p.error || "尚未完成文件核验"}</span>
              </div>
            )}
            {warning}
          </>
        )}
        <RightAgentWorkEvidence agent={agent} card={card} originals={originals} stale={stale} />
      </div>
      <div className={insp.splitFoot}>
        {current && (
          <small className={styles.meta}>
            {draft
              ? "草稿，发送前请核对收件人与内容"
              : option
                ? "选用后仅更新方案，不会改动文件"
                : "仅预览，应用前请核对原文件"}
          </small>
        )}
        <div className={insp.splitBar}>
          <div className={insp.footGroup}>
            {draft && (
              <Button size="sm" variant="ghost" onClick={() => void copyReplyDraft()}>
                <Copy size={13} />
                复制草稿
              </Button>
            )}
            {current && (draft || rewrite) && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!!agent.pending}
                onClick={() => editProduct({ product: p, cardId: card.id })}
              >
                <PencilLine size={13} />
                编辑
              </Button>
            )}
          </div>
          <div className={insp.footGroup}>
            {current && option && (
              <Button
                size="sm"
                variant="secondary"
                title="仅更新方案，不会改动文件"
                disabled={!!agent.pending}
                onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: option.id })}
              >
                选用「{option.title}」方案
              </Button>
            )}
            <AgentDelivery key={p.id} product={p} card={card} history={history} disabled={!!agent.pending} />
          </div>
        </div>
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
}: Props) {
  const { card, work, run, selection } = agent;
  const [editingWork, setEditingWork] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductEdit>();
  const f = card?.facets;
  const allProducts = card ? products(card) : [];
  const product = allProducts.find((p) => p.id === selection?.productId);
  const selectedTable = f?.tables?.find((t) => t.id === selection?.tableId);
  const selectedEvent = f?.events?.find((ev) => ev.id === selection?.eventId);
  const selectedArtifact = f?.artifacts?.find((a) => a.id === selection?.artifactId);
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

  const canSwitchSubViews = card && allProducts.length > 0 && allProducts.length <= 2;
  const draftTotal = allProducts.filter((p) => "bodyText" in p).length;
  const fileTotal = allProducts.length - draftTotal;
  let draftOrder = 0;
  let fileOrder = 0;
  const subSeg = canSwitchSubViews ? (
    <div className={insp.subSeg} role="tablist" aria-label="事项视图切换">
      <button
        type="button"
        role="tab"
        aria-selected={!product}
        className={insp.subSegBtn}
        onClick={() => agent.focus({ workId: selection?.workId, cardId: card.id })}
      >
        <span>概览</span>
      </button>
      {allProducts.map((p) => {
        const isDraft = "bodyText" in p;
        const selected = product?.id === p.id;
        const label = isDraft
          ? draftTotal === 1
            ? "回信草稿"
            : `回信 ${++draftOrder}`
          : fileTotal === 1
            ? "文件改动"
            : `文件 ${++fileOrder}`;
        return (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={selected}
            className={insp.subSegBtn}
            onClick={() => agent.focus({ workId: selection?.workId, cardId: card.id, productId: p.id })}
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
  const canDismiss = !stale && Boolean(card && (card.state === "open" || card.state === "prepared"));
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

  const objectHeader =
    work && editingWork ? (
      <InlineWorkEditor agent={agent} work={work} close={() => setEditingWork(false)} />
    ) : (
      <div className={insp.objHead}>
        <div className={insp.objTitleRow}>
          {work?.kind === "owner_todo" && !stale ? (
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
          )}
          <h2 className={`${insp.objTitle}${isDone ? ` ${insp.objTitleDone}` : ""}`}>{headingTitle}</h2>
          {work && !stale && (
            <div className={insp.objTools}>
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
                onClick={() => setEditingWork(true)}
              >
                <PencilLine size={14} />
              </button>
            </div>
          )}
        </div>

        {/* Single Sleek Property Pill Row (Interactive Status + Clickable Due Pill + Domain + Risk) */}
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
            <VeloDuePill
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
      </div>
    );

  return (
    <div className={styles.panel}>
      {/* Unified 40px Shell Top Bar — Navigation + Pure Panel Controls Only (Zero detached business menus) */}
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
      ) : product && card ? (
        <ObjectDetail
          key={product.id}
          agent={agent}
          card={card}
          product={product}
          editProduct={setEditingProduct}
          refreshSignal={refreshSignal}
          warning={warning}
          objectHeader={objectHeader}
          subSeg={subSeg}
          originals={originals}
          stale={stale}
        />
      ) : selectedTable ? (
        <TableInspector table={selectedTable} agent={agent} card={card} originals={originals} stale={stale} />
      ) : selectedEvent ? (
        <EventInspector event={selectedEvent} agent={agent} card={card} originals={originals} stale={stale} />
      ) : selectedArtifact ? (
        <ArtifactInspector
          artifact={selectedArtifact}
          agent={agent}
          card={card}
          originals={originals}
          stale={stale}
          onOpenFile={onOpenFile}
        />
      ) : (
        <>
          <div className={styles.body}>
            {objectHeader}
            {subSeg}
            {warning}
            {cleanNote && <div className={styles.copy}>{cleanNote}</div>}
            {cleanPrepared && <div className={styles.copy}>{cleanPrepared}</div>}

            {!stale &&
              work?.paths.map((p) => (
                <div key={p} className={styles.pathRow}>
                  {onOpenFile ? (
                    <button
                      type="button"
                      className={styles.pathPill}
                      title={"在工作台预览 " + p}
                      onClick={() => onOpenFile(p)}
                    >
                      <FileText size={14} />
                      <span>{p}</span>
                      <ArrowUpRight size={13} />
                    </button>
                  ) : (
                    <div className={styles.inline}>
                      <FileText size={14} />
                      {p}
                    </div>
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

            {card && (
              <>
                <Advice card={card} agent={agent} />
                <VeloProducts card={card} agent={agent} detail />
              </>
            )}

            {/* Inline Collapsible Evidence & Memory — Never Isolated! */}
            <RightAgentWorkEvidence
              key={`${card?.id ?? work?.id ?? "ev"}:${basis ? "open" : "closed"}`}
              agent={agent}
              card={card}
              originals={originals}
              stale={stale}
              defaultOpen={basis}
            />
          </div>

          {/* Unified Split Decision Footer (Left Soft / Right Primary) */}
          {(canCancel || canDismiss || (work && !stale)) && (
            <div className={insp.splitFoot}>
              <div className={insp.splitBar}>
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
        </>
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
