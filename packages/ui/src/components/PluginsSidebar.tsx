import { Blocks, Compass, Sparkles, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildCachedPluginIconUrl,
  type MarketplacePluginItem,
  type McpServerConfig,
  PLUGIN_ICON_PROXY_ORIGIN,
  type PluginAuthState,
  type PluginCapability,
  type PluginEngineScope,
  type PluginManifest,
  type ProviderId,
  type ProviderInfo,
} from "@veloom/shared";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { buildInstalledPluginGroups } from "./PluginPresentation.js";

export type PluginsNavView =
  | { kind: "marketplace"; category?: string | null; categoryId?: string }
  | { kind: "skills" }
  | { kind: "installed"; groupId: string }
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
  /^(?:veloom-media:\/\/|https?:\/\/|data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,)/i;

const MAX_LOADED_AVATAR_MEMO = 512;
const loadedAvatarUrls = new Set<string>();

function rememberLoadedAvatarUrl(url: string): void {
  if (loadedAvatarUrls.has(url)) return;
  if (loadedAvatarUrls.size >= MAX_LOADED_AVATAR_MEMO) {
    const oldest = loadedAvatarUrls.values().next().value;
    if (oldest) loadedAvatarUrls.delete(oldest);
  }
  loadedAvatarUrls.add(url);
}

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
  const useLocalIconCache = Boolean(tryGetVeloomClient());
  const candidates = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const remoteHttps: string[] = [];
    let firstRemoteIdx = -1;
    for (const raw of [logoUrl, ...(logoFallbacks ?? [])]) {
      if (!raw || seen.has(raw) || !SAFE_AVATAR_URL.test(raw)) continue;
      seen.add(raw);
      if (useLocalIconCache && /^https:\/\//i.test(raw)) {
        if (firstRemoteIdx === -1) firstRemoteIdx = out.length;
        remoteHttps.push(raw);
      } else {
        out.push(raw);
      }
    }
    if (useLocalIconCache && remoteHttps.length > 0) {
      const proxied = buildCachedPluginIconUrl(remoteHttps);
      if (proxied) {
        out.splice(firstRemoteIdx === -1 ? out.length : firstRemoteIdx, 0, proxied);
      }
    }
    return out;
  }, [logoUrl, logoFallbacks, useLocalIconCache]);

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
  const isCachedProxy = Boolean(currentUrl?.startsWith(PLUGIN_ICON_PROXY_ORIGIN));
  const isKnownLoaded = Boolean(currentUrl && loadedAvatarUrls.has(currentUrl));
  const canTryImg = Boolean(currentUrl && imgState !== "failed");
  const showLoadedImg = canTryImg && (isDataUri || isKnownLoaded || imgState === "loaded");

  const advanceOrFail = useCallback(() => {
    if (currentUrl) loadedAvatarUrls.delete(currentUrl);
    if (candidateIdx + 1 < candidates.length) {
      setCandidateIdx((idx) => idx + 1);
      setImgState("loading");
    } else {
      setImgState("failed");
    }
  }, [candidateIdx, candidates.length, currentUrl]);

  // Hydrate synchronously cached images & advance past stalling direct hosts if another fallback exists.
  useEffect(() => {
    if (!currentUrl || isDataUri || imgState !== "loading") return;
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      if (isGoogleFaviconPlaceholder(currentUrl, img)) {
        advanceOrFail();
      } else {
        rememberLoadedAvatarUrl(currentUrl);
        setImgState("loaded");
      }
      return;
    }
    if (isCachedProxy || candidateIdx + 1 >= candidates.length) return;
    const timer = window.setTimeout(() => {
      setCandidateIdx((idx) => (idx === candidateIdx ? idx + 1 : idx));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [currentUrl, isDataUri, isCachedProxy, imgState, candidateIdx, candidates.length, advanceOrFail]);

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
              rememberLoadedAvatarUrl(currentUrl);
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
  providers: ProviderInfo[];
  skillsCount: number;
}

export function PluginsSidebar({
  activeView,
  onSelectView,
  installedEntries,
  providers,
  skillsCount,
}: PluginsSidebarProps) {
  const installedGroups = useMemo(
    () => buildInstalledPluginGroups(installedEntries, providers),
    [installedEntries, providers]
  );

  return (
    <aside className="vl-context" aria-label="插件与技能导航">
      <div className="vl-context-heading">插件与技能</div>

      <div className="vl-sidebar-group">探索</div>
      <nav className="vl-context-nav" aria-label="探索与发现">
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView.kind === "marketplace" ? "page" : undefined}
          onClick={() => onSelectView({ kind: "marketplace", category: null })}
        >
          <Compass size={15} />
          <span className="vl-nav-label-flex">
            <span>插件市场</span>
          </span>
        </button>

        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView.kind === "skills" ? "page" : undefined}
          onClick={() => onSelectView({ kind: "skills" })}
        >
          <Sparkles size={15} />
          <span className="vl-nav-label-flex">
            <span>技能</span>
            {skillsCount > 0 && <small>{skillsCount}</small>}
          </span>
        </button>
      </nav>

      <div className="vl-sidebar-group">已安装</div>
      <nav className="vl-context-nav vl-context-nav-scroll" aria-label="已安装插件分组">
        {installedGroups.map((group) => {
          const active = activeView.kind === "installed" && activeView.groupId === group.id;
          return (
            <button
              key={group.id}
              type="button"
              className="vl-nav-row"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectView({ kind: "installed", groupId: group.id })}
            >
              {group.kind === "common" ? <Blocks size={15} /> : <Terminal size={15} />}
              <span className="vl-nav-label-flex">
                <span>{group.label}</span>
                <span className="vl-nav-meta-end">
                  {group.needsActionCount > 0 && (
                    <span
                      className="vl-plugin-status-dot warn"
                      title={`有 ${group.needsActionCount} 个插件需要登录或完成配置`}
                    />
                  )}
                  <small>{group.entries.length}</small>
                </span>
              </span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
