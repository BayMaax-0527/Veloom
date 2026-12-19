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
import type { ProviderInfo } from "../../../shared/src/Types.js";
import {
  buildInstalledPluginGroups,
  categorySortIndex,
  getInstalledGroupLabel,
  normalizeUnifiedCategory,
} from "./PluginPresentation.js";
import { type InstalledPluginEntry, PluginAvatar } from "./PluginsSidebar.js";
import { ActionMenu } from "./PluginsWorkbenchHelpers.js";
import { describeInstalledPluginScope } from "./LoomiScopeAddDrawer.js";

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
  const [search, setSearch] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const group = useMemo(() => {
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
  }, [groupId, installedEntries, providers]);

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
  }, [filteredEntries, search]);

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
    const needsConfig = entry.enabled && entry.authState === "needs_config";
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
            {!scopeMeta.isMemoryInternal && scopeMeta.canEnterLoomiScope && (
              <span
                className="vl-mp-scope-tag"
                title="具备只读数据源，可在 Loomi「视野 -> 添加来源」中一键接入"
              >
                可入 Loomi 视野
              </span>
            )}
            {!entry.enabled && <span className="vl-mp-scope-tag">已停用</span>}
            {needsLogin && <span className="vl-mp-scope-tag is-warn">待登录</span>}
            {needsConfig && <span className="vl-mp-scope-tag is-warn">待配置</span>}
          </div>
          <p className="vl-mp-card-desc">{entry.shortDescription || entry.sourceName}</p>
        </div>

        <div className="vl-mp-card-action">
          <button
            type="button"
            className="vl-mp-card-icon-btn installed"
            title="查看详情与配置"
            aria-label={`查看 ${entry.displayName} 详情`}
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
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={`已安装 · ${group.label}`}>
        <div className="vl-catalog-start">
          {navCapsule ?? (
            <h1 tabIndex={-1} className="vl-capsule-pill vl-capsule-identity">
              {group.kind === "common" ? <Blocks size={15} /> : <Terminal size={15} />}
              <span className="vl-capsule-title">{group.label}</span>
              <span className="vl-capsule-count">{group.entries.length} 个</span>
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
              placeholder={`搜索「${group.label}」`}
              aria-label={`搜索已安装的${group.label}`}
            />
            {search && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清除搜索"
                aria-label="清除搜索"
                onClick={() => setSearch("")}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新已安装插件"
            aria-label="刷新已安装插件"
            disabled={refreshing || loadingCatalog}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={15} className={refreshing || loadingCatalog ? "spin" : undefined} />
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
        {loadingCatalog && group.kind === "cli" && group.entries.length === 0 && !search.trim() ? (
          <div
            className="vl-mp-skeleton-stage"
            role="status"
            aria-label={`正在同步 ${group.label} 已安装插件`}
          >
            <div className="vl-mp-skeleton-caption">正在同步 {group.label} 已安装插件…</div>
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
                ? `未在「${group.label}」中找到匹配的已安装插件`
                : `当前暂未安装「${group.label}」插件`}
            </span>
            {search.trim() ? (
              <button type="button" className="vl-mp-secondary-btn" onClick={() => setSearch("")}>
                清空搜索
              </button>
            ) : (
              <button type="button" className="vl-mp-secondary-btn" onClick={onOpenMarketplace}>
                <Compass size={14} />
                <span>浏览插件市场</span>
              </button>
            )}
          </div>
        ) : sections ? (
          <div className="vl-mp-sections">
            {sections.map((sec) => (
              <section className="vl-mp-section" key={sec.title}>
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
