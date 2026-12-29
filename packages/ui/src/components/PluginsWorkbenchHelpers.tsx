import {
  type MarketplaceCatalogResponse,
  type MarketplacePluginItem,
  type MarketplaceSourceStatus,
  type PluginAuthProbeResult,
  type ProviderId,
  RECOMMENDED_MARKETPLACE_CATEGORY_ID,
} from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import React, { useEffect, useRef, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { categorySortIndex, normalizeUnifiedCategory } from "./PluginPresentation.js";
import { type InstalledPluginEntry, matchesEngineScope, type PluginsNavView } from "./PluginsSidebar.js";

export const HOME_SECTION_TOP_LIMIT = 6;

export function getHotCategoryTitle(): string {
  return t("pc.market.hot");
}

export type ActivePluginDetail =
  | {
      kind: "installed";
      entry: InstalledPluginEntry;
      market: MarketplacePluginItem | null;
    }
  | {
      kind: "market";
      entry: null;
      market: MarketplacePluginItem;
    };

export interface MarketCategorySection {
  id: string;
  title: string;
  items: MarketplacePluginItem[];
}

export function manualReason(spec: MarketplacePluginItem["installSpec"]) {
  return spec.kind === "manual" ? spec.reason : null;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) throw new Error(t("pc.error.kvLineFormat", { separator }));
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function formatKeyValueLines(rec?: Record<string, string>, separator: "=" | ":" = "="): string {
  if (!rec) return "";
  return Object.entries(rec)
    .map(([k, v]) => `${k}${separator === ":" ? ": " : "="}${v}`)
    .join("\n");
}

export function compareByPopularity(a: MarketplacePluginItem, b: MarketplacePluginItem): number {
  const scoreDiff = (b.popularityScore ?? 0) - (a.popularityScore ?? 0);
  if (scoreDiff !== 0) return scoreDiff;
  const featDiff = (b.featured ? 1 : 0) - (a.featured ? 1 : 0);
  if (featDiff !== 0) return featDiff;
  const instDiff = (b.installed ? 1 : 0) - (a.installed ? 1 : 0);
  if (instDiff !== 0) return instDiff;
  return a.displayName.localeCompare(b.displayName);
}

export function matchesMarketQuery(item: MarketplacePluginItem, q: string): boolean {
  if (!q) return true;
  return (
    item.displayName.toLowerCase().includes(q) ||
    item.name.toLowerCase().includes(q) ||
    item.shortDescription.toLowerCase().includes(q) ||
    item.category.toLowerCase().includes(q) ||
    (item.developer?.toLowerCase().includes(q) ?? false)
  );
}

export function computeBaseMarketItems(
  catalog: MarketplaceCatalogResponse | null,
  selectedSourceId: string,
  engineFilterOnlyCurrent: boolean,
  activeProviderId: ProviderId
): MarketplacePluginItem[] {
  const raw = catalog?.items ?? [];
  const list = raw.filter((item) => {
    if (item.sourceKind === "dingtalk") return false;
    if (selectedSourceId !== "all" && item.sourceId !== selectedSourceId) return false;
    if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) {
      return false;
    }
    return true;
  });

  if (selectedSourceId !== "all") {
    return [...list].sort(compareByPopularity);
  }

  // Only group entries when the catalog identifies the same installation.
  const dedup = new Map<string, MarketplacePluginItem>();
  for (const item of list) {
    const canonical = item.installedMcpId
      ? "mcp:" + item.installedMcpId
      : item.installedPluginId
        ? "plugin:" + item.installedPluginId
        : "item:" + item.id;
    const prev = dedup.get(canonical);
    if (!prev) {
      dedup.set(canonical, item);
    } else if (
      (prev.engineScope !== "all" && item.engineScope === "all") ||
      (prev.engineScope === item.engineScope && (item.popularityScore ?? 0) > (prev.popularityScore ?? 0))
    ) {
      dedup.set(canonical, item);
    }
  }
  return [...dedup.values()].sort(compareByPopularity);
}

