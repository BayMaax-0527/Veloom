import { t } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection } from "@veloom/shared/LoomCoreTypes";
import { sameScope, settingsForSave } from "../components/CoreSettingsScope.js";
import { saveBeforeLoomScopeChange } from "../components/LoomEditorSaves.js";
import { getVeloomClient } from "../services/VeloomClient.js";

let pending = Promise.resolve();

/** The host replaces the whole selection. A stale control must never replay a removed grant. */
export function saveLoomiSelection(
  options: CoreOptions,
  patch: Partial<CoreSelection>,
  acceptMissing = false,
  approvedPlan?: string
): Promise<void> {
  const core = getVeloomClient().loom2.core;
  const request = pending.then(async () => {
    if (!(await saveBeforeLoomScopeChange())) throw new Error(t("ah.scope.unsavedEdits"));
    const { options: live } = await core.overview();
    if (!live.enabled) throw new Error(t("ah.scope.enableLoomiFirst"));
    if (
      !options.enabled ||
      live.revision !== options.revision ||
      live.scopeIssue !== options.scopeIssue ||
      !sameScope(options.selection, live.selection)
    )
      throw new Error(t("ah.scope.changedRefresh"));
    const { next, lost } = settingsForSave({ ...live.selection, ...patch }, live);
    if (lost || (live.scopeIssue && !acceptMissing)) throw new Error(t("ah.scope.sourcesUnavailable"));
    if (approvedPlan) {
      if (live.automationReview !== approvedPlan) throw new Error(t("ah.scope.modelChanged"));
      await core.configure(live.selection, live.revision, approvedPlan);
    } else await core.configure(next, live.revision);
  });
  pending = request.catch(() => {});
  return request;
}
