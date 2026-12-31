import type { CanvasDraftRecord, DraftResolution } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";

export async function applyWorkbenchDraft(
  draft: CanvasDraftRecord,
  projectRoot: string,
  unsaved = false
): Promise<DraftResolution | null> {
  const files = getVeloomClient().files;
  const draftId = draft.draftId;
  if (draft.kind !== "office") return files.applyDraft(draftId, projectRoot);
  if (!unsaved) {
    const result = await files.applyDraft(draftId, projectRoot);
    if (result.ok || !result.conflict) return result;
  }
  const copy = await confirmAction({
    title: t(unsaved ? "dr.draft.unsaved" : "dr.draft.conflict"),
    description: t("dr.draft.saveCopyHint"),
    confirmLabel: t("sf.officeEdit.saveAsCopy"),
  });
  return copy ? files.resolveDraft({ draftId, status: "applied", projectRoot, saveAsCopy: true }) : null;
}
