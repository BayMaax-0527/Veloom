import {
  type MarketplaceCatalogResponse,
  type MarketplacePluginItem,
  type MarketplaceSourceStatus,
  type ProviderId,
  RECOMMENDED_MARKETPLACE_CATEGORY_ID,
} from "@veloom/shared";
import {
  AlertCircle,
  ArrowLeft,
  Blocks,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  Globe,
  Loader2,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import type React from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { MarketplaceResults } from "./MarketplaceResults.js";
import { normalizeUnifiedCategory } from "./PluginPresentation.js";
import {
  engineScopeLabel,
  type InstalledPluginEntry,
  matchesEngineScope,
  PluginAvatar,
  type PluginsNavView,
} from "./PluginsSidebar.js";
import {
  ActionMenu,
  errorMessage,
  HOME_SECTION_TOP_LIMIT,
  type MarketCategorySection,
  manualReason,
} from "./PluginsWorkbenchHelpers.js";

export interface PluginsWorkbenchCatalogProps {
  navCapsule?: React.ReactNode;
  activeView: Extract<PluginsNavView, { kind: "marketplace" }>;
  catalog: MarketplaceCatalogResponse | null;
  loadingCatalog: boolean;
  catalogError?: string | null;
  catalogReady: boolean;
  pageKey: string;
  initialSliceCount: number;
  selectedSourceId: string;
  onSelectSourceId: (id: string) => void;
  availableSources: MarketplaceSourceStatus[];
  activeSourceError: string;
  marketSearch: string;
  onMarketSearchChange: (value: string) => void;
  baseMarketItems: MarketplacePluginItem[];
  allMarketSections: MarketCategorySection[];
  activeFlatItems: MarketplacePluginItem[];
  matchesMarketQuery: (item: MarketplacePluginItem, q: string) => boolean;
  installedEntries: InstalledPluginEntry[];
  busyKeys: ReadonlySet<string>;
  speechInstalling?: boolean;
  activeProviderId: ProviderId;
  activeEngineLabel: string;
  engineFilterOnlyCurrent: boolean;
  onToggleEngineFilter: (onlyCurrent: boolean) => void;
  agyInstallTarget: string;
  onAgyInstallTargetChange: (value: string) => void;
  installingAgyTarget: boolean;
  onSetInstallingAgyTarget: (value: boolean) => void;
  onRefreshCatalog: (forceRefresh?: boolean, query?: string) => Promise<void>;
  onLoadMoreCatalog?: (
    sourceId: string,
    cursor: string,
    query?: string
  ) => Promise<{
    ok: boolean;
    items: MarketplacePluginItem[];
    nextCursor: string | null;
    hasMore: boolean;
    error?: string;
  }>;
  onReloadExtensions: () => Promise<void>;
  onBackToMarketplaceHome: () => void;
  onSelectCategory: (categoryId: string, categoryTitle: string) => void;
  onOpenDetail: (key: string, item: MarketplacePluginItem) => void;
  onInstallMarketItem: (item: MarketplacePluginItem, openDetailAfter?: boolean) => Promise<void>;
  onOpenSourceManager: () => void;
  onImportLocalPlugin: () => Promise<void>;
  onOpenMcpModal: () => void;
  onOpenCliModal: () => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
}

export function PluginsWorkbenchCatalog({
  navCapsule,
  activeView,
  catalog,
  loadingCatalog,
  catalogError,
  catalogReady,
  pageKey,
  initialSliceCount,
  selectedSourceId,
  onSelectSourceId,
  availableSources,
  activeSourceError,
  marketSearch,
  onMarketSearchChange,
  baseMarketItems,
  allMarketSections,
  activeFlatItems,
  matchesMarketQuery,
  installedEntries,
  busyKeys,
  speechInstalling = false,
  activeProviderId,
  activeEngineLabel,
  engineFilterOnlyCurrent,
  onToggleEngineFilter,
  agyInstallTarget,
  onAgyInstallTargetChange,
  installingAgyTarget,
  onSetInstallingAgyTarget,
  onRefreshCatalog,
  onLoadMoreCatalog,
  onReloadExtensions,
  onBackToMarketplaceHome,
  onSelectCategory,
  onOpenDetail,
  onInstallMarketItem,
  onOpenSourceManager,
  onImportLocalPlugin,
  onOpenMcpModal,
  onOpenCliModal,
  runAction,
  showNotice,
}: PluginsWorkbenchCatalogProps) {
  const { t } = useT();
  const expandedCategory = activeView.category ?? null;
  const query = marketSearch.trim();

  function renderPluginCard(item: MarketplacePluginItem) {
    const installing =
      busyKeys.has("install:" + item.id) || (item.installSpec.kind === "speech_runtime" && speechInstalling);
    const reason = manualReason(item.installSpec);
    const installedMatch = installedEntries.find(
      (e) =>
        e.marketplaceItem?.id === item.id ||
        (item.installedMcpId && e.mcpServer?.id === item.installedMcpId) ||
        (item.installedPluginId && e.manifest?.id === item.installedPluginId)
    );
    const isInstalled = Boolean(item.installed || installedMatch);
    const detailTargetKey = installedMatch ? installedMatch.key : item.id;

    return (
      <article key={item.id} className="vl-mp-card" aria-label={item.displayName}>
        <PluginAvatar
          name={item.displayName}
          brandColor={item.brandColor}
          logoUrl={item.logoUrl}
          logoFallbacks={item.logoFallbacks}
          size={38}
        />

        <div className="vl-mp-card-body">
          <div className="vl-mp-card-title-row">
            <button
              type="button"
              className="vl-mp-card-title vl-market-card-open"
              data-market-open={item.id}
              title={item.displayName}
              onClick={() => onOpenDetail(detailTargetKey, item)}
            >
              {item.displayName}
            </button>
            {item.engineScope !== "all" && (
              <span className="vl-mp-scope-tag">{engineScopeLabel(item.engineScope)}</span>
            )}
          </div>
          <p className="vl-mp-card-desc">{item.shortDescription}</p>
        </div>

        <div className="vl-mp-card-action">
          {isInstalled ? (
            <button
              type="button"
              className="vl-mp-card-icon-btn installed"
              title={t("pc.catalog.installedTip")}
              aria-label={t("pc.card.viewDetailAria", { name: item.displayName })}
              onClick={() => onOpenDetail(detailTargetKey, item)}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : reason ? (
            <button
              type="button"
              className="vl-mp-card-icon-btn"
              title={reason}
              aria-label={t("pc.catalog.manualGuideAria", { name: item.displayName })}
              onClick={() => onOpenDetail(detailTargetKey, item)}
            >
              <SlidersHorizontal size={15} />
            </button>
          ) : (
            <button
              type="button"
              className="vl-mp-card-icon-btn"
              title={t("pc.catalog.installTip", { name: item.displayName })}
              aria-label={t("pc.catalog.installAria", { name: item.displayName })}
              disabled={installing}
              onClick={() => void onInstallMarketItem(item, true)}
            >
              {installing ? <Loader2 size={15} className="spin" /> : <Plus size={16} />}
            </button>
          )}
        </div>
      </article>
    );
  }

  function renderResults() {
    return (
      <MarketplaceResults
        key={pageKey}
        items={activeFlatItems}
        query={query}
        category={expandedCategory}
        ready={catalogReady}
        failed={!!catalogError}
        initialCount={initialSliceCount}
        matches={(item) => {
          if (engineFilterOnlyCurrent && !matchesEngineScope(item.engineScope, activeProviderId)) {
            return false;
          }
          const category =
            selectedSourceId === "all"
              ? normalizeUnifiedCategory(item.category)
              : item.category.trim() || t("pc.cat.other");
          return (
            (!expandedCategory ||
              activeView.categoryId === "__hot__" ||
              (activeView.categoryId === RECOMMENDED_MARKETPLACE_CATEGORY_ID
                ? typeof item.recommendedRank === "number"
                : category === expandedCategory)) &&
            matchesMarketQuery(item, query.toLowerCase())
          );
        }}
        sources={availableSources.filter((s) => selectedSourceId === "all" || s.id === selectedSourceId)}
        onLoad={onLoadMoreCatalog}
        card={renderPluginCard}
      />
    );
  }

  return (
    <>
      <div
        className="vl-catalog-toolbar"
        role="toolbar"
        aria-label={expandedCategory ?? t("pc.nav.marketplace")}
      >
        <div className="vl-catalog-start">
          {expandedCategory ? (
            <>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                title={t("pc.common.backToMarketplace")}
                aria-label={t("pc.common.backToMarketplace")}
                onClick={onBackToMarketplaceHome}
              >
                <ArrowLeft size={15} />
              </button>
              <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
                <Blocks size={15} />
                <span className="vl-capsule-title">{expandedCategory}</span>
              </h1>
            </>
          ) : (
            (navCapsule ?? (
              <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
                <Blocks size={15} />
                <span className="vl-capsule-title">{t("pc.nav.marketplace")}</span>
              </h1>
            ))
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={marketSearch}
              onChange={(e) => onMarketSearchChange(e.target.value)}
              placeholder={
                expandedCategory
                  ? t("pc.common.searchIn", { label: expandedCategory })
                  : t("pc.catalog.searchPlaceholder")
              }
              aria-label={t("pc.catalog.searchPlaceholder")}
            />
            {marketSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title={t("pc.catalog.clearSearch")}
                aria-label={t("pc.catalog.clearSearch")}
                onClick={() => onMarketSearchChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("pc.catalog.refreshTip")}
            aria-label={t("pc.catalog.refreshAria")}
            disabled={loadingCatalog}
            onClick={() => void onRefreshCatalog(true, marketSearch.trim())}
          >
            <RefreshCw size={15} className={loadingCatalog ? "spin" : undefined} />
          </button>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("pc.catalog.manageSourcesTip")}
            aria-label={t("pc.catalog.manageSourcesAria")}
            onClick={onOpenSourceManager}
          >
            <Settings2 size={15} />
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
        {catalogError && (
          <div className="vl-plugins-toast is-error" role="alert">
            <span>{catalogError}</span>
            <button
              type="button"
              className="vl-inline-link"
              onClick={() => void onRefreshCatalog(true, marketSearch.trim())}
            >
              {t("pc.common.retry")}
            </button>
          </div>
        )}
        {expandedCategory ? (
          renderResults()
        ) : (
          <>
            {/* Market Switcher Capsule Row: only render when multiple sources or host-scoped filters exist */}
            {(availableSources.length > 1 ||
              (catalog?.items ?? []).some((item) => item.engineScope !== "all")) && (
              <div className="vl-mp-pill-bar">
                {availableSources.length > 1 && (
                  <div
                    className="vl-mp-source-pills"
                    role="group"
                    aria-label={t("pc.catalog.sourceSwitchAria")}
                  >
                    <button
                      type="button"
                      aria-pressed={selectedSourceId === "all"}
                      className={`vl-mp-pill ${selectedSourceId === "all" ? "active" : ""}`}
                      onClick={() => onSelectSourceId("all")}
                    >
                      {t("pc.common.all")}
                    </button>
                    {availableSources.map((src) => (
                      <button
                        key={src.id}
                        type="button"
                        aria-pressed={selectedSourceId === src.id}
                        className={`vl-mp-pill ${selectedSourceId === src.id ? "active" : ""}`}
                        onClick={() => onSelectSourceId(src.id)}
                      >
                        <span>
                          {src.kind === "antigravity"
                            ? t("pc.catalog.sourceInstalledSuffix", { name: src.name })
                            : src.name}
                        </span>
                        {src.count > 0 && (
                          <span className="vl-mp-pill-count">
                            {src.count}
                            {src.hasMore ? "+" : ""}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}

                {(catalog?.items ?? []).some((item) => item.engineScope !== "all") && (
                  <button
                    type="button"
                    aria-pressed={engineFilterOnlyCurrent}
                    className={`vl-mp-engine-toggle ${engineFilterOnlyCurrent ? "active" : ""}`}
                    title={t("pc.catalog.engineFilterTip")}
                    onClick={() => onToggleEngineFilter(!engineFilterOnlyCurrent)}
                  >
                    {engineFilterOnlyCurrent
                      ? t("pc.catalog.engineOnlyCurrent", { engine: activeEngineLabel })
                      : t("pc.catalog.engineAll")}
                  </button>
                )}
              </div>
            )}

            {activeSourceError && (
              <div className="vl-mp-source-hint">
                <AlertCircle size={14} />
                <span>{activeSourceError}</span>
              </div>
            )}

            {selectedSourceId === "antigravity" && (
              <div className="vl-mp-agy-banner">
                <div className="vl-mp-agy-banner-text">
                  <strong>{t("pc.catalog.agyBannerTitle")}</strong>
                  <span>{t("pc.catalog.agyBannerDesc")}</span>
                </div>
                <form
                  className="vl-mp-agy-install-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const target = agyInstallTarget.trim();
                    if (!target || installingAgyTarget) return;
                    onSetInstallingAgyTarget(true);
                    try {
                      const res = await getVeloomClient().extensions.installAntigravityPlugin(target);
                      if (!res.ok) {
                        showNotice(
                          t("pc.catalog.agyInstallFailed", {
                            error: res.error || t("pc.common.unknownError"),
                          }),
                          "error"
                        );
                        return;
                      }
                      onAgyInstallTargetChange("");
                      await onReloadExtensions();
                      await onRefreshCatalog(true);
                      showNotice(t("pc.catalog.agyInstallSuccess", { target }));
                    } catch (err) {
                      showNotice(errorMessage(err), "error");
                    } finally {
                      onSetInstallingAgyTarget(false);
                    }
                  }}
                >
                  <input
                    type="text"
                    value={agyInstallTarget}
                    onChange={(e) => onAgyInstallTargetChange(e.target.value)}
                    placeholder={t("pc.catalog.agyInputPlaceholder")}
                  />
                  <button
                    type="submit"
                    className="vl-mp-primary-btn"
                    disabled={installingAgyTarget || !agyInstallTarget.trim()}
                  >
                    {installingAgyTarget ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                    <span>{t("pc.common.install")}</span>
                  </button>
                </form>
              </div>
            )}

            {loadingCatalog && !query && baseMarketItems.length === 0 ? (
              <div className="vl-mp-skeleton-stage" role="status" aria-label={t("pc.catalog.skeletonAria")}>
                <div className="vl-mp-skeleton-caption">{t("pc.catalog.skeletonCaption")}</div>
                <div className="vl-mp-skeleton-grid" aria-hidden="true">
                  {Array.from({ length: 6 }).map((_, idx) => (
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
            ) : marketSearch.trim() ? (
              renderResults()
            ) : allMarketSections.length === 0 ? (
              <div className="vl-mp-empty">
                <Blocks size={22} />
                <span>{t("pc.catalog.emptyFilter")}</span>
              </div>
            ) : (
              <div className="vl-mp-sections">
                {allMarketSections.map((sec) => {
                  const topSix = sec.items.slice(0, HOME_SECTION_TOP_LIMIT);
                  return (
                    <section key={sec.id}>
                      <h2 className="vl-mp-section-heading">
                        <button
                          type="button"
                          className="vl-mp-section-btn"
                          data-market-category={sec.id}
                          title={t("pc.catalog.expandCategory", { title: sec.title })}
                          aria-label={t("pc.catalog.expandCategory", { title: sec.title })}
                          onClick={() => onSelectCategory(sec.id, sec.title)}
                        >
                          <span>{sec.title}</span>
                          <ChevronRight size={15} className="vl-mp-section-chevron" />
                        </button>
                      </h2>

                      <div className="vl-mp-grid">{topSix.map((item) => renderPluginCard(item))}</div>
                    </section>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
