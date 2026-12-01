import React from "react";
import {
  AtSign,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  PowerOff,
  RefreshCw,
} from "lucide-react";
import {
  buildLocalMediaUrl,
  isImageMediaExt,
  MEDIA_ARCHIVE_SUBDIRS,
  type MediaPortalKind,
  type MediaPortalProvider,
} from "../../../shared/src/media-portals.js";
import type { FileEntry, ProjectRecord } from "../../../shared/src/types.js";

interface MediaStudioSidebarProps {
  kind: MediaPortalKind;
  providers: MediaPortalProvider[];
  activeProviderId: string;
  mountedPortalIds: string[];
  loadingPortalIds: string[];
  project: ProjectRecord | null;
  assets: FileEntry[];
  previewAssetPath: string | null;
  onSelectProvider: (providerId: string) => void;
  onHibernateProvider: (providerId: string) => void;
  onSelectAsset: (entry: FileEntry) => void;
  onAttachAssetToChat: (entry: FileEntry) => void;
  onPickProject: () => void;
  onRefreshAssets: () => void;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getParentHint(relativePath: string): string {
  const idx = relativePath.lastIndexOf("/");
  return idx > 0 ? relativePath.slice(0, idx) : "项目根目录";
}

export function MediaStudioSidebar({
  kind,
  providers,
  activeProviderId,
  mountedPortalIds,
  loadingPortalIds,
  project,
  assets,
  previewAssetPath,
  onSelectProvider,
  onHibernateProvider,
  onSelectAsset,
  onAttachAssetToChat,
  onPickProject,
  onRefreshAssets,
}: MediaStudioSidebarProps) {
  const isImage = kind === "image";
  const heading = isImage ? "图片" : "视频";
  const archiveDir = MEDIA_ARCHIVE_SUBDIRS[kind];

  return (
    <aside className="vl-context ms-sidebar" aria-label={`${heading}创作导航`}>
      <div className="vl-context-heading">{heading}</div>

      <div className="vl-sidebar-group">官方入口</div>
      <nav className="ms-provider-list" aria-label={`${heading}供应商列表`}>
        {providers.map((provider) => {
          const isCurrent = !previewAssetPath && activeProviderId === provider.id;
          const isMounted = mountedPortalIds.includes(provider.id);
          const isLoading = loadingPortalIds.includes(provider.id);

          return (
            <div
              key={provider.id}
              className="ms-provider-item"
              data-active={isCurrent ? "true" : undefined}
            >
              <button
                type="button"
                className="ms-provider-row"
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => onSelectProvider(provider.id)}
              >
                <span className="ms-provider-badge" data-vendor={provider.vendor}>
                  {provider.monogram}
                </span>
                <span className="ms-provider-copy">
                  <strong className="ms-provider-name">{provider.name}</strong>
                  <span className="ms-provider-sub">{provider.subtitle}</span>
                </span>
                <span className="ms-provider-status">
                  {isLoading ? (
                    <Loader2 size={13} className="spin" />
                  ) : isMounted ? (
                    <span className="ms-live-dot" title="已在后台保活运行" />
                  ) : null}
                </span>
              </button>

              {isMounted && (
                <button
                  type="button"
                  className="ms-provider-sleep"
                  title={`休眠 ${provider.name} 页面以释放内存`}
                  aria-label={`休眠 ${provider.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onHibernateProvider(provider.id);
                  }}
                >
                  <PowerOff size={12} />
                </button>
              )}
            </div>
          );
        })}
      </nav>

      <div className="ms-sidebar-divider" />

      <div className="vl-sidebar-section-heading">
        <span>
          本项目{heading}
          {assets.length > 0 ? ` (${assets.length})` : ""}
        </span>
        {project && (
          <div className="vl-sidebar-header-actions">
            <button
              type="button"
              className="vl-icon-button"
              title="刷新项目媒体列表"
              onClick={onRefreshAssets}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        )}
      </div>

      {project ? (
        <>
          <div className="ms-archive-hint" title={`在官方页面点击下载时，将自动保存到 ${archiveDir}/`}>
            <span>下载自动归档至</span>
            <code>{archiveDir}/</code>
          </div>

          <div className="ms-asset-list">
            {assets.length === 0 ? (
              <div className="ms-asset-empty">
                {isImage ? <ImageIcon size={16} /> : <Film size={16} />}
                <span>
                  暂无本地{heading}文件。在右侧官方入口生成并下载后会自动归档到这里。
                </span>
              </div>
            ) : (
              assets.map((entry) => {
                const isSelected = previewAssetPath === entry.path;
                const isImg = isImageMediaExt(entry.ext);
                const sizeText = formatSize(entry.size);
                return (
                  <div
                    key={entry.path}
                    className="ms-asset-item"
                    data-active={isSelected ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="ms-asset-btn"
                      aria-current={isSelected ? "page" : undefined}
                      title={entry.relativePath}
                      onClick={() => onSelectAsset(entry)}
                    >
                      <span className="ms-asset-thumb">
                        {isImg ? (
                          <img
                            src={buildLocalMediaUrl(project.path, entry.path)}
                            alt={entry.name}
                            loading="lazy"
                          />
                        ) : (
                          <Film size={14} />
                        )}
                      </span>
                      <span className="ms-asset-meta">
                        <span className="ms-asset-name">{entry.name}</span>
                        <span className="ms-asset-sub">
                          {getParentHint(entry.relativePath)}
                          {sizeText ? ` · ${sizeText}` : ""}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="ms-asset-chat-btn"
                      title="带入对话让 AI 分析或继续迭代"
                      aria-label={`将 ${entry.name} 带入对话`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onAttachAssetToChat(entry);
                      }}
                    >
                      <AtSign size={12} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div className="ms-no-project-card">
          <p>关联一个本地项目文件夹后，下载的{heading}将自动归档至 <code>{archiveDir}/</code>。</p>
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onPickProject}>
            <FolderOpen size={13} />
            <span>选择项目文件夹</span>
          </button>
        </div>
      )}

      <p className="vl-sidebar-note">
        直连官方 HTTPS 入口，复用已有订阅额度；切回对话时自动后台保活不中断任务。
      </p>
    </aside>
  );
}
