import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

/** A hidden tab still owns the user's unsaved edits. Never wait until unmount to discover a conflict. */
export async function saveRightPane(scope: "workbench" | "loomPane") {
  if (await flushAllAutoSaves(scope)) return true;
  pushFloatingToast("右栏还有未保存的内容，请在对话右栏核对后重试。", { tone: "error" });
  return false;
}

export async function saveBeforeLoomScopeChange() {
  if (!(await flushAllAutoSaves("loom"))) return false;
  return saveRightPane("loomPane");
}
