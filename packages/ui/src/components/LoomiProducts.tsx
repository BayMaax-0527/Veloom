import { formatLocaleNumber } from "@veloom/shared/I18n.js";
import { ChevronRight, FileSpreadsheet, FileText, LockKeyhole, Mail } from "lucide-react";
import type { LiteCardView, LiteFilePlan, LiteReplyDraft } from "@veloom/shared/LoomLite";
import type { AgentController } from "../app/UseProactiveAgent.js";
import styles from "./LoomiProducts.module.css";

export type Product = LiteReplyDraft | LiteFilePlan;
export const products = (card: LiteCardView): Product[] => [
  ...(card.facets.filePlans ?? []),
  ...(card.facets.replyDrafts ?? []),
];
export function productName(card: LiteCardView, product: Product) {
  if ("bodyText" in product) return product.subject || "回信";
  const source = card.citations.find((c) => c.originalId === product.fileRef);
  return source?.title || product.title || "文件修订";
}
export function ProductIcon({ product }: { product: Product }) {
  const draft = "bodyText" in product;
  const sheet = !draft && product.intent.op === "move_detail";
  const Icon = draft ? Mail : sheet ? FileSpreadsheet : FileText;
  return (
    <span className={styles.icon} data-sheet={sheet || undefined}>
      <Icon size={17} strokeWidth={1.75} />
    </span>
  );
}
export function openCard(agent: AgentController, card: LiteCardView, productId?: string, basis = false) {
  agent.focus({ workId: card.workId, cardId: card.id, productId, basis });
}
export function Risk({ risk, compact = false }: { risk?: string; compact?: boolean }) {
  return risk ? (
    <span className={styles.risk} title={compact ? risk : undefined}>
      <LockKeyhole size={12} />
      {compact ? "敏感" : risk}
    </span>
  ) : null;
}
const formatSheetNumber = (value: number) => formatLocaleNumber(value, { maximumSignificantDigits: 21 });
export function Workbook({ plan, compact = false }: { plan: LiteFilePlan; compact?: boolean }) {
  const book = plan.verified && plan.workbook;
  if (!book) return null;
  const { row, source, destination, cells, totals } = book;
  const [sum] = totals;
  return (
    <span className={styles.proof}>
      {compact ? (
        <>
          {sum && (
            <span className={styles.line}>
              <span>{source}</span>
              <span>{sum.label}</span>
              <b>{formatSheetNumber(sum.remaining)}</b>
            </span>
          )}
          <span className={styles.line}>
            <span>{destination}</span>
            <span>{sum ? sum.label : "原第 " + row + " 行"}</span>
            <b>{sum ? formatSheetNumber(sum.moved) : cells[0]?.value}</b>
          </span>
        </>
      ) : (
        <>
          <strong>
            {source} 第 {row} 行 → {destination}
          </strong>
          {totals.map((t, i) => (
            <span className={styles.total} key={i}>
              <span>{t.label}</span>
              <b>
                <span>{formatSheetNumber(t.before)}</span>
                <span>= {formatSheetNumber(t.remaining)}</span>
                <span>+ {formatSheetNumber(t.moved)}</span>
              </b>
            </span>
          ))}
          {cells.map((cell, i) => (
            <span className={styles.cell} key={i}>
              <span>{cell.label}</span>
              <b>{cell.value}</b>
            </span>
          ))}
        </>
      )}
    </span>
  );
}
export function LoomiProducts({
  card,
  agent,
  detail = false,
}: {
  card: LiteCardView;
  agent: AgentController;
  detail?: boolean;
}) {
  const all = products(card);
  const firstDraft = card.facets.replyDrafts?.[0];
  const shown =
    detail || all.length <= 2 ? all : [all[0], firstDraft && firstDraft !== all[0] ? firstDraft : all[1]];
  const risk = card.facets.sensitive || agent.view?.work.find((w) => w.id === card.workId)?.sensitive;
  const historical = card.state === "superseded" || card.state === "handled";
  if (!all.length) return null;
  return (
    <div className={styles.group} data-detail={detail || undefined}>
      {!detail && (risk || historical) && (
        <div className={styles.caption}>
          <Risk risk={risk} />
          {historical && (card.state === "handled" ? "已处理" : "历史版本")}
        </div>
      )}
      {shown.map((product, i) => {
        const draft = "bodyText" in product;
        const title = productName(card, product);
        return (
          <button
            className={styles.object}
            data-file={!draft || undefined}
            key={product.id}
            type="button"
            aria-pressed={agent.card?.id === card.id && agent.selection?.productId === product.id}
            onClick={() => openCard(agent, card, product.id)}
          >
            <span className={styles.name}>
              <ProductIcon product={product} />
              <span>
                {draft && product.recipient && (
                  <span className={styles.recipient}>{product.recipient} · </span>
                )}
                {title}
              </span>
              <small>{draft ? "草稿" : product.verified ? "预览" : "待核验"}</small>
              <ChevronRight size={14} />
            </span>
            {!draft && !detail && i === 0 && <Workbook plan={product} compact />}
          </button>
        );
      })}
    </div>
  );
}
