import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Blocks,
  Compass,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type {
  MarketplacePluginItem,
  McpServerConfig,
  PluginAuthState,
  PluginCapability,
  PluginEngineScope,
  PluginManifest,
  ProviderId,
} from "../../../shared/src/Types.js";

export type PluginsNavView =
  | { kind: "marketplace"; category?: string | null; categoryId?: string }
  | { kind: "skills" }
  | { kind: "detail"; itemKey: string };

export interface InstalledPluginEntry {
  key: string;
  name: string;
  displayName: string;
  shortDescription: string;
  longDescription?: string;
  version?: string;
  developer?: string;
  category: string;
  sourceName: string;
  sourceKind: "veloom" | "mcp" | "codex" | "antigravity" | "claude" | "gemini" | "dingtalk" | "custom_json";
  engineScope: PluginEngineScope;
  capabilities: PluginCapability[];
  capabilityLabels?: string[];
  enabled: boolean;
  authState: PluginAuthState;
  authHint?: string;
  brandColor?: string;
  logoUrl?: string;
  logoFallbacks?: string[];
  homepageUrl?: string;
  installPath?: string;
  defaultPrompts?: string[];
  skills: Array<{ name: string; description: string; path?: string }>;
  manifest?: PluginManifest;
  mcpServer?: McpServerConfig;
  marketplaceItem?: MarketplacePluginItem;
}

const BADGE_PALETTE = [
  "#2563EB",
  "#4F46E5",
  "#0891B2",
  "#059669",
  "#D97706",
  "#DC2626",
  "#7C3AED",
  "#334155",
];

export function pickPluginAccent(seed: string, explicit?: string): string {
  if (explicit && /^#[0-9a-f]{3,8}$/i.test(explicit)) return explicit;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return BADGE_PALETTE[Math.abs(hash) % BADGE_PALETTE.length];
}

export function engineScopeLabel(scope: PluginEngineScope): string {
  switch (scope) {
    case "all":
      return "全引擎通用";
    case "codex":
      return "仅 Codex";
    case "antigravity":
      return "仅 Antigravity";
    case "claude":
      return "仅 Claude";
    case "gemini":
      return "仅 Gemini";
  }
}

export function matchesEngineScope(
  scope: PluginEngineScope,
  activeProviderId: ProviderId | null | undefined
): boolean {
  if (scope === "all" || !activeProviderId) return true;
  if (activeProviderId.startsWith("api:")) return false;
  return scope === activeProviderId;
}

const SAFE_AVATAR_URL =
  /^(?:https?:\/\/|data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,)/i;

function isGoogleFaviconPlaceholder(url: string, img: HTMLImageElement): boolean {
  return (
    (url.includes("google.com/s2/favicons") || url.includes("gstatic.com/faviconV2")) &&
    img.naturalWidth <= 16 &&
    img.naturalHeight <= 16
  );
}

export function PluginAvatar({
  name,
  brandColor,
  logoUrl,
  logoFallbacks,
  size = 20,
}: {
  name: string;
  brandColor?: string;
  logoUrl?: string;
  logoFallbacks?: string[];
  size?: number;
}) {
  const candidates = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of [logoUrl, ...(logoFallbacks ?? [])]) {
      if (!raw || seen.has(raw) || !SAFE_AVATAR_URL.test(raw)) continue;
      seen.add(raw);
      out.push(raw);
    }
    return out;
  }, [logoUrl, logoFallbacks]);

  const candidatesKey = candidates.join("\n");
  const prevKeyRef = useRef(candidatesKey);
  const [candidateIdx, setCandidateIdx] = useState(0);
  const [imgState, setImgState] = useState<"loading" | "loaded" | "failed">("loading");
  const imgRef = useRef<HTMLImageElement | null>(null);

  if (prevKeyRef.current !== candidatesKey) {
    prevKeyRef.current = candidatesKey;
    if (candidateIdx !== 0) setCandidateIdx(0);
    if (imgState !== "loading") setImgState("loading");
  }

  const currentUrl = candidates[candidateIdx];
  const isDataUri = Boolean(currentUrl?.startsWith("data:"));
  const canTryImg = Boolean(currentUrl && imgState !== "failed");
  const showLoadedImg = canTryImg && (isDataUri || imgState === "loaded");

  const advanceOrFail = () => {
    if (candidateIdx + 1 < candidates.length) {
      setCandidateIdx((idx) => idx + 1);
      setImgState("loading");
    } else {
      setImgState("failed");
    }
  };

  // Hydrate synchronously cached images & advance past stalling hosts if another fallback exists.
  useEffect(() => {
    if (!currentUrl || isDataUri || imgState !== "loading") return;
    const img = imgRef.current;
    if (img && img.complete) {
      if (img.naturalWidth > 0) {
        if (isGoogleFaviconPlaceholder(currentUrl, img)) {
          advanceOrFail();
        } else {
          setImgState("loaded");
        }
        return;
      }
      advanceOrFail();
      return;
    }
    if (candidateIdx + 1 >= candidates.length) return;
    const timer = window.setTimeout(() => {
      setCandidateIdx((idx) => (idx === candidateIdx ? idx + 1 : idx));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [currentUrl, isDataUri, imgState, candidateIdx, candidates.length]);

  const bg = pickPluginAccent(name, brandColor);
  const letter = (name.trim()[0] || "P").toUpperCase();
  const radius = size >= 44 ? 12 : size >= 34 ? 10 : 6;
  const pad = size >= 34 ? 6 : 2;

  return (
    <span
      className={`vl-plugin-avatar ${showLoadedImg ? "vl-plugin-avatar-img" : ""}`}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: showLoadedImg ? undefined : bg,
        fontSize: Math.max(10, Math.round(size * 0.46)),
      }}
      aria-hidden="true"
    >
      {!showLoadedImg && <span>{letter}</span>}
      {canTryImg && currentUrl && (
        <img
          ref={imgRef}
          key={currentUrl}
          src={currentUrl}
          alt=""
          width={size - pad}
          height={size - pad}
          referrerPolicy="no-referrer"
          decoding="async"
          className={`vl-plugin-avatar-pic ${showLoadedImg ? "loaded" : ""}`}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (isGoogleFaviconPlaceholder(currentUrl, img)) {
              advanceOrFail();
            } else {
              setImgState("loaded");
            }
          }}
          onError={advanceOrFail}
        />
      )}
    </span>
  );
}

