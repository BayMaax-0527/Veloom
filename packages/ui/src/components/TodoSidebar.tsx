import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Briefcase, CheckCircle2, Clock, Inbox, Send, User } from "lucide-react";
import type { I18nKey } from "@veloom/shared/I18n.js";
import type { LoomActionItem, LoomDomainScope, ProjectRecord } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { canRevoke, canVerify } from "./CoreDeliveryReviewParts.js";
import { computeTodoCategoryCounts, type TodoSidebarCategory } from "./TodoReviewHubHelpers.js";

export type TodoDomainFilter = "all" | LoomDomainScope;

export interface TodoSidebarProps {
  project: ProjectRecord | null;
  actions: LoomActionItem[];
  nowMs: number;
  activeCategory: TodoSidebarCategory;
  isCreating?: boolean;
  onSelectCategory: (category: TodoSidebarCategory) => void;
}

const PRIMARY_CATEGORIES: Array<{
  id: "open" | "work" | "personal";
  labelKey: I18nKey;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "open", labelKey: "lt.todo.catOpen", icon: Inbox },
  { id: "work", labelKey: "lt.todo.catWork", icon: Briefcase },
  { id: "personal", labelKey: "lt.todo.catPersonal", icon: User },
];

const STATUS_CATEGORIES: Array<{
  id: "snoozed" | "closed" | "deliveries";
  labelKey: I18nKey;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "snoozed", labelKey: "lt.todo.catSnoozed", icon: Clock },
  { id: "closed", labelKey: "lt.todo.catClosed", icon: CheckCircle2 },
  { id: "deliveries", labelKey: "lt.todo.catDeliveries", icon: Send },
];

export function TodoSidebar({
  actions,
  nowMs,
  activeCategory,
  isCreating = false,
  onSelectCategory,
}: TodoSidebarProps) {
  const { t } = useT();
  const counts = useMemo(() => computeTodoCategoryCounts(actions, nowMs), [actions, nowMs]);
  const [deliveryCount, setDeliveryCount] = useState(0);

  const loadDeliveryCount = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client) return;
    try {
      const list = await client.loom2.core.deliveryList();
      const attention = list.filter((r) => canRevoke(r.status) || canVerify(r.status)).length;
      setDeliveryCount(attention > 0 ? attention : list.length);
    } catch {
      // ignore offline or uninitialized loom
    }
  }, []);

  useEffect(() => {
    void loadDeliveryCount();
    const client = tryGetVeloomClient();
    if (!client) return;
    return client.loom2.onUpdated(() => {
      void loadDeliveryCount();
    });
  }, [loadDeliveryCount]);

  return (
    <aside className="vl-context" aria-label={t("lt.sidebar.navAria")}>
      <div className="vl-context-heading">{t("lt.sidebar.title")}</div>

      <div className="vl-sidebar-group">{t("lt.sidebar.categories")}</div>
      <nav className="vl-context-nav" aria-label={t("lt.sidebar.categories")}>
        {PRIMARY_CATEGORIES.map(({ id, labelKey, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={!isCreating && activeCategory === id ? "page" : undefined}
            onClick={() => onSelectCategory(id)}
          >
            <IconComp size={15} />
            <span className="vl-nav-label-flex">
              <span>{t(labelKey)}</span>
              <small>{counts[id]}</small>
            </span>
          </button>
        ))}
      </nav>

      <div className="vl-sidebar-group">{t("lt.sidebar.statusGroup")}</div>
      <nav className="vl-context-nav" aria-label={t("lt.common.todoStatus")}>
        {STATUS_CATEGORIES.map(({ id, labelKey, icon: IconComp }) => (
          <button
            key={id}
            type="button"
            className="vl-nav-row"
            aria-current={!isCreating && activeCategory === id ? "page" : undefined}
            onClick={() => onSelectCategory(id)}
          >
            <IconComp size={15} />
            <span className="vl-nav-label-flex">
              <span>{t(labelKey)}</span>
              <small>{id === "deliveries" ? deliveryCount : counts[id]}</small>
            </span>
          </button>
        ))}
      </nav>
    </aside>
  );
}
