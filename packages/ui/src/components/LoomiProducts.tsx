import { formatLocaleNumber, t as translate } from "@veloom/shared/I18n.js";
import type { LiteCardView, LiteFilePlan, LiteReplyDraft } from "@veloom/shared/LoomLite";
import { ChevronRight, FileSpreadsheet, FileText, LockKeyhole, Mail } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import styles from "./LoomiProducts.module.css";

export type Product = LiteReplyDraft | LiteFilePlan;
export const products = (card: LiteCardView): Product[] => [
  ...(card.facets.filePlans ?? []),
  ...(card.facets.replyDrafts ?? []),
];
export function productName(card: LiteCardView, product: Product) {
  if ("bodyText" in product) return product.subject || translate("lc.prod.replyFallback");
  const source = card.citations.find((c) => c.originalId === product.fileRef);
  return source?.title || product.title || translate("lc.prod.fileRevFallback");
}
export function isWorkbookPlanOp(op: LiteFilePlan["intent"]["op"]): boolean {
  return op === "move_detail" || op === "update_cells" || op === "append_detail_row";
}
export function ProductIcon({ product }: { product: Product }) {
  const draft = "bodyText" in product;
  const sheet = !draft && isWorkbookPlanOp(product.intent.op);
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
  const { t } = useT();
  return risk ? (
    <span className={styles.risk} title={compact ? risk : undefined}>
      <LockKeyhole size={12} />
      {compact ? t("lc.sensitiveShort") : risk}
    </span>
  ) : null;
}
const formatSheetNumber = (value: number) => formatLocaleNumber(value, { maximumSignificantDigits: 21 });
const formatSheetDelta = (delta: number) =>
  delta > 0 ? `+${formatSheetNumber(delta)}` : delta < 0 ? `−${formatSheetNumber(Math.abs(delta))}` : "0";
export function Workbook({ plan, compact = false }: { plan: LiteFilePlan; compact?: boolean }) {
  const { t } = useT();
  const book = plan.verified && plan.workbook;
  if (!book) return null;
  const { row, source, destination, cells, totals } = book;
  const [sum] = totals;
  const op = plan.intent.op;
  const isMove = op === "move_detail";
  const isAppend = op === "append_detail_row";
  return (
    <span className={styles.proof}>
      {compact ? (
        isMove ? (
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
              <span>{sum ? sum.label : t("lc.prod.origRow", { row })}</span>
              <b>{sum ? formatSheetNumber(sum.moved) : cells[0]?.value}</b>
            </span>
          </>
        ) : (
          <>
            <span className={styles.line}>
              <span>{source}</span>
              <span>
                {isAppend ? t("lc.prod.rowAppendedShort", { row }) : t("lc.prod.rowUpdatedShort", { row })}
              </span>
              {cells[0] && <b>{cells[0].value}</b>}
            </span>
            {sum && (
              <span className={styles.line}>
                <span>{sum.label}</span>
                <b>
                  {formatSheetNumber(sum.before)} → {formatSheetNumber(sum.remaining)} (
                  {formatSheetDelta(sum.remaining - sum.before)})
                </b>
              </span>
            )}
          </>
        )
      ) : (
        <>
          <strong>
            {isMove
              ? t("lc.prod.rowMove", { source, row, destination })
              : isAppend
                ? t("lc.prod.rowAppend", { source, row })
                : t("lc.prod.cellsUpdate", { source, row })}
          </strong>
          {totals.map((item, i) => {
            const delta = item.remaining - item.before;
            return (
              <span className={styles.total} key={i}>
                <span>{item.label}</span>
                <b>
                  <span>{formatSheetNumber(item.before)}</span>
                  {isMove ? (
                    <>
                      <span>= {formatSheetNumber(item.remaining)}</span>
                      <span>+ {formatSheetNumber(item.moved)}</span>
                    </>
                  ) : (
                    <>
                      <span>→ {formatSheetNumber(item.remaining)}</span>
                      <span>({formatSheetDelta(delta)})</span>
                    </>
                  )}
                </b>
              </span>
            );
          })}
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
  const { t } = useT();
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
          {historical && (card.state === "handled" ? t("lc.handled") : t("lc.historicalVersion"))}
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
              <small>
                {draft ? t("lc.draft") : product.verified ? t("common.preview") : t("lc.pendingVerify")}
              </small>
              <ChevronRight size={14} />
            </span>
            {!draft && !detail && i === 0 && <Workbook plan={product} compact />}
          </button>
        );
      })}
    </div>
  );
}
