import type { LiteCardView } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  FileSpreadsheet,
  FileText,
  Mail,
  PencilLine,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { AgentDelivery, type useDeliveryHistory } from "./AgentDelivery.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { WorkProduct as Product, WorkProductEdit as ProductEdit } from "./RightAgentWorkEditors.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./LoomiCards.module.css";
import { openCard, productName, Workbook } from "./LoomiProducts.js";

export interface DeliverableCardProps {
  agent: AgentController;
  card: LiteCardView;
  product: Product;
  history: ReturnType<typeof useDeliveryHistory>;
  editProduct: (e: ProductEdit) => void;
  orderLabel?: string;
  focused?: boolean;
  synced?: boolean;
  collapsible?: boolean;
}

export function DeliverableCard({
  agent,
  card,
  product: p,
  history,
  editProduct,
  orderLabel,
  focused = false,
  synced = false,
  collapsible = false,
}: DeliverableCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [resolvedAttNames, setResolvedAttNames] = useState<Record<string, string>>({});
  const draft = "bodyText" in p;
  const attachmentRefsKey = draft && p.attachmentRefs?.length ? p.attachmentRefs.join(",") : "";
  useEffect(() => {
    if (!attachmentRefsKey) return;
    const refs = attachmentRefsKey.split(",");
    const missing = refs.filter((ref) => {
      const cit = card.citations.find((c) => c.originalId === ref);
      return !(cit?.title || cit?.locator);
    });
    if (!missing.length) return;
    const listFn = tryGetVeloomClient()?.loom2?.listAttachableFiles;
    if (!listFn) return;
    let alive = true;
    void listFn(card.domain)
      .then((files) => {
        if (!alive) return;
        const map: Record<string, string> = {};
        for (const f of files) map[f.originalId] = f.name;
        setResolvedAttNames(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [attachmentRefsKey, card.citations, card.domain]);
  const isSheet = !draft && p.intent.op === "move_detail";
  const current = card.state === "open" || card.state === "prepared";
  const rewrite = !draft && p.intent.op === "replace_text" ? p.intent : undefined;
  const linkedOption =
    !draft && p.optionId ? card.facets.advice?.options?.find((o) => o.id === p.optionId) : undefined;
  const selectableOption =
    linkedOption && linkedOption.id !== card.facets.chosenOptionId ? linkedOption : undefined;
  const activeOption =
    card.facets.chosenOptionId && card.facets.advice?.options?.length
      ? card.facets.advice.options.find((o) => o.id === card.facets.chosenOptionId)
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

  const cardClasses = [
    cardStyles.card,
    insp.paneCard,
    focused ? insp.cardFocused : "",
    synced ? insp.cardSynced : "",
  ]
    .filter(Boolean)
    .join(" ");

  const cardHeading = draft
    ? orderLabel || (p.channel === "plugin" ? "消息草稿" : "回信草稿")
    : productName(card, p);

  const isOpen = !collapsible || !collapsed;

  return (
    <article className={cardClasses} data-deliverable-id={p.id}>
      <div className={cardStyles.head}>
        <span
          className={`${cardStyles.icon} ${draft ? cardStyles.toneComm : cardStyles.toneSheet}`}
          aria-hidden="true"
        >
          {draft ? <Mail size={15} /> : isSheet ? <FileSpreadsheet size={15} /> : <FileText size={15} />}
        </span>

        <div className={cardStyles.headMain}>
          <button type="button" className={cardStyles.titleBtn} onClick={() => openCard(agent, card, p.id)}>
            <span className={insp.cardTitle}>{cardHeading}</span>
          </button>
          <div className={cardStyles.metaRow}>
            <span className={cardStyles.tag}>
              v{p.revision}
              {p.edited && " · 已编辑"}
            </span>
            {draft ? (
              <>
                <span className={`${cardStyles.tag} ${cardStyles.tagAccent}`}>
                  <span className={cardStyles.statusDot} />
                  {activeOption
                    ? `随「${activeOption.title}」联动`
                    : p.channel === "plugin"
                      ? "消息"
                      : "邮件"}
                </span>
                {current && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>
                    {p.deliveryAvailable === false || (!p.sourceRef && (!p.recipient || !p.deliveryAvailable))
                      ? "仅草稿"
                      : "待核对发送"}
                  </span>
                )}
              </>
            ) : (
              <>
                <span
                  className={`${cardStyles.tag} ${p.verified ? cardStyles.tagSuccess : cardStyles.tagWarn}`}
                >
                  <span className={cardStyles.statusDot} />
                  {p.verified ? "已独立核验" : "待核验"}
                </span>
                {linkedOption && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagPurple}`}>
                    方案：{linkedOption.title}
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        {collapsible && (
          <div className={cardStyles.headTools}>
            <button
              type="button"
              className={cardStyles.iconBtn}
              aria-expanded={isOpen}
              aria-label={isOpen ? `折叠 ${cardHeading}` : `展开 ${cardHeading}`}
              title={isOpen ? "折叠卡片" : "展开卡片"}
              onClick={() => setCollapsed((v) => !v)}
            >
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          </div>
        )}
      </div>

      {isOpen && (
        <>
          <div className={cardStyles.body}>
            {draft ? (
              <>
                <dl className={cardStyles.kvBox}>
                  <dt>收件人</dt>
                  <dd>
                    <button
                      type="button"
                      className={cardStyles.titleBtn}
                      onClick={() => openCard(agent, card, p.id)}
                    >
                      <bdi>{p.recipient || "待核对"}</bdi>
                    </button>
                  </dd>
                  <dt>主题</dt>
                  <dd>
                    <button
                      type="button"
                      className={cardStyles.titleBtn}
                      onClick={() => openCard(agent, card, p.id)}
                    >
                      {productName(card, p)}
                    </button>
                  </dd>
                  {p.cc && p.cc.length > 0 && (
                    <>
                      <dt>抄送</dt>
                      <dd>
                        <bdi dir="ltr">{p.cc.join("、")}</bdi>
                      </dd>
                    </>
                  )}
                  {p.taskMeta && (p.taskMeta.assignee || p.taskMeta.dueAt || p.taskMeta.tasklist) && (
                    <>
                      <dt>任务信息</dt>
                      <dd>
                        {[
                          p.taskMeta.assignee ? `负责人 ${p.taskMeta.assignee}` : "",
                          p.taskMeta.dueAt ? `截止 ${p.taskMeta.dueAt}` : "",
                          p.taskMeta.tasklist ? `清单 ${p.taskMeta.tasklist}` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </dd>
                    </>
                  )}
                </dl>
                <div className={insp.draftCopy}>{p.bodyText}</div>
                {p.attachmentRefs && p.attachmentRefs.length > 0 && (
                  <div className={insp.attachRow}>
                    {p.attachmentRefs.map((ref) => {
                      const cit = card.citations.find((c) => c.originalId === ref);
                      const fallbackName = cit?.locator?.split(/[\\/]/).pop();
                      const label =
                        cit?.title || fallbackName || resolvedAttNames[ref] || `附件 ${ref.slice(0, 8)}`;
                      return (
                        <span key={ref} className={insp.attachChip}>
                          <FileText size={12} />
                          <span>{label}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className={insp.proofBox}>
                  {rewrite ? (
                    <div className={cardStyles.diffBox} role="group" aria-label="文件修改对比">
                      <div className={cardStyles.diffDel}>− {rewrite.before}</div>
                      <div className={cardStyles.diffAdd}>+ {rewrite.after}</div>
                    </div>
                  ) : p.verified && p.workbook ? (
                    <>
                      <Workbook plan={p} />
                      <details className={insp.proofDetails}>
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
              </>
            )}
          </div>

          <div className={cardStyles.foot}>
            {current && (
              <div className={insp.cardFootMeta}>
                {draft
                  ? "草稿，发送前请核对收件人与内容"
                  : selectableOption
                    ? "选用后仅更新方案，不会改动文件"
                    : "仅预览，应用前请核对原文件"}
              </div>
            )}
            <div className={insp.cardFootBar}>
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
                {current && selectableOption && (
                  <Button
                    size="sm"
                    variant="secondary"
                    title="仅更新方案，不会改动文件"
                    disabled={!!agent.pending}
                    onClick={() =>
                      void agent.run({ op: "choose", cardId: card.id, optionId: selectableOption.id })
                    }
                  >
                    选用「{selectableOption.title}」方案
                  </Button>
                )}
                <AgentDelivery
                  key={p.id}
                  product={p}
                  card={card}
                  history={history}
                  disabled={!!agent.pending}
                />
              </div>
            </div>
          </div>
        </>
      )}
    </article>
  );
}
