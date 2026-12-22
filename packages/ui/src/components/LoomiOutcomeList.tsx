import { t as translate } from "@veloom/shared/I18n.js";
import type { LiteArtifactView, LiteCardView } from "@veloom/shared/LoomLite";
import { Calendar, ChevronRight, FileSpreadsheet, FileText, ShieldCheck } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import styles from "./LoomiCards.module.css";
import { openCard } from "./LoomiProducts.js";

export function artifactLabel(artifact: LiteArtifactView) {
  if (artifact.kind === "mindmap") return translate("lc.outcome.mindmap");
  if (artifact.kind === "html") return translate("lc.outcome.htmlView");
  const suffix = artifact.filePath?.match(/\.([a-z\d]{1,9})$/i)?.[1];
  return suffix ? translate("lc.outcome.extFile", { ext: suffix.toUpperCase() }) : translate("lc.document");
}

export function outcomeItems(card: LiteCardView) {
  const { tables, events, artifacts } = card.facets;
  return [
    ...(tables ?? []).map((item) => ({
      item,
      Icon: FileSpreadsheet,
      label: translate("lc.tableRows", { count: item.totalRows ?? item.rows.length }),
    })),
    ...(events ?? []).map((item) => ({
      item,
      Icon: Calendar,
      label: item.conflict ? translate("lc.eventConflict") : translate("lc.eventProposal"),
    })),
    ...(artifacts ?? []).map((item) => ({ item, Icon: FileText, label: artifactLabel(item) })),
  ];
}

export function LoomiOutcomeList({
  card,
  agent,
  overview = false,
}: {
  card: LiteCardView;
  agent: AgentController;
  overview?: boolean;
}) {
  const { t } = useT();
  const items = outcomeItems(card);
  const { confirm } = card.facets;
  if (!items.length && !confirm) return null;
  return (
    <div className={styles.sublist}>
      {items.map(({ item, Icon, label }) => (
        <div className={styles.subitem} key={item.id}>
          <span className={styles.subIcon}>
            <Icon size={14} />
          </span>
          <button
            type="button"
            className={styles.subMain}
            onClick={() => openCard(agent, card, item.id)}
            aria-pressed={agent.card?.id === card.id && agent.selection?.productId === item.id}
          >
            <span className={styles.subTitle}>{item.title}</span>
            <span className={styles.subMeta}>
              {label}
              {item.revision !== undefined && " · v" + item.revision}
              {"edited" in item && item.edited && t("lc.outcome.editedSuffix")}
            </span>
          </button>
          <ChevronRight size={13} />
        </div>
      ))}
      {confirm && (
        <div className={styles.subitem}>
          <span className={styles.subIcon}>
            <ShieldCheck size={14} />
          </span>
          {overview ? (
            <div className={styles.subMain}>
              <strong className={styles.subTitle}>{confirm.title}</strong>
              {confirm.subtitle && <span className={styles.subMeta}>{confirm.subtitle}</span>}
              {confirm.impacts.map((row, index) => (
                <span key={index} className={styles.subMeta}>
                  {row.label} · {row.value}
                </span>
              ))}
            </div>
          ) : (
            <button type="button" className={styles.subMain} onClick={() => openCard(agent, card)}>
              <span className={styles.subTitle}>{confirm.title}</span>
              <span className={styles.subMeta}>{t("lc.outcome.viewImpact")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function VersionLinks({ agent, card }: { agent: AgentController; card: LiteCardView }) {
  const { t } = useT();
  const cards = agent.view?.cards ?? [];
  const previous = cards.find(
    (c) =>
      c.id === card.facets.execution?.previousCardId && c.domain === card.domain && c.state !== "dismissed"
  );
  const seen = new Set([card.id]);
  let latest = card;
  while (true) {
    const next = cards
      .filter(
        (c) =>
          c.domain === card.domain &&
          c.facets.execution?.previousCardId === latest.id &&
          c.state !== "dismissed" &&
          !seen.has(c.id)
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!next) break;
    latest = next;
    seen.add(next.id);
  }
  function focus(target: LiteCardView) {
    const productId = agent.selection?.productId;
    const matches =
      outcomeItems(target).some(({ item }) => item.id === productId) ||
      target.facets.replyDrafts?.some((item) => item.id === productId) ||
      target.facets.filePlans?.some((item) => item.id === productId);
    openCard(agent, target, matches ? productId : undefined);
  }
  if (!previous && latest === card && !card.facets.execution?.previousCardId) return null;
  return (
    <div className={styles.footLeft}>
      {previous ? (
        <button type="button" className={styles.btn} onClick={() => focus(previous)}>
          {t("lc.outcome.prevVersion")}
        </button>
      ) : (
        card.facets.execution?.previousCardId && (
          <span className={styles.footHint}>{t("lc.outcome.prevNotLoaded")}</span>
        )
      )}
      {latest !== card && (
        <button type="button" className={styles.btn} onClick={() => focus(latest)}>
          {t("lc.outcome.viewNewer")}
        </button>
      )}
    </div>
  );
}
