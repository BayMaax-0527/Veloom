import type { LoomDocRole } from "@veloom/shared";

export type LoomDocCategoryFilter = LoomDocRole | "all";

export const LOOM_ROLE_LABEL: Record<LoomDocRole, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  playbook: "方法与套路",
};
