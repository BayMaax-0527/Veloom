import type { ProviderInfo } from "@veloom/shared/CoreTypes.js";
import { buildCachedPluginIconUrl, PLUGIN_ICON_PROXY_ORIGIN } from "@veloom/shared/PluginMarketplaceTypes.js";
import { Cpu, KeyRound } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  type ProviderBrandId,
  type ProviderBrandInput,
  resolveProviderBrand,
} from "./ProviderBrandResolver.js";
import { PROVIDER_BRAND_SVGS } from "./ProviderBrandSvgData.js";

const MAX_REMOTE_ICON_CACHE = 256;
const remoteIconStatus = new Map<string, "ok" | "error">();
const remoteIconWaiters = new Map<string, Set<() => void>>();

function rememberRemoteIconStatus(url: string, state: "ok" | "error"): void {
  if (remoteIconStatus.has(url)) remoteIconStatus.delete(url);
  else if (remoteIconStatus.size >= MAX_REMOTE_ICON_CACHE) {
    const oldest = remoteIconStatus.keys().next().value;
    if (oldest) remoteIconStatus.delete(oldest);
  }
  remoteIconStatus.set(url, state);
}

/**
 * Resolves a provider icon URL into a local cached `veloom-media://plugin-icon/` URL
 * so the high-privilege renderer never fetches external `https://` resources directly.
 */
export function resolveProxiedBrandIconUrl(raw?: string | null, useLocalIconCache = false): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /["'()\\]/.test(trimmed)) return null;
  if (trimmed.startsWith(`${PLUGIN_ICON_PROXY_ORIGIN}/`)) return trimmed;
  if (!trimmed.startsWith("https://")) return null;
  if (!useLocalIconCache) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return buildCachedPluginIconUrl([parsed.toString()]);
  } catch {
    return null;
  }
}

function useRemoteIconLoaded(url: string | null): boolean {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!url || typeof Image === "undefined") return;
    if (remoteIconStatus.has(url)) return;

    let listeners = remoteIconWaiters.get(url);
    const notify = () => setTick((n) => n + 1);
    if (listeners) {
      listeners.add(notify);
      return () => {
        listeners?.delete(notify);
      };
    }

    listeners = new Set([notify]);
    remoteIconWaiters.set(url, listeners);
    const img = new Image();
    img.referrerPolicy = "no-referrer";
    const finish = (state: "ok" | "error") => {
      rememberRemoteIconStatus(url, state);
      const pending = remoteIconWaiters.get(url);
      remoteIconWaiters.delete(url);
      if (pending) {
        for (const fn of pending) {
          fn();
        }
      }
    };
    img.onload = () => finish("ok");
    img.onerror = () => finish("error");
    img.src = url;

    return () => {
      remoteIconWaiters.get(url)?.delete(notify);
    };
  }, [url]);

  return Boolean(url && remoteIconStatus.get(url) === "ok");
}

function BuiltInBrandSvg({
  brandId,
  size,
  className,
}: {
  brandId: ProviderBrandId;
  size: number;
  className?: string;
}) {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "");
  const spec = PROVIDER_BRAND_SVGS[brandId];

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className ? `vl-brand-icon ${className}` : "vl-brand-icon"}
      aria-hidden="true"
    >
      {spec.gradients && spec.gradients.length > 0 && (
        <defs>
          {spec.gradients.map((g) => (
            <linearGradient
              key={g.key}
              id={`vl-brand-${uid}-${g.key}`}
              x1={g.x1}
              y1={g.y1}
              x2={g.x2}
              y2={g.y2}
              gradientUnits={g.gradientUnits}
            >
              {g.stops.map((stop, idx) => (
                <stop key={idx} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
              ))}
            </linearGradient>
          ))}
        </defs>
      )}
      {spec.shapes.map((shape, idx) => {
        if (shape.kind === "circle") {
          return <circle key={idx} cx={shape.cx} cy={shape.cy} r={shape.r} fill={shape.fill} />;
        }
        const fill = shape.gradKey ? `url(#vl-brand-${uid}-${shape.gradKey})` : shape.fill;
        return <path key={idx} d={shape.d} fill={fill} fillRule={shape.fillRule} />;
      })}
    </svg>
  );
}

export interface ProviderBrandIconProps {
  provider?: ProviderBrandInput | ProviderInfo | null;
  brandId?: ProviderBrandId | null;
  modelId?: string | null;
  iconUrl?: string | null;
  kind?: "acp" | "api";
  size?: number;
  className?: string;
}

export function ProviderBrandIcon({
  provider,
  brandId: explicitBrandId,
  modelId,
  iconUrl: explicitIconUrl,
  kind,
  size = 14,
  className,
}: ProviderBrandIconProps) {
  const resolvedBrand =
    explicitBrandId ??
    resolveProviderBrand(
      provider
        ? {
            ...provider,
            kind: kind ?? provider.kind,
            modelId: modelId ?? ("modelId" in provider ? provider.modelId : null),
          }
        : modelId
          ? { kind: kind ?? "api", modelId }
          : null
    );

  const useLocalIconCache = Boolean(tryGetVeloomClient());
  const rawRemoteUrl = explicitIconUrl ?? (provider && "iconUrl" in provider ? provider.iconUrl : null);
  const proxiedUrl = resolvedBrand ? null : resolveProxiedBrandIconUrl(rawRemoteUrl, useLocalIconCache);
  const remoteLoaded = useRemoteIconLoaded(proxiedUrl);

  if (resolvedBrand) {
    return <BuiltInBrandSvg brandId={resolvedBrand} size={size} className={className} />;
  }

  if (proxiedUrl && remoteLoaded) {
    return (
      <img
        src={proxiedUrl}
        width={size}
        height={size}
        alt=""
        referrerPolicy="no-referrer"
        decoding="async"
        className={className ? `vl-brand-icon ${className}` : "vl-brand-icon"}
        style={{ width: size, height: size, objectFit: "contain" }}
        aria-hidden="true"
      />
    );
  }

  const isApi =
    kind === "api" || provider?.kind === "api" || Boolean(provider?.id && provider.id.startsWith("api:"));

  const fallbackClass = className
    ? `vl-brand-icon vl-brand-fallback ${className}`
    : "vl-brand-icon vl-brand-fallback";
  return isApi ? (
    <KeyRound size={size} className={fallbackClass} aria-hidden="true" />
  ) : (
    <Cpu size={size} className={fallbackClass} aria-hidden="true" />
  );
}
