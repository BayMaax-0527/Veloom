import type { LiteCardView, LiteDomain, LiteSupplementCandidate } from "@veloom/shared/LoomLite";
import { FileText } from "lucide-react";
import { Fragment } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiCards.module.css";

export function supplementCandidatesOf(card: LiteCardView): LiteSupplementCandidate[] {
  const list = card.supplementCandidates ?? card.facets.supplementCandidates ?? [];
  if (card.state !== "open" && card.state !== "prepared") return [];
  return list.slice(0, 3);
}

interface SupplementOfferGroup {
  groupKey: string;
  code?: string;
  domain?: LiteDomain;
  items: LiteSupplementCandidate[];
}

function groupCandidatesByOffer(candidates: readonly LiteSupplementCandidate[]): SupplementOfferGroup[] {
  const groups = new Map<string, SupplementOfferGroup>();
  for (const item of candidates) {
    const groupKey = item.code ? `code:${item.code}` : `id:${item.id}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(groupKey, {
        groupKey,
        code: item.code,
        domain: item.domain,
        items: [item],
      });
    }
  }
  return [...groups.values()];
}

export function LoomiSupplementCandidates({ card, agent }: { card: LiteCardView; agent: AgentController }) {
  const { t } = useT();
  const candidates = supplementCandidatesOf(card);
  if (!candidates.length) return null;
  const offerGroups = groupCandidatesByOffer(candidates);

  return (
    <div className={styles.sublist} role="group" aria-label={t("lc.supplement.singleReadHint")}>
      {offerGroups.map((group) => {
        const first = group.items[0]!;
        const declineLabel =
          group.items.length > 1 ? t("lc.supplement.declineOffer") : t("lc.supplement.declineRead");
        return (
          <Fragment key={group.groupKey}>
            <div className={styles.supplementHeader}>
              <span>{t("lc.supplement.singleReadHint")}</span>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
                disabled={!!agent.pending}
                onClick={async () => {
                  const ok = await agent.run({
                    op: "approve_supplement",
                    id: group.code ?? first.id,
                    code: group.code,
                    candidateId: first.id,
                    cardId: card.id,
                    domain: group.domain ?? card.domain,
                    decline: true,
                  });
                  if (ok) {
                    pushFloatingToast(t("lc.supplement.declinedToast"), { tone: "info" });
                  } else {
                    pushFloatingToast(t("lc.supplement.actionFailedToast"), { tone: "error" });
                  }
                }}
              >
                {declineLabel}
              </button>
            </div>
            {group.items.map((item) => (
              <div key={item.id} className={styles.supplementRow}>
                <span className={`${styles.subIcon} ${styles.subIconDoc}`} aria-hidden="true">
                  <FileText size={13} />
                </span>
                <div className={styles.supplementMain}>
                  <span className={styles.subTitle}>{item.label}</span>
                  {item.purpose && (
                    <span className={styles.subMeta}>
                      <span>{item.purpose}</span>
                    </span>
                  )}
                </div>
                <div className={styles.supplementActions}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary} ${styles.btnXs}`}
                    disabled={!!agent.pending}
                    onClick={async () => {
                      const ok = await agent.run({
                        op: "approve_supplement",
                        id: item.id,
                        code: item.code,
                        candidateId: item.id,
                        cardId: card.id,
                        projectId: item.projectId,
                        relativePath: item.relativePath,
                        fileIdentity: item.fileIdentity,
                        purpose: item.purpose,
                        until: item.until,
                        domain: item.domain ?? card.domain,
                      });
                      if (ok) {
                        pushFloatingToast(t("lc.supplement.approvedToast"), { tone: "success" });
                      } else {
                        pushFloatingToast(t("lc.supplement.actionFailedToast"), { tone: "error" });
                      }
                    }}
                  >
                    {t("lc.supplement.approveRead")}
                  </button>
                </div>
              </div>
            ))}
          </Fragment>
        );
      })}
    </div>
  );
}
