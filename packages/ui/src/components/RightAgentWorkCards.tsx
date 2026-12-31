import type { LiteCardView } from "@veloom/shared/LoomLite";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FileSpreadsheet,
  FileText,
  Mail,
  PencilLine,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { AgentDelivery, type useDeliveryHistory } from "./AgentDelivery.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { copyRichMarkdownToClipboard } from "./markdown/RichClipboardCopy.js";
import type { WorkProduct as Product, WorkProductEdit as ProductEdit } from "./RightAgentWorkEditors.js";
import insp from "./RightAgentWorkInspector.module.css";
import cardStyles from "./LoomiCards.module.css";
import { isWorkbookPlanOp, openCard, productName, Workbook } from "./LoomiProducts.js";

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
  const { t } = useT();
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
  const isSheet = !draft && isWorkbookPlanOp(p.intent.op);
  const current = card.state === "open" || card.state === "prepared";
  const rewrite = !draft && p.intent.op === "replace_text" ? p.intent : undefined;
  const hunks = !draft && p.intent.op === "replace_hunks" ? p.intent.hunks : undefined;
  const linkedOption =
    !draft && p.optionId ? card.facets.advice?.options?.find((o) => o.id === p.optionId) : undefined;
  const selectableOption =
    linkedOption && linkedOption.id !== card.facets.chosenOptionId ? linkedOption : undefined;
  const activeOption =
    card.facets.chosenOptionId && card.facets.advice?.options?.length
      ? card.facets.advice.options.find((o) => o.id === card.facets.chosenOptionId)
      : undefined;

  async function copyReplyDraft(mode: "rich" | "raw" = "rich") {
    if (!draft) return;
    const content = p.subject
      ? t("dr.card.copyWithSubject", { subject: p.subject, body: p.bodyText })
      : p.bodyText;
    const ok = await copyRichMarkdownToClipboard(content, mode);
    if (ok) {
      pushFloatingToast(mode === "raw" ? t("dr.card.draftCopiedRaw") : t("dr.card.draftCopied"), {
        tone: "success",
      });
      if (p.edited) {
        void agent.run({
          op: "recordDraftAdopted",
          cardId: card.id,
          productId: p.id,
          revision: p.revision,
        });
      }
    } else {
      pushFloatingToast(t("dr.card.copyFailedManual"), { tone: "error" });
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
    ? orderLabel || (p.channel === "plugin" ? t("dr.messageDraft") : t("dr.replyDraft"))
    : productName(card, p);

  const isOpen = !collapsible || !collapsed;

  return (
    <article className={cardClasses} data-deliverable-id={p.id}>
      <div className={cardStyles.head}>
        <span
          className={`${cardStyles.icon} ${draft ? cardStyles.toneComm : isSheet ? cardStyles.toneSheet : cardStyles.toneDoc}`}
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
              {p.edited && t("dr.editedSuffix")}
            </span>
            {draft ? (
              <>
                <span className={`${cardStyles.tag} ${cardStyles.tagAccent}`}>
                  <span className={cardStyles.statusDot} />
                  {activeOption
                    ? t("dr.card.linkedWithOption", { title: activeOption.title })
                    : p.channel === "plugin"
                      ? t("dr.card.channelMsg")
                      : t("dr.card.channelMail")}
                </span>
                {current && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagWarn}`}>
                    {p.deliveryAvailable === false || (!p.sourceRef && (!p.recipient || !p.deliveryAvailable))
                      ? t("dr.card.draftOnly")
                      : t("dr.card.pendingVerifySend")}
                  </span>
                )}
              </>
            ) : (
              <>
                <span
                  className={`${cardStyles.tag} ${p.verified ? cardStyles.tagSuccess : cardStyles.tagWarn}`}
                >
                  <span className={cardStyles.statusDot} />
                  {p.verified ? t("dr.card.independentlyVerified") : t("dr.card.unverified")}
                </span>
                {linkedOption && (
                  <span className={`${cardStyles.tag} ${cardStyles.tagPurple}`}>
                    {t("dr.card.optionBadge", { title: linkedOption.title })}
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
              aria-label={
                isOpen
                  ? t("dr.card.collapseAria", { title: cardHeading })
                  : t("dr.card.expandAria", { title: cardHeading })
              }
              title={isOpen ? t("dr.card.collapseTitle") : t("dr.card.expandTitle")}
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
                  <dt>{t("dr.field.recipient")}</dt>
                  <dd>
                    <button
                      type="button"
                      className={cardStyles.titleBtn}
                      onClick={() => openCard(agent, card, p.id)}
                    >
                      <bdi>{p.recipient || t("dr.card.pendingCheck")}</bdi>
                    </button>
                  </dd>
                  <dt>{t("dr.field.subject")}</dt>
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
                      <dt>{t("dr.card.ccShort")}</dt>
                      <dd>
                        <bdi dir="ltr">{p.cc.join(t("dr.listSep"))}</bdi>
                      </dd>
                    </>
                  )}
                  {p.taskMeta && (p.taskMeta.assignee || p.taskMeta.dueAt || p.taskMeta.tasklist) && (
                    <>
                      <dt>{t("dr.card.taskInfo")}</dt>
                      <dd>
                        {[
                          p.taskMeta.assignee
                            ? t("dr.card.taskAssignee", { value: p.taskMeta.assignee })
                            : "",
                          p.taskMeta.dueAt ? t("dr.card.taskDue", { value: p.taskMeta.dueAt }) : "",
                          p.taskMeta.tasklist ? t("dr.card.taskList", { value: p.taskMeta.tasklist }) : "",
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
                        cit?.title ||
                        fallbackName ||
                        resolvedAttNames[ref] ||
                        t("dr.card.attFallback", { id: ref.slice(0, 8) });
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
                    <div className={cardStyles.diffBox} role="group" aria-label={t("dr.file.diffAria")}>
                      <div className={cardStyles.diffDel}>− {rewrite.before}</div>
                      {rewrite.after !== "" && <div className={cardStyles.diffAdd}>+ {rewrite.after}</div>}
                    </div>
                  ) : hunks ? (
                    <div className={cardStyles.diffBox} role="group" aria-label={t("dr.file.diffAria")}>
                      {hunks.map((h, idx) => (
                        <div key={idx}>
                          <div className={cardStyles.diffDel}>− {h.before}</div>
                          {h.after !== "" && <div className={cardStyles.diffAdd}>+ {h.after}</div>}
                        </div>
                      ))}
                    </div>
                  ) : p.verified && p.workbook ? (
                    <>
                      <Workbook plan={p} />
                      <details className={insp.proofDetails}>
                        <summary>{t("dr.card.checkRowsFormulas")}</summary>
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
                    <span>{p.error || t("dr.card.fileNotVerified")}</span>
                  </div>
                )}
              </>
            )}
          </div>

          <div className={cardStyles.foot}>
            {current && (
              <div className={insp.cardFootMeta}>
                {draft
                  ? t("dr.card.footDraftHint")
                  : selectableOption
                    ? t("dr.card.footOptionHint")
                    : t("dr.card.footPreviewHint")}
              </div>
            )}
            <div className={insp.cardFootBar}>
              <div className={insp.footGroup}>
                {draft && (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => void copyReplyDraft("rich")}>
                      <Copy size={13} />
                      {t("dr.card.copyDraft")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t("dr.card.copyRawMarkdown")}
                      aria-label={t("dr.card.copyRawMarkdown")}
                      onClick={() => void copyReplyDraft("raw")}
                    >
                      <Code2 size={13} aria-hidden="true" />
                    </Button>
                  </>
                )}
                {current && (draft || rewrite) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!!agent.pending}
                    onClick={() => editProduct({ product: p, cardId: card.id })}
                  >
                    <PencilLine size={13} />
                    {t("dr.edit")}
                  </Button>
                )}
              </div>
              <div className={insp.footGroup}>
                {current && selectableOption && (
                  <Button
                    size="sm"
                    variant="secondary"
                    title={t("dr.card.chooseOptionTooltip")}
                    disabled={!!agent.pending}
                    onClick={() =>
                      void agent.run({ op: "choose", cardId: card.id, optionId: selectableOption.id })
                    }
                  >
                    {t("dr.card.chooseOptionBtn", { title: selectableOption.title })}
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
