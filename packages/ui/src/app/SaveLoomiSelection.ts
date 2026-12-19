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
    if (!(await saveBeforeLoomScopeChange())) throw new Error("还有编辑尚未保存，请先核对后重试。");
    const { options: live } = await core.overview();
    if (!live.enabled) throw new Error("请先启用 Loomi。");
    if (
      !options.enabled ||
      live.revision !== options.revision ||
      live.scopeIssue !== options.scopeIssue ||
      !sameScope(options.selection, live.selection)
    )
      throw new Error("视野或设置已变化，请刷新后重试。");
    const { next, lost } = settingsForSave({ ...live.selection, ...patch }, live);
    if (lost || (live.scopeIssue && !acceptMissing))
      throw new Error("部分来源不可用，请在 Loomi 的「视野」里核对后再保存。");
    if (approvedPlan) {
      if (live.automationReview !== approvedPlan) throw new Error("模型已变化，请重新核对。");
      await core.configure(live.selection, live.revision, approvedPlan);
    } else await core.configure(next, live.revision);
  });
  pending = request.catch(() => {});
  return request;
}
