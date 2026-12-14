import type { saveQuickInboxCapture } from "../../apps/desktop/src/QuickInbox.js";
import type { LoomSenseDeltaItem } from "../../packages/shared/src/LoomTypes.js";

/** Historical, isolated CoALA comparison. Never persist or read a pending queue in the application. */
export function legacyControl(
  capture: Awaited<ReturnType<typeof saveQuickInboxCapture>>,
  excerpt: string
): LoomSenseDeltaItem {
  const { receipt } = capture;
  const sourceKey = "quick_inbox:" + receipt.date + ":" + receipt.entryId;
  return {
    sourceKind: "quick_inbox",
    channelId: "quick_inbox",
    sourceKey,
    isolationKey: sourceKey,
    sourceLocator: "inbox/" + receipt.date + ".md#" + receipt.entryId,
    eventAt: receipt.date + "T00:00:00.000Z",
    actorPrincipal: "owner",
    isOwnerAction: true,
    excerpt,
    metadata: { ...receipt, imageStorageVersion: 1, recordedFiles: capture.result.recordedFiles },
  };
}
