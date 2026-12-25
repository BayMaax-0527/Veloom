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
import { t as translate } from "@veloom/shared/I18n.js";
import { Blocks, Compass, Sparkles, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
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
  sourceKind: "veloom" | "mcp" | "codex" | "antigravity" | "gemini" | "dingtalk" | "custom_json";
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
      return translate("pc.scope.all");
    case "codex":
      return translate("pc.scope.only", { engine: "Codex" });
    case "antigravity":
      return translate("pc.scope.only", { engine: "Antigravity" });
    case "gemini":
      return translate("pc.scope.only", { engine: "Gemini" });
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

const SAFE_LOCAL_AVATAR_URL =
  /^(?:veloom-media:\/\/|data:image\/(?:png|jpeg|jpg|webp|svg\+xml|gif|x-icon);base64,)/i;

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
      const trimmed = raw?.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      if (/^https:\/\//i.test(trimmed)) {
        seen.add(trimmed);
        // Never emit raw https:// image requests from the high-privilege renderer;
        // only resolve external HTTPS icons through the main-process veloom-media proxy.
        if (useLocalIconCache) {
          if (firstRemoteIdx === -1) firstRemoteIdx = out.length;
          remoteHttps.push(trimmed);
        }
        continue;
      }
      if (!SAFE_LOCAL_AVATAR_URL.test(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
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
  const [loadState, setLoadState] = useState<{
    key: string;
    idx: number;
    status: "loading" | "loaded" | "failed";
  }>(() => ({ key: candidatesKey, idx: 0, status: "loading" }));
  const imgRef = useRef<HTMLImageElement | null>(null);

  const candidateIdx = loadState.key === candidatesKey ? loadState.idx : 0;
  const imgState = loadState.key === candidatesKey ? loadState.status : "loading";

  const currentUrl = candidates[candidateIdx];
  const isDataUri = Boolean(currentUrl?.startsWith("data:"));
  const isCachedProxy = Boolean(currentUrl?.startsWith(PLUGIN_ICON_PROXY_ORIGIN));
  const isKnownLoaded = Boolean(currentUrl && loadedAvatarUrls.has(currentUrl));
  const canTryImg = Boolean(currentUrl && imgState !== "failed");
  const showLoadedImg = canTryImg && (isDataUri || isKnownLoaded || imgState === "loaded");

  const advanceOrFail = useCallback(() => {
    if (currentUrl) loadedAvatarUrls.delete(currentUrl);
    if (candidateIdx + 1 < candidates.length) {
      setLoadState({ key: candidatesKey, idx: candidateIdx + 1, status: "loading" });
    } else {
      setLoadState({ key: candidatesKey, idx: candidateIdx, status: "failed" });
    }
  }, [candidateIdx, candidates.length, candidatesKey, currentUrl]);

  // Hydrate synchronously cached images & advance past stalling direct hosts if another fallback exists.
  useEffect(() => {
    if (!currentUrl || isDataUri || imgState !== "loading") return;
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      if (isGoogleFaviconPlaceholder(currentUrl, img)) {
        advanceOrFail();
      } else {
        rememberLoadedAvatarUrl(currentUrl);
        setLoadState({ key: candidatesKey, idx: candidateIdx, status: "loaded" });
      }
      return;
    }
    if (isCachedProxy || candidateIdx + 1 >= candidates.length) return;
    const timer = window.setTimeout(() => {
      setLoadState((prev) =>
        prev.key === candidatesKey && prev.idx === candidateIdx
          ? { key: candidatesKey, idx: candidateIdx + 1, status: "loading" }
          : prev
      );
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [
    currentUrl,
    isDataUri,
    isCachedProxy,
    imgState,
    candidateIdx,
    candidates.length,
    candidatesKey,
    advanceOrFail,
  ]);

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
              setLoadState({ key: candidatesKey, idx: candidateIdx, status: "loaded" });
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
  const { t, locale } = useT();
  const installedGroups = useMemo(() => {
    void locale;
    return buildInstalledPluginGroups(installedEntries, providers);
  }, [installedEntries, providers, locale]);

  return (
    <aside className="vl-context" aria-label={t("pc.sidebar.navAria")}>
      <div className="vl-context-heading">{t("pc.sidebar.heading")}</div>

      <div className="vl-sidebar-group">{t("pc.sidebar.explore")}</div>
      <nav className="vl-context-nav" aria-label={t("pc.sidebar.exploreAria")}>
        <button
          type="button"
          className="vl-nav-row"
          aria-current={activeView.kind === "marketplace" ? "page" : undefined}
          onClick={() => onSelectView({ kind: "marketplace", category: null })}
        >
          <Compass size={15} />
          <span className="vl-nav-label-flex">
            <span>{t("pc.nav.marketplace")}</span>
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
            <span>{t("pc.nav.skills")}</span>
            {skillsCount > 0 && <small>{skillsCount}</small>}
          </span>
        </button>
      </nav>

      <div className="vl-sidebar-group">{t("pc.sidebar.installed")}</div>
      <nav className="vl-context-nav vl-context-nav-scroll" aria-label={t("pc.sidebar.installedAria")}>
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
                      title={t("pc.sidebar.needsAction", { count: group.needsActionCount })}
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
