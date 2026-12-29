import type { LiteCardView, LiteSupplementCandidate } from "@veloom/shared/LoomLite";
import { FileText } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiCards.module.css";

function candidateListOf(card: LiteCardView): LiteSupplementCandidate[] {
  const list = card.supplementCandidates ?? card.facets.supplementCandidates ?? [];
  if (card.state !== "open" && card.state !== "prepared") return [];
  return list.slice(0, 3);
}

export function LoomiSupplementCandidates({ card, agent }: { card: LiteCardView; agent: AgentController }) {
  const { t } = useT();
  const candidates = candidateListOf(card);
  if (!candidates.length) return null;

  return (
    <div className={styles.sublist} role="group" aria-label={t("lc.supplement.singleReadHint")}>
      {candidates.map((item) => (
        <div key={item.id} className={styles.subitem}>
          <span className={`${styles.subIcon} ${styles.subIconDoc}`} aria-hidden="true">
            <FileText size={13} />
          </span>
          <div className={styles.subMain}>
            <span className={styles.subTitle}>{item.label}</span>
            <span className={styles.subMeta}>
              <span>{item.purpose}</span>
              <span>{t("lc.supplement.singleReadHint")}</span>
            </span>
          </div>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs}`}
            disabled={!!agent.pending}
            onClick={async () => {
              const ok = await agent.run({
                op: "approve_supplement",
                id: item.code ?? item.id,
                code: item.code,
                candidateId: item.id,
                cardId: card.id,
                domain: item.domain ?? card.domain,
                decline: true,
              });
              if (ok) pushFloatingToast(t("lc.supplement.declinedToast"), { tone: "info" });
            }}
          >
            {t("lc.supplement.declineRead")}
          </button>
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
                purpose: item.purpose,
                until: item.until,
                domain: item.domain ?? card.domain,
              });
              if (ok) pushFloatingToast(t("lc.supplement.approvedToast"), { tone: "success" });
            }}
          >
            {t("lc.supplement.approveRead")}
          </button>
        </div>
      ))}
    </div>
  );
}
