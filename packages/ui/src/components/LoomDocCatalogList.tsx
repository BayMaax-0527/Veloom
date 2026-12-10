import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  BookMarked,
  Briefcase,
  FolderInput,
  History,
  Inbox,
  Layers,
  Lightbulb,
  MoreHorizontal,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
  Wand2,
  Wrench,
  X,
} from "lucide-react";
import type { LoomDocRole, LoomDocSummaryCard } from "../../../shared/src/Types.js";
import { LOOM_ROLE_LABEL, type LoomDocCategoryFilter } from "./LoomSidebarV2.js";
import { ViewFilterStrip, type ViewFilterItem } from "./ViewFilterStrip.js";

function LoomDocsEmptyMark() {
  return (
    <span className="lv2-empty-constellation" aria-hidden="true">
      <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
        <rect x="14" y="12" width="36" height="40" rx="8" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.5" />
        <path d="M22 24H42" stroke="var(--vl-accent-blue)" strokeWidth="2.1" strokeLinecap="round" />
        <path d="M22 33H38" stroke="currentColor" strokeOpacity="0.46" strokeWidth="2" strokeLinecap="round" />
        <path d="M22 41H33" stroke="currentColor" strokeOpacity="0.28" strokeWidth="2" strokeLinecap="round" />
      </svg>
    </span>
  );
}

const ROLE_ICON: Record<LoomDocCategoryFilter, React.ComponentType<{ size?: number }>> = {
  all: Layers,
  entity: Users,
  matter: Briefcase,
  domain: Lightbulb,
  case: BookMarked,
  playbook: Wrench,
};

export interface LoomDocCatalogListProps {
  docs: LoomDocSummaryCard[];
  activeRoleFilter: LoomDocCategoryFilter;
  viewNavItems?: ViewFilterItem[];
  roleNavItems?: ViewFilterItem[];
  configAlertHint?: string;
  configAlertTarget?: "identity" | "sources";
  configHasAlert?: boolean;
  configHasError?: boolean;
  maxDocs?: number;
  totalChars?: number;
  maxTotalChars?: number;
  searchQuery: string;
  loading?: boolean;
  busy?: boolean;
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  notice?: string | null;
  error?: string | null;
  moreMenuOpen: boolean;
  moreMenuRef: React.RefObject<HTMLDivElement | null>;
  onToggleMoreMenu: () => void;
  onCloseMoreMenu: () => void;
  onClearCycleFeedback?: () => void;
  onClearNotice: () => void;
  onSearchQueryChange: (query: string) => void;
  onOpenConfig: (section: "identity" | "sources") => void;
  onRefresh: () => void;
  onRunFastCycle: () => Promise<void>;
  onRunSlowGardener: () => Promise<void>;
  onOpenActivity?: () => void;
  onOpenQuickInbox: () => void;
  onMigrateLegacy: () => Promise<void>;
  onSelectDoc: (docId: string) => void;
  onOpenDocForAiRewrite: (docId: string) => void;
  onDeleteDoc: (doc: LoomDocSummaryCard) => Promise<void>;
  formatDate: (iso: string | null | undefined) => string;
}

