import type { LiteCardView, LiteRequest } from "@veloom/shared/LoomLite";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./LoomiCards.module.css";

function buildMuteTopicDismissRequest(cardId: string): LiteRequest {
  const req: LiteRequest & { muteTopic?: boolean } = {
    op: "dismiss",
    cardId,
    muteTopic: true,
  };
  return req as LiteRequest;
}

export function LoomiDismissFeedbackRow({ card, agent }: { card: LiteCardView; agent: AgentController }) {
  const { t } = useT();
  const [routed, setRouted] = useState(false);

  if (card.state !== "dismissed") return null;

  return (
    <div className={styles.foot}>
      <div className={styles.footLeft}>
        <span className={styles.footHint}>
          {routed ? t("lc.card.routedSimilarToDigest") : t("lc.card.dismissedToast")}
        </span>
      </div>
      {!routed && (
        <div className={styles.footRight}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSoft} ${styles.btnXs}`}
            disabled={!!agent.pending}
            onClick={async () => {
              const ok = await agent.run(buildMuteTopicDismissRequest(card.id));
              if (ok) {
                setRouted(true);
                pushFloatingToast(t("lc.card.routedSimilarToDigest"), { tone: "success" });
              }
            }}
          >
            {t("lc.card.routeSimilarToDigest")}
          </button>
        </div>
      )}
    </div>
  );
}

export function LoomiDismissActionButton({
  card,
  pending,
  run,
  close,
}: {
  card: LiteCardView;
  pending: boolean;
  run: (request: LiteRequest) => Promise<boolean>;
  close: () => void;
}) {
  const { t } = useT();

  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={pending}
      onClick={async () => {
        if (await run({ op: "dismiss", cardId: card.id })) {
          close();
          pushFloatingToast(t("lc.card.dismissedToast"), {
            tone: "info",
            action: {
              label: t("lc.card.routeSimilarToDigest"),
              onClick: () => {
                void run(buildMuteTopicDismissRequest(card.id)).then((ok) => {
                  if (ok) pushFloatingToast(t("lc.card.routedSimilarToDigest"), { tone: "success" });
                });
              },
            },
          });
        }
      }}
    >
      {card.workId ? t("dr.work.dismissMute") : t("dr.work.dismissSuggestion")}
    </Button>
  );
}
