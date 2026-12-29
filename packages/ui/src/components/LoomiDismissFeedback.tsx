import type { LiteCardView, LiteCitation, LiteRequest } from "@veloom/shared/LoomLite";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { pushFloatingToast } from "./FloatingToast.js";

function buildMuteTopicDismissRequest(cardId: string): LiteRequest {
  return {
    op: "dismiss",
    cardId,
    muteTopic: true,
  };
}

function hasCitableMuteSource(card: LiteCardView, workCitations?: readonly LiteCitation[]): boolean {
  return (
    card.citations.some((c) => Boolean(c.originalId)) ||
    Boolean(workCitations?.some((c) => Boolean(c.originalId)))
  );
}

export function LoomiDismissActionButton({
  card,
  workCitations,
  pending,
  run,
  close,
}: {
  card: LiteCardView;
  workCitations?: readonly LiteCitation[];
  pending: boolean;
  run: (request: LiteRequest) => Promise<boolean>;
  close: () => void;
}) {
  const { t } = useT();
  const canMuteSimilar = hasCitableMuteSource(card, workCitations);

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
            ...(canMuteSimilar
              ? {
                  action: {
                    label: t("lc.card.routeSimilarToDigest"),
                    onClick: () => {
                      void run(buildMuteTopicDismissRequest(card.id)).then((ok) => {
                        if (ok) {
                          pushFloatingToast(t("lc.card.routedSimilarToDigest"), { tone: "success" });
                        } else {
                          pushFloatingToast(t("lc.card.routeSimilarFailed"), { tone: "error" });
                        }
                      });
                    },
                  },
                }
              : {}),
          });
        }
      }}
    >
      {card.workId ? t("dr.work.dismissMute") : t("dr.work.dismissSuggestion")}
    </Button>
  );
}