export function LoomDocCatalogList({
  docs,
  activeRoleFilter,
  viewNavItems,
  roleNavItems,
  configAlertHint = "配置身份、规则、纳入的工作区文件夹、插件与收集原件",
  configAlertTarget = "identity",
  configHasAlert = false,
  configHasError = false,
  maxDocs = 300,
  totalChars,
  maxTotalChars = 1_000_000,
  searchQuery,
  loading = false,
  busy = false,
  runningCycle,
  cycleFeedback,
  notice,
  error,
  moreMenuOpen,
  moreMenuRef,
  onToggleMoreMenu,
  onCloseMoreMenu,
  onClearCycleFeedback,
  onClearNotice,
  onSearchQueryChange,
  onOpenConfig,
  onRefresh,
  onRunFastCycle,
  onRunSlowGardener,
  onOpenActivity,
  onOpenQuickInbox,
  onMigrateLegacy,
  onSelectDoc,
  onOpenDocForAiRewrite,
  onDeleteDoc,
  formatDate,
}: LoomDocCatalogListProps) {
  const [confirmDelete, setConfirmDelete] = useState<LoomDocSummaryCard | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const visibleDocs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return docs
      .filter((doc) => {
        if (activeRoleFilter !== "all" && doc.role !== activeRoleFilter) return false;
        if (!q) return true;
        const hay = [
          doc.title,
          LOOM_ROLE_LABEL[doc.role],
          doc.semanticSummary,
          doc.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [docs, activeRoleFilter, searchQuery]);

  const HeaderIcon = ROLE_ICON[activeRoleFilter];
  const categoryTitle = activeRoleFilter === "all" ? "全部文档" : LOOM_ROLE_LABEL[activeRoleFilter];

  const handleConfirmDelete = async () => {
    if (!confirmDelete || deletingId) return;
    const target = confirmDelete;
    setDeletingId(target.docId);
    try {
      await onDeleteDoc(target);
      setConfirmDelete(null);
    } finally {
      setDeletingId(null);
    }
  };

  const getRoleIcon = (role: LoomDocRole) => {
    const IconComp = ROLE_ICON[role];
    return <IconComp size={15} />;
  };

  const emptyCopy = searchQuery.trim()
    ? `没有与「${searchQuery.trim()}」匹配的脉络文档。`
    : activeRoleFilter === "all"
      ? "脉络文档由对话沉淀、工作区扫描、快速收集与已配置信息来源自动生成；点击上方「立即更新」即可提炼。"
      : `当前「${categoryTitle}」分类暂无已沉淀文档，可在对话中开启脉络或点击「立即更新」自动沉淀。`;

  return (
    <div className="lv2-page vl-management-page vl-loom-doc-catalog-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="脉络文档列表">
        <div className="vl-catalog-start">
          {viewNavItems || roleNavItems ? (
            <>
              {viewNavItems && <ViewFilterStrip ariaLabel="脉络视图" items={viewNavItems} />}
              {roleNavItems && <ViewFilterStrip ariaLabel="脉络文档分类" items={roleNavItems} />}
            </>
          ) : (
            <div className="vl-capsule-pill vl-capsule-identity">
              <HeaderIcon size={15} />
              <span className="vl-capsule-title">{categoryTitle}</span>
              <span className="vl-capsule-count">
                {activeRoleFilter === "all" && !searchQuery.trim() && typeof totalChars === "number"
                  ? `${docs.length}/${maxDocs} 篇 · ${(totalChars / 10000).toFixed(1)}/${Math.round(maxTotalChars / 10000)} 万字`
                  : `${visibleDocs.length} 篇`}
              </span>
            </div>
          )}
        </div>

        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              placeholder="搜索脉络文档"
              aria-label="搜索脉络文档"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => onSearchQueryChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon vl-loom-config-icon-btn"
            onClick={() => onOpenConfig(configAlertTarget)}
            title={configAlertHint}
            aria-label="配置脉络"
          >
            <SlidersHorizontal size={14} />
            {configHasAlert && (
              <span
                className={`lv2-config-dot${configHasError ? " is-error" : ""}`}
                aria-label={configAlertHint}
              />
            )}
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busy || runningCycle}
            onClick={() => void onRunFastCycle()}
            title="扫描已纳入的工作区文件夹、已开启「脉络」的对话、快速收集与已启用插件源"
          >
            <Sparkles size={14} />
            <span>{runningCycle ? "更新中…" : "更新"}</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title="刷新脉络文档"
            aria-label="刷新脉络文档"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={14} className={loading ? "spin" : undefined} />
          </button>
          <div className="vl-loom-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              data-tooltip="更多脉络维护操作"
              aria-label="更多脉络维护操作"
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              onClick={onToggleMoreMenu}
            >
              <MoreHorizontal size={15} />
            </button>
            {moreMenuOpen && (
              <div className="vl-dropdown-menu vl-loom-more-menu" role="menu">
                {onOpenActivity && (
                  <button
                    type="button"
                    className="vl-dropdown-item"
                    role="menuitem"
                    onClick={() => {
                      onCloseMoreMenu();
                      onOpenActivity();
                    }}
                  >
                    <History size={14} />
                    <span>脉络最近动态</span>
                  </button>
                )}
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  disabled={busy || runningCycle}
                  onClick={() => {
                    onCloseMoreMenu();
                    void onRunSlowGardener();
                  }}
                >
                  <Wand2 size={14} />
                  <span>整理归档</span>
                </button>
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  onClick={() => {
                    onCloseMoreMenu();
                    onOpenQuickInbox();
                  }}
                >
                  <Inbox size={14} />
                  <span>打开快速收集浮窗</span>
                </button>
                <button
                  type="button"
                  className="vl-dropdown-item"
                  role="menuitem"
                  disabled={busy || runningCycle}
                  onClick={() => void onMigrateLegacy()}
                >
                  <FolderInput size={14} />
                  <span>导入旧脉络目录…</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {(cycleFeedback || notice || error || confirmDelete) && (
        <div className="vl-todo-catalog-banners">
          {confirmDelete && (
            <div className="lv2-inline-confirm">
              <span>
                确定删除「{confirmDelete.title}」吗？引用该文档的推演会标为来源缺失，依赖它的待授权草稿将自动失效。
              </span>
              <div className="lv2-action-group">
                <button type="button" className="lv2-btn sm" onClick={() => setConfirmDelete(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="lv2-btn sm danger"
                  disabled={Boolean(deletingId)}
                  onClick={() => void handleConfirmDelete()}
                >
                  确认删除
                </button>
              </div>
            </div>
          )}
          {cycleFeedback && (
            <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
              <div className="lv2-callout-body">{cycleFeedback.text}</div>
              {onClearCycleFeedback && (
                <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
                  知道了
                </button>
              )}
            </div>
          )}
          {notice && (
            <div className="lv2-toast" role="status">
              <span>{notice}</span>
              <button type="button" className="lv2-btn sm subtle" onClick={onClearNotice}>
                知道了
              </button>
            </div>
          )}
          {error && (
            <div className="lv2-callout danger" role="alert">
              <AlertTriangle size={15} />
              <div className="lv2-callout-body">{error}</div>
            </div>
          )}
        </div>
      )}

      {visibleDocs.length === 0 ? (
        <div className="lv2-todo-stage-wrap">
          <div className="lv2-todo-stage-frame">
            <div className="lv2-empty-stage">
              <LoomDocsEmptyMark />
              <h3>
                {searchQuery.trim()
                  ? "没有匹配的脉络文档"
                  : activeRoleFilter === "all"
                    ? "暂无已沉淀脉络文档"
                    : `暂无「${categoryTitle}」文档`}
              </h3>
              <p>{emptyCopy}</p>
              <div className="lv2-empty-actions">
                {searchQuery.trim() ? (
                  <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={() => onSearchQueryChange("")}>
                    <X size={14} />
                    <span>清空搜索</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="vl-capsule-pill vl-capsule-primary"
                      disabled={busy || runningCycle}
                      onClick={() => void onRunFastCycle()}
                    >
                      <Sparkles size={14} />
                      <span>{runningCycle ? "正在更新…" : "立即更新"}</span>
                    </button>
                    <button
                      type="button"
                      className="vl-capsule-pill vl-capsule-neutral"
                      onClick={() => onOpenConfig("sources")}
                    >
                      <SlidersHorizontal size={14} />
                      <span>配置信息来源</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="vl-todo-catalog-scroll">
          <div className="vl-loom-doc-table" role="list" aria-label={`${categoryTitle}列表`}>
            <div className="vl-loom-doc-columns" aria-hidden="true">
              <span>脉络文档</span>
              <span>分类</span>
              <span className="vl-loom-doc-col-meta">字数 / 状态</span>
              <span>更新时间</span>
              <span className="space-col-actions">操作</span>
            </div>
            {visibleDocs.map((doc) => {
              const subtitle =
                doc.semanticSummary.trim() || (doc.tags.length > 0 ? doc.tags.slice(0, 4).join(" · ") : "");
              const isBusy = deletingId === doc.docId;

              return (
                <div key={doc.docId} role="listitem" className="vl-loom-doc-row">
                  <div className="vl-todo-row-main">
                    <span className="vl-todo-row-glyph" aria-hidden="true">
                      {getRoleIcon(doc.role)}
                    </span>
                    <button
                      type="button"
                      className="vl-todo-row-open"
                      onClick={() => onSelectDoc(doc.docId)}
                    >
                      <strong className="vl-todo-row-title">{doc.title}</strong>
                      {subtitle && <small className="vl-todo-row-summary">{subtitle}</small>}
                    </button>
                  </div>

                  <div className="vl-todo-row-cell">
                    <span className="lv2-badge">{LOOM_ROLE_LABEL[doc.role]}</span>
                  </div>

                  <div className="vl-loom-doc-meta vl-loom-doc-row-meta">
                    <span className="vl-loom-doc-chars">{doc.bodyCharCount} 字</span>
                    {doc.semanticStale && <span className="lv2-badge tone-warn">待刷新</span>}
                    {doc.temperature === "cold" && <span className="lv2-badge">已归档</span>}
                  </div>

                  <div className="vl-todo-row-time is-muted">{formatDate(doc.updatedAt)}</div>

                  <div className="vl-todo-row-actions">
                    <button
                      type="button"
                      className="icon-btn-sm"
                      title="用 AI 整理或重写文档"
                      aria-label={`用 AI 整理重写「${doc.title}」`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDocForAiRewrite(doc.docId);
                      }}
                    >
                      <Wand2 size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm vl-todo-row-delete"
                      title="删除文档"
                      aria-label={`删除「${doc.title}」`}
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDelete(doc);
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
