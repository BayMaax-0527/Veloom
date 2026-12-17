import type { LiteCardView, LiteState } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  FileText,
  FolderOpen,
  FolderTree,
  Maximize2,
  Minimize2,
  PanelRight,
  PencilLine,
} from "lucide-react";
import { useState } from "react";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { AgentDelivery, useDeliveryHistory } from "./AgentDelivery.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./ProactiveAgentView.module.css";
import {
  computeRelativePresetAt,
  InlineFactEditor,
  InlineWorkEditor,
  ProductEditDialog,
  TIME_PRESETS,
  workDateFormatter as date,
  type WorkProduct as Product,
  type WorkProductEdit as ProductEdit,
  WorkSources as Sources,
} from "./RightAgentWorkEditors.js";
import { ProductIcon, productName, products, VeloProducts, Workbook } from "./VeloProducts.js";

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
  return (
    <>
      {advice?.summary && <MarkdownView passive content={advice.summary} />}
      {advice?.options?.map((o) => (
        <button
          type="button"
          key={o.id}
          className={styles.option}
          aria-pressed={o.id === chosenOptionId}
          disabled={!!agent.pending || !available || o.id === chosenOptionId}
          onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
        >
          <span>{o.title}</span>
          {o.id === chosenOptionId ? <Check size={16} aria-label="已选择" /> : <small>选择</small>}
        </button>
      ))}
      {!!advice?.options?.length && available && (
        <small className={styles.meta}>选择后更新方案，文件和回信需另行确认。</small>
      )}
      {!!advice?.steps?.length && (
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
}: Props & {
  card: LiteCardView;
  product: Product;
  editProduct: (e: ProductEdit) => void;
  warning: React.ReactNode;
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
        <div className={styles.inline}>
          <ProductIcon product={p} />
          {draft ? (
            <span>
              收件人 <bdi>{p.recipient || "待核对"}</bdi>
            </span>
          ) : (
            productName(card, p)
          )}
        </div>
        {draft ? (
          <>
            <h2>{p.subject}</h2>
            <div className={styles.copy}>{p.bodyText}</div>
            {p.attachmentRefs?.map((ref) => (
              <div key={ref} className={styles.inline}>
                <FileText size={14} />
                {card.citations.find((c) => c.originalId === ref)?.title || "待核实附件"}
              </div>
            ))}
          </>
        ) : (
          <>
            {p.title && p.title !== productName(card, p) && <h2>{p.title}</h2>}
            {rewrite ? (
              <div className="lc-delivery-copy" role="group" aria-label="文件修改对比">
                <del>{rewrite.before}</del>
                <ins>{rewrite.after}</ins>
              </div>
            ) : p.verified && p.workbook ? (
              <>
                <Workbook plan={p} />
                <details>
                  <summary>核对原行及公式</summary>
                  <div className={styles.copy}>{p.preview}</div>
                </details>
              </>
            ) : (
              p.preview && <div className={styles.copy}>{p.preview}</div>
            )}
            {!p.verified && (
              <div className={styles.warning} role="alert">
                {p.error || "尚未完成文件核验"}
              </div>
            )}
          </>
        )}
      </div>
      <div className={styles.foot}>
        {warning}
        {current && (
          <small className={styles.meta}>
            {draft
              ? "草稿，发送前请核对收件人与内容"
              : option
                ? "选用后仅更新方案，不会改动文件"
                : "仅预览，应用前请核对原文件"}
          </small>
        )}
        <div className={styles.controls}>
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
          {draft && (
            <Button size="sm" variant="secondary" onClick={() => void copyReplyDraft()}>
              <Copy size={13} />
              复制草稿
            </Button>
          )}
          {current && (draft || rewrite) && (
            <Button
              size="sm"
              variant="secondary"
              disabled={!!agent.pending}
              onClick={() => editProduct({ product: p, cardId: card.id })}
            >
              <PencilLine size={13} />
              编辑
            </Button>
          )}
          <AgentDelivery key={p.id} product={p} card={card} history={history} disabled={!!agent.pending} />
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
  const [editingFactId, setEditingFactId] = useState<string>();
  const [editingProduct, setEditingProduct] = useState<ProductEdit>();
  const f = card?.facets;
  const product = card && products(card).find((p) => p.id === selection?.productId);
  const basis = selection?.basis;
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
  const hasSources = !!(originals.length || card?.facts.length);
  const update = (change: { progress?: LiteState; muted?: boolean; dueAt?: number | null }) =>
    work && void run({ op: "update", revision: work.revision, workId: work.id, ...change });
  const close = () => (onClose ? onClose() : agent.focus());
  const title = basis
    ? card?.facts.length
      ? "记忆与依据"
      : "依据"
    : product
      ? "bodyText" in product
        ? "回信草稿"
        : "文件调整预览"
      : f?.advice
        ? "建议"
        : "工作进展";
  const status = stale
    ? "历史版本"
    : card?.state === "handled"
      ? "已处理"
      : work && !unfinished(work)
        ? progress[work.progress]
        : card?.statusBadge || (work && progress[work.progress]);
  const due = card?.dueLabel || work?.dueLabel || (work?.dueAt && date.format(work.dueAt));
  const warning = risk ? (
    <div className={styles.warning} role="alert">
      <AlertTriangle size={14} />
      <span>可能含敏感信息，请核对外发范围。{risk}</span>
    </div>
  ) : null;
  return (
    <div className={"lc " + styles.panel}>
      <div className={styles.top}>
        {(product || basis) && (
          <button
            type="button"
            className="vl-icon-button"
            aria-label="返回概览"
            onClick={() => agent.focus({ workId: selection?.workId, cardId: selection?.cardId })}
          >
            <ChevronLeft size={15} />
          </button>
        )}
        <strong>{title}</strong>
        {(stale || card?.state === "handled") && <span className={styles.meta}>{status}</span>}
        {!stale && (work || card?.state === "open" || card?.state === "prepared") && (
          <FileMenuButton
            label="更多工作操作"
            className="vl-icon-button"
            items={[
              ...(work
                ? [
                    { label: "编辑工作", run: () => setEditingWork(true) },
                    {
                      label: work.muted ? "恢复提醒" : "静音提醒",
                      icon: work.muted ? <Bell size={14} /> : <BellOff size={14} />,
                      run: () => update({ muted: !work.muted }),
                    },
                    ...(unfinished(work)
                      ? [{ label: "取消工作", run: () => update({ progress: "cancelled" }), danger: true }]
                      : []),
                  ]
                : []),
              ...(card && (card.state === "open" || card.state === "prepared")
                ? [
                    {
                      label: card.workId ? "忽略并静音" : "忽略这条建议",
                      run: async () => {
                        if (await run({ op: "dismiss", cardId: card.id })) close();
                      },
                    },
                  ]
                : []),
            ]}
          />
        )}

        {onShowWorkbench && (
          <button
            type="button"
            className="vl-icon-button"
            onClick={onShowWorkbench}
            data-tooltip="切换到本地文件工作台"
            aria-label="切换到本地文件工作台"
          >
            <FolderTree size={15} />
          </button>
        )}
        {onToggle && (
          <button
            type="button"
            className="vl-icon-button"
            onClick={onToggle}
            aria-label={fullscreen ? "恢复分栏" : "放大右栏"}
          >
            {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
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
        />
      ) : (
        <>
          <div className={styles.body} key={basis ? "basis" : "work"}>
            {basis ? (
              <>
                {warning}
                {card?.facts.map((fact) => (
                  <section key={fact.id} className={styles.product}>
                    {editingFactId === fact.id ? (
                      <InlineFactEditor agent={agent} fact={fact} close={() => setEditingFactId(undefined)} />
                    ) : (
                      <>
                        <div>{fact.text}</div>
                        <div className={styles.meta}>
                          适用期 {date.format(fact.validFrom)} 起
                          {fact.invalidAt && "，至 " + date.format(fact.invalidAt)}
                        </div>
                        <div className={styles.meta}>
                          {date.format(fact.createdAt)} 记录
                          {fact.recordedUntil && "，于 " + date.format(fact.recordedUntil) + " 更新"}
                        </div>
                        <Sources list={fact.citations} />
                        {!stale && !fact.recordedUntil && (
                          <div className={styles.inline}>
                            <Button
                              size="sm"
                              disabled={!!agent.pending}
                              onClick={() => setEditingFactId(fact.id)}
                            >
                              更正记忆
                            </Button>
                            {fact.ownerCorrection && (
                              <Button
                                size="sm"
                                disabled={!!agent.pending}
                                onClick={() => void run({ op: "undo", factId: fact.id })}
                              >
                                撤销更正
                              </Button>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </section>
                ))}
                <Sources
                  list={originals.filter(
                    (c) =>
                      !card?.facts.some((fact) =>
                        fact.citations.some((r) => r.originalId === c.originalId && r.quote === c.quote)
                      )
                  )}
                />
              </>
            ) : (
              <>
                {work && editingWork ? (
                  <InlineWorkEditor agent={agent} work={work} close={() => setEditingWork(false)} />
                ) : (
                  <>
                    <div className={styles.titleRow}>
                      <h2>{stale ? card?.title : work?.title || card?.title}</h2>
                      {work && !stale && (
                        <button
                          type="button"
                          className="vl-icon-button"
                          aria-label="内联编辑工作"
                          title="编辑标题与截止时间"
                          disabled={!!agent.pending}
                          onClick={() => setEditingWork(true)}
                        >
                          <PencilLine size={14} />
                        </button>
                      )}
                    </div>
                    <div className={styles.meta}>
                      {status}
                      {due && <time>{due}</time>}
                    </div>
                    {work && !stale && unfinished(work) && (
                      <div className={styles.presetRow} role="group" aria-label="快捷设定截止期">
                        {TIME_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className={styles.presetChip}
                            disabled={!!agent.pending}
                            onClick={() => update({ dueAt: computeRelativePresetAt(preset.id) })}
                          >
                            <Clock3 size={12} />
                            {preset.label}
                          </button>
                        ))}
                        {work.dueAt != null && (
                          <button
                            type="button"
                            className={styles.presetChip}
                            disabled={!!agent.pending}
                            onClick={() => update({ dueAt: null })}
                          >
                            清除截止期
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
                {warning}
                {!stale && work?.note && work.note !== f?.advice?.summary && (
                  <div className={styles.copy}>{work.note}</div>
                )}
                {card?.preparedSummary && !f?.advice?.summary && card.preparedSummary !== work?.note && (
                  <div>{card.preparedSummary}</div>
                )}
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
                {hasSources && (
                  <button
                    type="button"
                    className={styles.link}
                    onClick={() => agent.focus({ ...selection, basis: true })}
                  >
                    {card?.facts.length ? "记忆与依据" : "查看依据"}
                    <ChevronRight size={14} />
                  </button>
                )}
              </>
            )}
          </div>
          {work && !stale && !basis && (
            <div className={styles.foot}>
              <div className={styles.controls}>
                <Button
                  size="sm"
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
