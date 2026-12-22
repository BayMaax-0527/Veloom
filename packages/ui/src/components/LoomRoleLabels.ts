import type { LoomDocRole } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";

export type LoomDocCategoryFilter = LoomDocRole | "all";

export const LOOM_ROLE_LABEL: Record<LoomDocRole, string> = {
  get entity() {
    return t("lc.role.entity");
  },
  get matter() {
    return t("lc.role.matter");
  },
  get domain() {
    return t("lc.role.domain");
  },
  get case() {
    return t("lc.role.case");
  },
  get playbook() {
    return t("lc.role.playbook");
  },
};