interface PluginsSidebarProps {
  activeView: PluginsNavView;
  onSelectView: (view: PluginsNavView) => void;
  installedEntries: InstalledPluginEntry[];
  skillsCount: number;
  activeProviderId: ProviderId;
  activeEngineLabel: string;
  engineFilterOnlyCurrent: boolean;
  onToggleEngineFilter: (onlyCurrent: boolean) => void;
}

export function PluginsSidebar({
  activeView,
  onSelectView,
  installedEntries,
  skillsCount,
  activeProviderId,
  activeEngineLabel,
  engineFilterOnlyCurrent,
  onToggleEngineFilter,
}: PluginsSidebarProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");

  const hasEngineExclusive = useMemo(
    () => installedEntries.some((entry) => entry.engineScope !== "all"),
    [installedEntries]
  );

  const visibleInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    return installedEntries.filter((entry) => {
      // Built-in single-space Loom is now native; hide the retired legacy Loom plugin when disabled
      if (entry.manifest?.id === "veloom.context-loom" && !entry.enabled) {
        return false;
      }
      if (engineFilterOnlyCurrent && !matchesEngineScope(entry.engineScope, activeProviderId)) {
        return false;
      }
      if (!q) return true;
      return (
        entry.displayName.toLowerCase().includes(q) ||
        entry.name.toLowerCase().includes(q) ||
        entry.shortDescription.toLowerCase().includes(q)
      );
    });
  }, [installedEntries, engineFilterOnlyCurrent, activeProviderId, query]);

  return (
    <aside className="vl-context-sidebar vl-plugins-sidebar" aria-label="插件与技能导航">
      <div className="vl-plugins-side-head">
        <span className="vl-plugins-side-title">插件与技能</span>
        <button
          type="button"
          className={`vl-icon-button vl-icon-btn-xs ${searchOpen ? "active" : ""}`}
          title={searchOpen ? "收起筛选" : "筛选已安装插件"}
          ref={searchButton} aria-expanded={searchOpen} aria-label={searchOpen ? "收起已安装插件筛选" : "筛选已安装插件"}
          onClick={() => {
            setSearchOpen((prev) => {
              if (prev) setQuery("");
              return !prev;
            });
          }}
        >
          {searchOpen ? <X size={14} /> : <Search size={14} />}
        </button>
      </div>

      {searchOpen && (
        <div className="vl-plugins-side-search">
          <Search size={13} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选已安装插件…" aria-label="已安装插件筛选" onKeyDown={(e) => {
              if (e.key === "Escape") { setQuery(""); setSearchOpen(false); searchButton.current?.focus(); }
            }} autoFocus
          />
          {query && (
            <button type="button" title="清除已安装插件筛选" aria-label="清除已安装插件筛选" className="vl-input-clear" onClick={() => setQuery("")}>
              <X size={12} />
            </button>
          )}
        </div>
      )}

      <div className="vl-plugins-top-links">
        <button
          type="button"
          className={`vl-plugin-nav-row ${activeView.kind === "marketplace" ? "active" : ""}`}
          aria-current={activeView.kind === "marketplace" ? "page" : undefined}
          onClick={() => onSelectView({ kind: "marketplace", category: null })}
        >
          <span className="vl-plugin-nav-icon">
            <Compass size={15} />
          </span>
          <span className="vl-plugin-nav-label">插件市场</span>
        </button>

        <button
          type="button"
          className={`vl-plugin-nav-row ${activeView.kind === "skills" ? "active" : ""}`}
          aria-current={activeView.kind === "skills" ? "page" : undefined}
          onClick={() => onSelectView({ kind: "skills" })}
        >
          <span className="vl-plugin-nav-icon">
            <Sparkles size={15} />
          </span>
          <span className="vl-plugin-nav-label">技能</span>
          {skillsCount > 0 && <span className="vl-plugin-nav-count">{skillsCount}</span>}
        </button>
      </div>

      <div className="vl-plugins-installed-head">
        <span>已安装</span>
        {hasEngineExclusive && (
          <button
            type="button"
            aria-pressed={engineFilterOnlyCurrent} className={`vl-plugin-engine-mini ${engineFilterOnlyCurrent ? "active" : ""}`}
            title={
              engineFilterOnlyCurrent
                ? `仅显示当前引擎（${activeEngineLabel}）可用插件，点击显示全部`
                : `点击只看当前引擎（${activeEngineLabel}）可用插件`
            }
            onClick={() => onToggleEngineFilter(!engineFilterOnlyCurrent)}
          >
            {engineFilterOnlyCurrent ? activeEngineLabel : "全部"}
          </button>
        )}
      </div>

      <div className="vl-plugins-installed-list">
        {visibleInstalled.length === 0 ? (
          <div className="vl-plugins-side-empty">
            <Blocks size={16} />
            <span>{query ? "未匹配到已安装插件" : "暂无已安装插件"}</span>
          </div>
        ) : (
          visibleInstalled.map((entry) => {
            const active = activeView.kind === "detail" && activeView.itemKey === entry.key;
            const needsAction = entry.enabled && (entry.authState === "needs_login" || entry.authState === "needs_config");
            return (
              <button
                key={entry.key}
                type="button"
                className={`vl-plugin-nav-row ${active ? "active" : ""} ${!entry.enabled ? "is-disabled" : ""}`}
                aria-current={active ? "page" : undefined}
                title={`${entry.displayName} — ${engineScopeLabel(entry.engineScope)}`}
                onClick={() => onSelectView({ kind: "detail", itemKey: entry.key })}
              >
                <PluginAvatar
                  name={entry.displayName}
                  brandColor={entry.brandColor}
                  logoUrl={entry.logoUrl}
                  logoFallbacks={entry.logoFallbacks}
                  size={20}
                />
                <span className="vl-plugin-nav-label">{entry.displayName}</span>
                {needsAction && (
                  <span
                    className="vl-plugin-status-dot warn"
                    title={entry.authState === "needs_login" ? "需要登录授权" : "需要完成配置"}
                  />
                )}
                {!entry.enabled && <span className="vl-plugin-nav-tag">已停用</span>}
                {entry.enabled && entry.engineScope !== "all" && (
                  <span className="vl-plugin-nav-tag">{engineScopeLabel(entry.engineScope).replace(/^仅 /, "")}</span>
                )}
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
