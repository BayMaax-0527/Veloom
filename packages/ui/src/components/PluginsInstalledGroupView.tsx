import {
  Blocks,
  ChevronDown,
  Compass,
  FolderPlus,
  Globe,
  MoreHorizontal,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import type React from "react";
import { useMemo, useState } from "react";
import type { ProviderInfo } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { describeInstalledPluginScope } from "./LoomiScopeAddDrawer.js";
import {
  buildInstalledPluginGroups,
  categorySortIndex,
  getInstalledGroupLabel,
  normalizeUnifiedCategory,
} from "./PluginPresentation.js";
import { type InstalledPluginEntry, PluginAvatar } from "./PluginsSidebar.js";
import { ActionMenu } from "./PluginsWorkbenchHelpers.js";

export interface PluginsInstalledGroupViewProps {
  navCapsule?: React.ReactNode;
  groupId: string;
  installedEntries: InstalledPluginEntry[];
  providers: ProviderInfo[];
  loadingCatalog: boolean;
  onRefresh: () => Promise<void>;
  onOpenDetail: (entry: InstalledPluginEntry) => void;
  onOpenMarketplace: () => void;
  onOpenSourceManager: () => void;
  onImportLocalPlugin: () => Promise<void>;
  onOpenMcpModal: () => void;
  onOpenCliModal: () => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
}

export function PluginsInstalledGroupView({
  navCapsule,
  groupId,
  installedEntries,
  providers,
  loadingCatalog,
  onRefresh,
  onOpenDetail,
  onOpenMarketplace,
  onOpenSourceManager,
  onImportLocalPlugin,
  onOpenMcpModal,
  onOpenCliModal,
  runAction,
}: PluginsInstalledGroupViewProps) {
  const { t, locale } = useT();
  const [search, setSearch] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const group = useMemo(() => {
    void locale;
    const groups = buildInstalledPluginGroups(installedEntries, providers);
    return (
      groups.find((g) => g.id === groupId) ?? {
        id: groupId,
        label: getInstalledGroupLabel(groupId, providers),
        kind: groupId === "common" ? ("common" as const) : ("cli" as const),
        entries: installedEntries.filter((e) =>
          groupId === "common" ? e.engineScope === "all" : e.engineScope === groupId
        ),
        needsActionCount: 0,
      }
    );
  }, [groupId, installedEntries, providers, locale]);

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return group.entries;
    return group.entries.filter((entry) => {
      const hay = [entry.displayName, entry.name, entry.shortDescription, entry.category, entry.sourceName]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [group.entries, search]);

  const sections = useMemo(() => {
    void locale;
    if (search.trim() || filteredEntries.length < 6) return null;
    const byCategory = new Map<string, InstalledPluginEntry[]>();
    for (const entry of filteredEntries) {
      const cat = normalizeUnifiedCategory(entry.category);
      const list = byCategory.get(cat) ?? [];
      list.push(entry);
      byCategory.set(cat, list);
    }
    if (byCategory.size < 2) return null;
    return Array.from(byCategory.entries())
      .sort(([a], [b]) => categorySortIndex(a) - categorySortIndex(b))
      .map(([title, items]) => ({ title, items }));
  }, [filteredEntries, search, locale]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  function renderInstalledCard(entry: InstalledPluginEntry) {
    const needsLogin = entry.enabled && entry.authState === "needs_login";
    const needsConfig = entry.enabled && (entry.authState === "needs_config" || entry.authState === "error");
    const scopeMeta = describeInstalledPluginScope(entry);

    return (
      <article
        key={entry.key}
        className={`vl-mp-card${!entry.enabled ? " is-disabled" : ""}`}
        aria-label={entry.displayName}
      >
        <PluginAvatar
          name={entry.displayName}
          brandColor={entry.brandColor}
          logoUrl={entry.logoUrl}
          logoFallbacks={entry.logoFallbacks}
          size={38}
        />

        <div className="vl-mp-card-body">
          <div className="vl-mp-card-title-row">
            <button
              type="button"
              className="vl-mp-card-title vl-market-card-open"
              data-installed-open={entry.key}
              title={entry.displayName}
              onClick={() => onOpenDetail(entry)}
            >
              {entry.displayName}
            </button>
            {!scopeMeta.isMemoryInternal && (
              <span className="vl-mp-scope-tag" title={scopeMeta.invocationTip}>
                {scopeMeta.invocationCardBadge}
              </span>
            )}
            {!scopeMeta.isMemoryInternal && scopeMeta.canEnterLoomiScope && !needsConfig && !needsLogin && (
              <span className="vl-mp-scope-tag" title={t("pc.installed.loomiScopeTip")}>
                {t("pc.installed.loomiCandidate")}
              </span>
            )}
            {!entry.enabled && <span className="vl-mp-scope-tag">{t("common.disabled")}</span>}
            {needsLogin && <span className="vl-mp-scope-tag is-warn">{t("pc.installed.needsLogin")}</span>}
            {needsConfig && <span className="vl-mp-scope-tag is-warn">{t("pc.installed.needsConfig")}</span>}
          </div>
          <p className="vl-mp-card-desc">{entry.shortDescription || entry.sourceName}</p>
        </div>

        <div className="vl-mp-card-action">
          <button
            type="button"
            className="vl-mp-card-icon-btn installed"
            title={t("pc.installed.viewDetail")}
            aria-label={t("pc.card.viewDetailAria", { name: entry.displayName })}
            onClick={() => onOpenDetail(entry)}
          >
            <MoreHorizontal size={16} />
          </button>
        </div>
      </article>
    );
  }

  return (
    <>
      <div
        className="vl-catalog-toolbar"
        role="toolbar"
        aria-label={t("pc.installed.toolbarAria", { label: group.label })}
      >
        <div className="vl-catalog-start">
          {navCapsule ?? (
            <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
              {group.kind === "common" ? <Blocks size={15} /> : <Terminal size={15} />}
              <span className="vl-capsule-title">{group.label}</span>
              <span className="vl-capsule-count">
                {t("pc.common.countPlugins", { count: group.entries.length })}
              </span>
            </h1>
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("pc.common.searchIn", { label: group.label })}
              aria-label={t("pc.installed.searchAria", { label: group.label })}
            />
            {search && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title={t("sidebar.clearSearch")}
                aria-label={t("sidebar.clearSearch")}
                onClick={() => setSearch("")}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("pc.installed.refresh")}
            aria-label={t("pc.installed.refresh")}
            disabled={refreshing || loadingCatalog}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={15} className={refreshing || loadingCatalog ? "spin" : undefined} />
          </button>

          <ActionMenu
            trigger={
              <button type="button" className="vl-capsule-pill vl-capsule-primary">
                <span>{t("pc.common.add")}</span>
                <ChevronDown size={14} />
              </button>
            }
          >
            {(close) => (
              <>
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  onClick={() => {
                    close();
                    void runAction("import", onImportLocalPlugin);
                  }}
                >
                  <FolderPlus size={14} />
                  <span>{t("pc.menu.importLocal")}</span>
                </button>
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  onClick={() => {
                    close();
                    onOpenSourceManager();
                  }}
                >
                  <Globe size={14} />
                  <span>{t("pc.menu.addSource")}</span>
                </button>
                <div className="vl-dropdown-sep" />
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  onClick={() => {
                    close();
                    onOpenMcpModal();
                  }}
                >
                  <Plug size={14} />
                  <span>{t("pc.menu.addMcp")}</span>
                </button>
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  onClick={() => {
                    close();
                    onOpenCliModal();
                  }}
                >
                  <Terminal size={14} />
                  <span>{t("pc.menu.registerCli")}</span>
                </button>
              </>
            )}
          </ActionMenu>
        </div>
      </div>

      <div className="vl-plugins-container">
        {loadingCatalog && group.kind === "cli" && group.entries.length === 0 && !search.trim() ? (
          <div
            className="vl-mp-skeleton-stage"
            role="status"
            aria-label={t("pc.installed.syncingAria", { label: group.label })}
          >
            <div className="vl-mp-skeleton-caption">
              {t("pc.installed.syncingCaption", { label: group.label })}
            </div>
            <div className="vl-mp-skeleton-grid" aria-hidden="true">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div key={idx} className="vl-mp-skeleton-card">
                  <div className="vl-mp-skeleton-avatar" />
                  <div className="vl-mp-skeleton-lines">
                    <div className="vl-mp-skeleton-line is-title" />
                    <div className="vl-mp-skeleton-line is-body" />
                    <div className="vl-mp-skeleton-line is-short" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="vl-mp-empty">
            {group.kind === "common" ? <Blocks size={22} /> : <Terminal size={22} />}
            <span>
              {search.trim()
                ? t("pc.installed.emptySearch", { label: group.label })
                : t("pc.installed.emptyNone", { label: group.label })}
            </span>
            {search.trim() ? (
              <button type="button" className="vl-mp-secondary-btn" onClick={() => setSearch("")}>
                {t("pc.installed.clearSearch")}
              </button>
            ) : (
              <button type="button" className="vl-mp-secondary-btn" onClick={onOpenMarketplace}>
                <Compass size={14} />
                <span>{t("pc.installed.browseMarket")}</span>
              </button>
            )}
          </div>
        ) : sections ? (
          <div className="vl-mp-sections">
            {sections.map((sec) => (
              <section key={sec.title}>
                <h2 className="vl-mp-section-heading vl-installed-section-heading">
                  <span>{sec.title}</span>
                  <span className="vl-installed-section-count">{sec.items.length}</span>
                </h2>
                <div className="vl-mp-grid">{sec.items.map((entry) => renderInstalledCard(entry))}</div>
              </section>
            ))}
          </div>
        ) : (
          <div className="vl-mp-grid">{filteredEntries.map((entry) => renderInstalledCard(entry))}</div>
        )}
      </div>
    </>
  );
}
