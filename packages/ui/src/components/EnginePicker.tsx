import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Cpu, KeyRound, Loader2, Plus } from "lucide-react";
import type { ProviderConfigState, ProviderId, ProviderInfo } from "../../../shared/src/Types.js";

interface Props {
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  loadingConfig: boolean;
  disabled?: boolean;
  onSelectProvider: (providerId: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (thoughtLevel: string) => void;
  onOpenEngineSettings?: () => void;
}

export function EnginePicker({
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  loadingConfig,
  disabled,
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onOpenEngineSettings,
}: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const acpProviders = providers.filter((p) => p.kind !== "api" && !p.hidden);
  const apiProviders = providers.filter((p) => p.kind === "api");

  const activeProvider = providers.find((p) => p.id === providerId);
  const isApiActive = activeProvider?.kind === "api";
  const effectiveModelId = selectedModelId ?? config?.currentModelId ?? null;
  const activeModel = config?.models.find((m) => m.value === effectiveModelId);
  const effectiveThought = selectedThoughtLevel ?? config?.currentThoughtLevel ?? null;
  const activeThought = config?.thoughtLevels.find((t) => t.value === effectiveThought);

  const labelParts = [...new Set([
    activeProvider?.label ?? providerId,
    activeModel?.name ?? (loadingConfig ? "加载模型..." : null),
    activeThought?.name ?? null,
  ].filter(Boolean))];

  return (
    <div className="engine-picker" ref={wrapRef}>
      {open && (
        <div className="engine-popover" role="dialog" aria-label="引擎、模型与思考强度设置">
          <div className="engine-section">
            <div className="engine-section-label">本地引擎 (ACP)</div>
            {acpProviders.length === 0 ? (
              <div className="engine-empty">暂未检测到已安装的 CLI Agent，可在下方一键添加</div>
            ) : (
              <div className="engine-provider-grid">
                {acpProviders.map((p) => {
                  const isSelected = p.id === providerId;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`engine-provider-btn ${isSelected ? "active" : ""}`}
                      disabled={!p.ready}
                      title={
                        p.ready
                          ? `${p.label} (${p.cliVersion ?? "已就绪"})`
                          : `${p.label}（需补齐 ACP 适配器）`
                      }
                      onClick={() => onSelectProvider(p.id)}
                    >
                      <span className={`status-dot ${p.ready ? "ready" : ""}`} />
                      <span className="engine-provider-name">{p.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {apiProviders.length > 0 && (
              <>
                <div className="engine-section-label" style={{ marginTop: 8 }}>
                  直连模型 API
                </div>
                <div className="engine-provider-grid">
                  {apiProviders.map((p) => {
                    const isSelected = p.id === providerId;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`engine-provider-btn ${isSelected ? "active" : ""}`}
                        disabled={!p.ready}
                        title={p.ready ? `${p.label} (${p.vendor})` : `${p.label}（未启用或缺少配置）`}
                        onClick={() => onSelectProvider(p.id)}
                      >
                        <span className={`status-dot ${p.ready ? "ready" : ""}`} />
                        <span className="engine-provider-name">{p.label}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          <div className="engine-section">
            <div className="engine-section-label">
              <span>模型</span>
              {loadingConfig && <Loader2 size={12} className="spin" />}
            </div>
            {loadingConfig && (!config || config.models.length === 0) ? (
              <div className="engine-empty">正在读取 {activeProvider?.label} 可用模型...</div>
            ) : !config || config.models.length === 0 ? (
              <div className="engine-empty">当前引擎使用默认模型</div>
            ) : (
              <div className="engine-model-list">
                {config.models.map((m) => {
                  const isSelected = m.value === effectiveModelId;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      className={`engine-model-row ${isSelected ? "active" : ""}`}
                      onClick={() => onSelectModel(m.value)}
                    >
                      <div className="engine-model-text">
                        <span className="engine-model-name">{m.name}</span>
                        {m.description && <span className="engine-model-desc">{m.description}</span>}
                      </div>
                      {isSelected && <Check size={14} />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="engine-section">
            <div className="engine-section-label">思考强度</div>
            {!config || config.thoughtLevels.length === 0 ? (
              <div className="engine-empty">当前模型不支持独立调节思考强度</div>
            ) : (
              <div className="engine-thought-row">
                {config.thoughtLevels.map((t) => {
                  const isSelected = t.value === effectiveThought;
                  return (
                    <button
                      key={t.value}
                      type="button"
                      className={`engine-thought-btn ${isSelected ? "active" : ""}`}
                      title={t.description || t.name}
                      onClick={() => onSelectThoughtLevel(t.value)}
                    >
                      {t.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {onOpenEngineSettings && (
            <div className="engine-section">
              <button
                type="button"
                className="engine-manage-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenEngineSettings();
                }}
              >
                <Plus size={13} />
                <span>添加或管理 CLI / API 引擎…</span>
              </button>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        className={`engine-trigger ${open ? "open" : ""}`}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-label="选择引擎、模型与思考强度"
        aria-expanded={open}
        title={labelParts.join(" · ")}
      >
        {isApiActive ? <KeyRound size={13} /> : <Cpu size={13} />}
        <span className="engine-trigger-text">{labelParts.join(" · ")}</span>
        <ChevronDown size={13} />
      </button>
    </div>
  );
}
