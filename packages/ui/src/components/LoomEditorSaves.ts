import { t } from "@veloom/shared/I18n.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { pushFloatingToast } from "./FloatingToast.js";

/** A hidden tab still owns the user's unsaved edits. Never wait until unmount to discover a conflict. */
export async function saveRightPane(scope: "workbench" | "loomPane") {
  if (await flushAllAutoSaves(scope)) return true;
  pushFloatingToast(t("lc.save.rightPanePending"), { tone: "error" });
  return false;
}

/** Space stays mounted across tab switches, so project changes must flush its pending saves too. */
export async function saveSpaceEditors() {
  if (await flushAllAutoSaves("space")) return true;
  pushFloatingToast(t("lc.scope.unsavedEditors"), { tone: "error" });
  return false;
}

export async function saveBeforeLoomScopeChange() {
  if (!(await flushAllAutoSaves("loom"))) return false;
  return saveRightPane("loomPane");
}
