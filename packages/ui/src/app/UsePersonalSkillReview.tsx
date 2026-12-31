import type { StreamEvent } from "@veloom/shared/Types.js";
import { useCallback, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { PersonalSkillEditorModal } from "./LazyAppViews.js";
import { useT } from "./UseLocale.js";

type Review = Extract<StreamEvent, { type: "personal_skill_review_request" }>;

// Main chat and popup subscribe through different bridges. Keep the decision
// scoped to the originating request, even when the next draft arrives early.
export function usePersonalSkillReview(onSaved?: () => Promise<void>) {
  const { t } = useT();
  const [pending, setPending] = useState<Review[]>([]);
  const onSkillEvent = useCallback(
    (ev: StreamEvent) => {
      if (ev.type === "personal_skill_review_request") {
        setPending((queue) =>
          queue.some((item) => item.requestId === ev.requestId) ? queue : [...queue, ev]
        );
      } else if (ev.type === "personal_skill_review_resolved") {
        if (ev.saved) void onSaved?.().catch(() => {});
        setPending((queue) => queue.filter((item) => item.requestId !== ev.requestId));
      } else if (ev.type === "app_state_restored") {
        setPending([]);
      }
    },
    [onSaved]
  );
  const request = pending[0];
  const editor = request ? (
    <PersonalSkillEditorModal
      key={request.requestId}
      open
      initialDraft={request.draft}
      onClose={(saved) => {
        setPending((queue) => queue.filter((item) => item.requestId !== request.requestId));
        if (!saved)
          void getVeloomClient().extensions.resolvePersonalSkillReview?.(request.requestId, {
            approved: false,
          });
      }}
      onSubmit={async ({ name, description, body, shards, removeShards }) => {
        const result = await getVeloomClient().extensions.resolvePersonalSkillReview?.(request.requestId, {
          approved: true,
          name,
          description,
          body,
          ...(shards ? { shards } : {}),
          ...(removeShards ? { removeShards } : {}),
        });
        if (result?.ok) return null;
        return (
          result?.error ??
          t(request.draft.kind === "replication" ? "pc.references.saveFailed" : "pc.skills.saveFailed")
        );
      }}
    />
  ) : null;
  return { onSkillEvent, editor };
}
