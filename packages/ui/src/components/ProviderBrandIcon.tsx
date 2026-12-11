import React, { useEffect, useId, useState } from "react";
import { Cpu, KeyRound } from "lucide-react";
import type { ProviderInfo } from "../../../shared/src/CoreTypes.js";
import {
  resolveProviderBrand,
  type ProviderBrandId,
  type ProviderBrandInput,
} from "./ProviderBrandResolver.js";
import { PROVIDER_BRAND_SVGS } from "./ProviderBrandSvgData.js";

const remoteIconStatus = new Map<string, "ok" | "error">();
const remoteIconWaiters = new Map<string, Set<() => void>>();

function sanitizeRemoteIconUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || !trimmed.startsWith("https://")) return null;
  if (/["'()\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.toString();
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
      remoteIconStatus.set(url, state);
      const pending = remoteIconWaiters.get(url);
      remoteIconWaiters.delete(url);
      pending?.forEach((fn) => fn());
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
                <stop
                  key={idx}
                  offset={stop.offset}
                  stopColor={stop.color}
                  stopOpacity={stop.opacity}
                />
              ))}
            </linearGradient>
          ))}
        </defs>
      )}
      {spec.shapes.map((shape, idx) => {
        if (shape.kind === "circle") {
          return (
            <circle
              key={idx}
              cx={shape.cx}
              cy={shape.cy}
              r={shape.r}
              fill={shape.fill}
            />
          );
        }
        const fill = shape.gradKey ? `url(#vl-brand-${uid}-${shape.gradKey})` : shape.fill;
        return (
          <path
            key={idx}
            d={shape.d}
            fill={fill}
            fillRule={shape.fillRule}
          />
        );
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

  const rawRemoteUrl =
    explicitIconUrl ??
    (provider && "iconUrl" in provider ? provider.iconUrl : null);
  const remoteUrl = resolvedBrand ? null : sanitizeRemoteIconUrl(rawRemoteUrl);
  const remoteLoaded = useRemoteIconLoaded(remoteUrl);

  if (resolvedBrand) {
    return <BuiltInBrandSvg brandId={resolvedBrand} size={size} className={className} />;
  }

  if (remoteUrl && remoteLoaded) {
    const maskCss = `url("${remoteUrl}")`;
    return (
      <span
        className={className ? `vl-brand-icon vl-brand-remote-icon ${className}` : "vl-brand-icon vl-brand-remote-icon"}
        style={{
          width: size,
          height: size,
          maskImage: maskCss,
          WebkitMaskImage: maskCss,
        }}
        aria-hidden="true"
      />
    );
  }

  const isApi =
    kind === "api" ||
    provider?.kind === "api" ||
    Boolean(provider?.id && provider.id.startsWith("api:"));

  const fallbackClass = className ? `vl-brand-icon vl-brand-fallback ${className}` : "vl-brand-icon vl-brand-fallback";
  return isApi ? (
    <KeyRound size={size} className={fallbackClass} aria-hidden="true" />
  ) : (
    <Cpu size={size} className={fallbackClass} aria-hidden="true" />
  );
}
