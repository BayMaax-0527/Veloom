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

const PROGRESS_TEXT: Record<LiteState, string> = {
  open: "待处理",
  acknowledged: "已知悉",
  in_progress: "进行中",
  done: "已完成",
  cancelled: "已取消",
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
    <section className={`${styles.card} ${styles.cardWide}`} aria-label={`汇总 ${cards.length} 项`}>
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneDecide}`}>
          <ListChecks size={15} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>本次整理 · {cards.length} 项重点</span>
          <div className={styles.metaRow}>
            <span>待办可原地勾选，点击条目在右栏展开</span>
          </div>
        </div>
      </div>

      {showFilters && (
        <div className={styles.filterBar} role="toolbar" aria-label="简报筛选">
          {(
            [
              ["all", "全部", counts.all],
              ["todo", "待办", counts.todo],
              ["deliverables", "草稿与表", counts.deliverables],
              ["advice", "建议", counts.advice],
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
                  aria-label={done ? `重新打开 ${card.title}` : `完成 ${card.title}`}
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
                    {allProducts.length > 0 && <span>{allProducts.length} 份材料</span>}
                    <Risk compact risk={risk} />
                  </span>
                )}
              </button>
              {done ? (
                <span className={`${styles.tag} ${styles.tagSuccess}`}>已完成</span>
              ) : firstDraft ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
                  onClick={() => openCard(agent, card, firstDraft.id)}
                >
                  核对
                </button>
              ) : firstPlan ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
                  onClick={() => openCard(agent, card, firstPlan.id)}
                >
                  核对
                </button>
              ) : firstEvent?.conflict ? (
                <span className={`${styles.tag} ${styles.tagWarn}`}>冲突</span>
              ) : optionCount > 0 ? (
                <span className={`${styles.tag} ${styles.tagPurple}`}>{optionCount} 选 1</span>
              ) : isWaiting ? (
                <span className={`${styles.tag} ${styles.tagWarn}`}>跟进中</span>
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
          <span className={styles.footHint}>点击任意条目查看详情与依据</span>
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
            一起安排这 {cards.length} 项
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
              <span>{product.channel === "plugin" ? "消息草稿" : "邮件草稿"}</span>
              {product.recipient && <bdi>{product.recipient}</bdi>}
            </>
          ) : (
            <span>{product.verified ? "已独立核验" : "文件修订预览"}</span>
          )}
        </span>
      </button>
      <button
        type="button"
        className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
        onClick={() => openCard(agent, card, product.id)}
      >
        {isDraft ? "审阅" : "核对"}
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
      ? PROGRESS_TEXT[work.progress]
      : !current
        ? card.state === "superseded"
          ? "历史版本"
          : "已处理"
        : card.statusBadge || "待处理";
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
      ? `主题：${singleDraft.subject}\n\n${singleDraft.bodyText}`
      : singleDraft.bodyText;
    try {
      await navigator.clipboard.writeText(content);
      pushFloatingToast("已复制回信草稿", { tone: "success" });
    } catch {
      pushFloatingToast("复制失败，请手动选中复制", { tone: "error" });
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
              aria-label={done ? `重新打开 ${card.title}` : `完成 ${card.title}`}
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
                  {singleDraft.channel === "plugin" ? "消息草稿" : "邮件草稿"}
                </span>
              )}
              {singlePlan && (
                <span className={`${styles.tag} ${singlePlan.verified ? styles.tagSuccess : styles.tagWarn}`}>
                  {singlePlan.verified ? "已独立核验" : "待核验"}
                </span>
              )}
              {count > 1 && verifiedPlanCount > 0 && (
                <span className={`${styles.tag} ${styles.tagSuccess}`}>
                  <span className={styles.statusDot} />
                  {verifiedPlanCount} 份已校验
                </span>
              )}
              {count > 1 && draftCount > 0 && (
                <span className={`${styles.tag} ${styles.tagWarn}`}>{draftCount} 份待核对发送</span>
              )}
              {count > 1 && verifiedPlanCount === 0 && draftCount === 0 && (
                <span className={`${styles.tag} ${styles.tagAccent}`}>{count} 份材料</span>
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
              <span>{card.domain === "personal" ? "个人" : "工作"}</span>
            </div>
          </div>

          {work && unfinished(work) && (
            <div className={styles.headTools}>
              <button
                type="button"
                className={`${styles.iconBtn}${work.muted ? ` ${styles.iconBtnMuted}` : ""}`}
                aria-label={work.muted ? "恢复提醒" : "静音提醒"}
                aria-pressed={work.muted}
                title={work.muted ? "已静音，点击恢复提醒" : "静音提醒"}
                disabled={!!agent.pending}
                onClick={() => updateWork({ muted: !work.muted })}
              >
                {work.muted ? <BellOff size={14} /> : <Bell size={14} />}
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={`在右栏查看 ${card.title}`}
                title="在右栏编辑与查看详情"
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
                <div className={styles.options} role="group" aria-label="建议方案">
                  {advice.options.map((o) => {
                    const selected = chosenOptionId === o.id;
                    return (
                      <button
                        key={o.id}
                        type="button"
                        aria-pressed={selected}
                        className={styles.option}
                        disabled={!!agent.pending || selected}
                        title="只更新方案，文件和回信需要另行确认"
                        onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
                      >
                        <span className={styles.radioDot} aria-hidden="true" />
                        <span className={styles.optionTitle}>{o.title}</span>
                        {selected && <span className={styles.optionBadge}>已选</span>}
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
                      <dt>收件人</dt>
                      <dd>
                        <bdi>{singleDraft.recipient}</bdi>
                      </dd>
                    </>
                  )}
                  <dt>主题</dt>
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
                      <dt>抄送</dt>
                      <dd>
                        <bdi dir="ltr">{singleDraft.cc.join("、")}</bdi>
                      </dd>
                    </>
                  )}
                  {singleDraft.attachmentRefs && singleDraft.attachmentRefs.length > 0 && (
                    <>
                      <dt>附件</dt>
                      <dd>{singleDraft.attachmentRefs.length} 个空间文件</dd>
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
                <span>可能含敏感信息：{risk}</span>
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
                复制草稿
              </button>
            )}
            {work && unfinished(work) && !singleDraft && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: "cancelled" })}
              >
                取消工作
              </button>
            )}
            {count > 2 && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => openCard(agent, card)}
              >
                查看全部 {count} 份
              </button>
            )}
          </div>
          <div className={styles.footRight}>
            <button type="button" className={styles.btn} onClick={() => openCard(agent, card)}>
              详情与依据
              <ChevronRight size={13} />
            </button>
            {singleDraft ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => openCard(agent, card, singleDraft.id)}
              >
                审阅草稿
              </button>
            ) : singlePlan ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => openCard(agent, card, singlePlan.id)}
              >
                核对改动
              </button>
            ) : count === 0 && isTodo && work ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSoft}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: done ? "open" : "done" })}
              >
                {done ? "重新打开" : "标记完成"}
              </button>
            ) : count === 0 && isWaiting && work ? (
              <button
                type="button"
                className={`${styles.btn} ${done ? styles.btnSoft : styles.btnPrimary}`}
                disabled={!!agent.pending}
                onClick={() => updateWork({ progress: done ? "open" : "done" })}
              >
                {done ? "重新打开" : "已收到 · 完成"}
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