export function computeMarketSections(
  baseMarketItems: MarketplacePluginItem[],
  selectedSourceId: string,
  _availableSources: MarketplaceSourceStatus[]
): MarketCategorySection[] {
  const byCat = new Map<string, MarketplacePluginItem[]>();
  for (const item of baseMarketItems) {
    const cat =
      selectedSourceId === "all"
        ? normalizeUnifiedCategory(item.category)
        : (item.category || t("pc.cat.other")).trim();
    const arr = byCat.get(cat) ?? [];
    arr.push(item);
    byCat.set(cat, arr);
  }

  const grouped = [...byCat.entries()]
    .map(([title, items]) => {
      const sorted = [...items].sort(compareByPopularity);
      const topScore = sorted[0]?.popularityScore ?? 0;
      return { id: title, title, items: sorted, topScore };
    })
    .sort((a, b) => {
      const aIdx = categorySortIndex(a.title);
      const bIdx = categorySortIndex(b.title);
      if (aIdx !== bIdx) return aIdx - bIdx;
      const isMisc = (title: string) =>
        title === t("pc.cat.other") ||
        title === t("pc.cat.other", undefined, "zh-CN") ||
        title === t("pc.cat.other", undefined, "en-US") ||
        title === t("pc.cat.otherShort") ||
        title === t("pc.cat.otherShort", undefined, "zh-CN") ||
        title === t("pc.cat.otherShort", undefined, "en-US");
      const aIsMisc = isMisc(a.title);
      const bIsMisc = isMisc(b.title);
      if (aIsMisc !== bIsMisc) return aIsMisc ? 1 : -1;
      if (b.items.length !== a.items.length) return b.items.length - a.items.length;
      if (b.topScore !== a.topScore) return b.topScore - a.topScore;
      return a.title.localeCompare(b.title);
    });

  const recommended = baseMarketItems
    .filter((item) => typeof item.recommendedRank === "number")
    .sort((a, b) => {
      const rankDiff =
        (a.recommendedRank ?? Number.MAX_SAFE_INTEGER) - (b.recommendedRank ?? Number.MAX_SAFE_INTEGER);
      if (rankDiff !== 0) return rankDiff;
      return compareByPopularity(a, b);
    });

  const sections = grouped.map(({ id, title, items }) => ({ id, title, items }));
  if (recommended.length > 0) {
    sections.unshift({
      id: RECOMMENDED_MARKETPLACE_CATEGORY_ID,
      title: t("pc.market.recommended"),
      items: recommended,
    });
  }
  return sections;
}

export function computeActiveFlatItems(
  activeView: PluginsNavView,
  expandedCategory: string | null,
  allMarketSections: MarketCategorySection[],
  baseMarketItems: MarketplacePluginItem[],
  marketSearch: string
): MarketplacePluginItem[] {
  const q = marketSearch.trim().toLowerCase();
  if (expandedCategory) {
    const sectionId = activeView.kind === "marketplace" ? activeView.categoryId : undefined;
    const sec = allMarketSections.find((s) =>
      sectionId ? s.id === sectionId : s.title === expandedCategory
    );
    const sourceItems = sec?.items ?? [];
    return q ? sourceItems.filter((item) => matchesMarketQuery(item, q)) : sourceItems;
  }
  if (q) {
    return baseMarketItems.filter((item) => matchesMarketQuery(item, q));
  }
  return [];
}

export async function probeInstalledPluginAuth(entry: InstalledPluginEntry): Promise<PluginAuthProbeResult> {
  const extensionsApi = getVeloomClient().extensions;
  if (entry.mcpServer) {
    const authOptional =
      entry.marketplaceItem?.installSpec.kind === "mcp_http" &&
      entry.marketplaceItem.installSpec.authRequired === false;
    return extensionsApi.probePluginAuth({
      pluginKey: entry.key,
      targetKind: "mcp_oauth",
      mcpServerId: entry.mcpServer.id,
      mcpUrl: entry.mcpServer.url,
      ...(authOptional ? { authOptional: true } : {}),
    });
  }
  if (entry.sourceKind === "codex") {
    return extensionsApi.probePluginAuth({
      pluginKey: entry.key,
      targetKind: "codex_plugin",
    });
  }
  if (entry.sourceKind === "antigravity") {
    return extensionsApi.probePluginAuth({
      pluginKey: entry.key,
      targetKind: "agy_plugin",
    });
  }
  if (entry.manifest?.cli) {
    const profileKey = entry.manifest.cli.authProbe?.profileSettingKey;
    return extensionsApi.probePluginAuth({
      pluginKey: entry.key,
      targetKind: "cli",
      cliCommand: entry.manifest.cli.command,
      cliVersionArgs: entry.manifest.cli.versionArgs,
      cliProfile: profileKey ? entry.manifest.settings?.[profileKey] : undefined,
    });
  }
  return { pluginKey: entry.key, state: "ready", detail: t("common.ready") };
}

export function ActionMenu({
  trigger,
  children,
}: {
  trigger: React.ReactElement<React.ButtonHTMLAttributes<HTMLButtonElement>>;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menuId = React.useId();

  function close() {
    setOpen(false);
    root.current?.querySelector("button")?.focus();
  }

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  return (
    <div
      ref={root}
      className="vl-action-menu-wrap"
      onBlur={(e) => {
        if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        if (!open) {
          setOpen(true);
          return;
        }
        const items = Array.from(
          root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []
        );
        if (!items.length) return;
        const index = items.indexOf(document.activeElement as HTMLElement);
        const next =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }}
    >
      {React.cloneElement(trigger, {
        "aria-haspopup": "menu",
        "aria-expanded": open,
        "aria-controls": open ? menuId : undefined,
        onClick: () => setOpen(!open),
      })}
      {open && (
        <div id={menuId} className="vl-dropdown-menu vl-dropdown-anchored" role="menu">
          {children(close)}
        </div>
      )}
    </div>
  );
}
