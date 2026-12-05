import React, { useMemo } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Blocks,
  ChevronDown,
  ChevronRight,
  FolderOpen,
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
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type {
  MarketplaceCatalogResponse,
  MarketplacePluginItem,
  MarketplaceSourceStatus,
  ProviderId,
  SkillInfo,
} from "../../../shared/src/Types.js";
import {
  engineScopeLabel,
  matchesEngineScope,
  PluginAvatar,
  type InstalledPluginEntry,
  type PluginsNavView,
} from "./PluginsSidebar.js";
import { normalizeUnifiedCategory } from "./PluginPresentation.js";
import { MarketplaceResults } from "./MarketplaceResults.js";
import {
  ActionMenu,
  HOME_SECTION_TOP_LIMIT,
  errorMessage,
  manualReason,
  type MarketCategorySection,
} from "./PluginsWorkbenchHelpers.js";

export interface PluginsWorkbenchCatalogProps {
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
  const expandedCategory = activeView.category ?? null;
  const query = marketSearch.trim();

  function renderPluginCard(item: MarketplacePluginItem) {
    const installing = busyKeys.has("install:" + item.id);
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
              title="已安装，点击查看详情与配置"
              aria-label={`查看 ${item.displayName} 详情`}
              onClick={() => onOpenDetail(detailTargetKey, item)}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : reason ? (
            <button
              type="button"
              className="vl-mp-card-icon-btn"
              title={reason}
              aria-label={`查看 ${item.displayName} 手动配置说明`}
              onClick={() => onOpenDetail(detailTargetKey, item)}
            >
              <SlidersHorizontal size={15} />
            </button>
          ) : (
            <button
              type="button"
              className="vl-mp-card-icon-btn"
              title={`一键安装 ${item.displayName}`}
              aria-label={`安装 ${item.displayName}`}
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
              : item.category.trim() || "其他工具";
          return (
            (!expandedCategory ||
              activeView.categoryId === "__hot__" ||
              category === expandedCategory) &&
            matchesMarketQuery(item, query.toLowerCase())
          );
        }}
        sources={availableSources.filter(
          (s) => selectedSourceId === "all" || s.id === selectedSourceId
        )}
        onLoad={onLoadMoreCatalog}
        card={renderPluginCard}
      />
    );
  }

  return (
    <>
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={expandedCategory ?? "插件市场"}>
        <div className="vl-catalog-start">
          {expandedCategory && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回插件市场"
              aria-label="返回插件市场"
              onClick={onBackToMarketplaceHome}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
            <Blocks size={15} />
            <span className="vl-capsule-title">{expandedCategory ?? "插件市场"}</span>
          </h1>
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={marketSearch}
              onChange={(e) => onMarketSearchChange(e.target.value)}
              placeholder={expandedCategory ? `搜索「${expandedCategory}」` : "搜索插件"}
              aria-label="搜索插件"
            />
            {marketSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清除插件搜索"
                aria-label="清除插件搜索"
                onClick={() => onMarketSearchChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新全部市场目录"
            aria-label="刷新插件市场"
            disabled={loadingCatalog}
            onClick={() => void onRefreshCatalog(true, marketSearch.trim())}
          >
            <RefreshCw size={15} className={loadingCatalog ? "spin" : undefined} />
          </button>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="管理市场源与刷新状态"
            aria-label="管理市场源"
            onClick={onOpenSourceManager}
          >
            <Settings2 size={15} />
          </button>

          <ActionMenu
            trigger={
              <button type="button" className="vl-capsule-pill vl-capsule-primary">
                <span>添加</span>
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
                  <span>导入本地插件 / 技能文件夹</span>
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
                  <span>添加自定义市场源 (marketplace.json)</span>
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
                  <span>新增 MCP 服务 (Remote / Stdio)</span>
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
                  <span>登记本机 CLI 工具</span>
                </button>
              </>
            )}
          </ActionMenu>
        </div>
      </div>

      <div className="vl-plugins-container">
        {expandedCategory ? (
          renderResults()
        ) : (
          <>
            {/* Market Switcher Capsule Row: only render when multiple sources or host-scoped filters exist */}
            {(availableSources.length > 1 ||
              (catalog?.items ?? []).some((item) => item.engineScope !== "all")) && (
              <div className="vl-mp-pill-bar">
                {availableSources.length > 1 && (
                  <div className="vl-mp-source-pills" role="group" aria-label="市场来源切换">
                    <button
                      type="button"
                      aria-pressed={selectedSourceId === "all"}
                      className={`vl-mp-pill ${selectedSourceId === "all" ? "active" : ""}`}
                      onClick={() => onSelectSourceId("all")}
                    >
                      全部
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
                          {src.kind === "antigravity" ? `${src.name}（已装）` : src.name}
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
                    title="按当前所选引擎过滤不兼容的厂商专属插件"
                    onClick={() => onToggleEngineFilter(!engineFilterOnlyCurrent)}
                  >
                    {engineFilterOnlyCurrent ? `仅看 ${activeEngineLabel} 可用` : "全部引擎"}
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
                  <strong>Antigravity CLI（`agy`）目前仅开放已装插件列表与按标识安装</strong>
                  <span>
                    官方 CLI 暂未暴露全量远程目录查询接口；可在此直接输入官方标识、Git 仓库或本地目录调用 `agy
                    plugin install` 安装。
                  </span>
                </div>
                <form
                  className="vl-mp-agy-install-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const target = agyInstallTarget.trim();
                    if (!target || installingAgyTarget) return;
                    onSetInstallingAgyTarget(true);
                    try {
                      const res = await window.veloom.extensions.installAntigravityPlugin(target);
                      if (!res.ok) {
                        showNotice(
                          `安装 Antigravity 插件失败：${res.error || "未知错误"}`,
                          "error"
                        );
                        return;
                      }
                      onAgyInstallTargetChange("");
                      await onReloadExtensions();
                      await onRefreshCatalog(true);
                      showNotice(`已通过 agy CLI 安装「${target}」。`);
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
                    placeholder="如 plugin@marketplace 或本地/Git 路径"
                  />
                  <button
                    type="submit"
                    className="vl-mp-primary-btn"
                    disabled={installingAgyTarget || !agyInstallTarget.trim()}
                  >
                    {installingAgyTarget ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Plus size={13} />
                    )}
                    <span>安装</span>
                  </button>
                </form>
              </div>
            )}

            {loadingCatalog && !query && baseMarketItems.length === 0 ? (
              <div className="vl-mp-skeleton-stage" role="status" aria-label="正在加载插件目录">
                <div className="vl-mp-skeleton-caption">
                  正在同步开放注册中心与已装官方 CLI 插件目录…
                </div>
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
                <span>当前筛选条件下没有匹配的插件</span>
              </div>
            ) : (
              <div className="vl-mp-sections">
                {allMarketSections.map((sec) => {
                  const topSix = sec.items.slice(0, HOME_SECTION_TOP_LIMIT);
                  return (
                    <section className="vl-mp-section" key={sec.id}>
                      <h2 className="vl-mp-section-heading">
                        <button
                          type="button"
                          className="vl-mp-section-btn"
                          data-market-category={sec.id}
                          title={`展开分类 ${sec.title}`}
                          aria-label={`展开分类 ${sec.title}`}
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

export interface PluginsSkillsDirectoryProps {
  skills: SkillInfo[];
  skillSearch: string;
  onSkillSearchChange: (value: string) => void;
  busyKeys: ReadonlySet<string>;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  onReloadExtensions: () => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
}

export function PluginsSkillsDirectory({
  skills,
  skillSearch,
  onSkillSearchChange,
  busyKeys,
  runAction,
  onReloadExtensions,
  showNotice,
}: PluginsSkillsDirectoryProps) {
  const groupedSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    const list = skills.filter(
      (s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
    );
    return [
      { title: "插件内置技能", items: list.filter((s) => s.scope === "plugin") },
      { title: "本机全局技能（~/.agents/skills）", items: list.filter((s) => s.scope === "global") },
      { title: "当前项目技能（.agents/skills）", items: list.filter((s) => s.scope === "project") },
    ].filter((g) => g.items.length > 0);
  }, [skills, skillSearch]);

  return (
    <>
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="技能目录">
        <div className="vl-catalog-start">
          <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
            <Sparkles size={15} />
            <span className="vl-capsule-title">技能</span>
            <span className="vl-capsule-count">{skills.length} 项</span>
          </h1>
        </div>
        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              value={skillSearch}
              onChange={(e) => onSkillSearchChange(e.target.value)}
              aria-label="搜索技能"
              placeholder="搜索技能"
            />
            {skillSearch && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清除技能搜索"
                aria-label="清除技能搜索"
                onClick={() => onSkillSearchChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busyKeys.has("import-skill")}
            onClick={() =>
              void runAction("import-skill", async () => {
                const res = await window.veloom.extensions.importSkillFolder();
                if (res.ok) {
                  await onReloadExtensions();
                  showNotice("已导入本地技能目录。");
                } else if (res.error) {
                  showNotice(res.error, "error");
                }
              })
            }
          >
            <FolderPlus size={15} />
            <span>导入技能</span>
          </button>
        </div>
      </div>

      <div className="vl-plugins-container">
        {groupedSkills.length === 0 ? (
          <div className="vl-mp-empty">
            <Sparkles size={22} />
            <span>{skillSearch ? "未匹配到相关技能" : "尚未发现任何本地或插件技能"}</span>
          </div>
        ) : (
          <div className="vl-mp-sections">
            {groupedSkills.map((group) => (
              <section className="vl-mp-section" key={group.title}>
                <h2 className="vl-mp-section-title">
                  <span>{group.title}</span>
                  <span className="vl-mp-section-count">{group.items.length}</span>
                </h2>
                <div className="vl-detail-skills-list">
                  {group.items.map((skill) => (
                    <div className="vl-detail-skill-row" key={skill.path}>
                      <span className="vl-skill-cube-badge">
                        <Sparkles size={13} />
                      </span>
                      <div className="vl-detail-skill-body">
                        <div className="vl-detail-skill-name">{skill.name}</div>
                        <div className="vl-detail-skill-desc">
                          {skill.description || "标准 SKILL.md 能力规范"}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="vl-mp-card-icon-btn"
                        title="在 Finder 中显示 SKILL.md"
                        onClick={() => void window.veloom.extensions.revealExtensionPath(skill.path)}
                      >
                        <FolderOpen size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
