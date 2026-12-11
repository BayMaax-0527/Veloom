import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Plus,
  Search,
  X,
} from "lucide-react";
import { thoughtLevelsForModel, type ProviderConfigState, type ProviderId, type ProviderInfo } from "../../../shared/src/CoreTypes.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

type PickerPane = "root" | "provider" | "model" | "effort" | "mode";

interface Props {
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  selectedModeId?: string | null;
  loadingConfig: boolean;
  disabled?: boolean;
  onSelectProvider: (providerId: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (thoughtLevel: string) => void;
  onSelectMode?: (modeId: string) => void;
  onOpenEngineSettings?: () => void;
}

export function EnginePicker({
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  selectedModeId = null,
  loadingConfig,
  disabled,
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onSelectMode,
  onOpenEngineSettings,
}: Props) {
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<PickerPane>("root");
  const [modelQuery, setModelQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const closeMenu = () => {
    setOpen(false);
    setPane("root");
    setModelQuery("");
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        closeMenu();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (pane !== "root") {
          setPane("root");
          setModelQuery("");
        } else {
          closeMenu();
        }
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, pane]);

  const acpProviders = useMemo(
    () => providers.filter((p) => p.kind !== "api" && !p.hidden),
    [providers]
  );
  const apiProviders = useMemo(
    () => providers.filter((p) => p.kind === "api"),
    [providers]
  );

  const activeProvider = providers.find((p) => p.id === providerId);
  const isApiActive = activeProvider?.kind === "api";
  const effectiveModelId = selectedModelId ?? config?.currentModelId ?? null;
  const activeModel = config?.models.find((m) => m.value === effectiveModelId);
  const thoughtLevels = thoughtLevelsForModel(config, effectiveModelId);
  const effectiveThought = selectedThoughtLevel ?? config?.currentThoughtLevel ?? null;
  const activeThought = thoughtLevels.find((t) => t.value === effectiveThought);
  const modes = config?.modes ?? [];
  const effectiveModeId = selectedModeId ?? config?.currentModeId ?? null;
  const activeMode = modes.find((m) => m.value === effectiveModeId);

  const models = config?.models ?? [];
  const showModelSearch = models.length > 4;

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.value.toLowerCase().includes(q) ||
        (m.description?.toLowerCase().includes(q) ?? false)
    );
  }, [models, modelQuery]);

  useEffect(() => {
    if (open && pane === "model" && showModelSearch) {
      const timer = setTimeout(() => searchRef.current?.focus(), 20);
      return () => clearTimeout(timer);
    }
  }, [open, pane, showModelSearch]);

  const providerLabel = activeProvider?.label ?? providerId;
  const modelLabel = activeModel?.name ?? (loadingConfig ? "加载模型…" : "默认模型");
  const effortLabel = activeThought?.name ?? null;
  const modeLabel = activeMode?.name ?? null;

  const triggerPrimary = activeModel?.name
    ? activeModel.name
    : loadingConfig
      ? "加载模型…"
      : providerLabel;
  const fullTooltip = [providerLabel, activeModel?.name ?? null, effortLabel, modeLabel ? `授权：${modeLabel}` : null]
    .filter(Boolean)
    .join(" · ");

  function toggleMenu() {
    if (open) {
      closeMenu();
    } else {
      setPane("root");
      setModelQuery("");
      setOpen(true);
    }
  }

  return (
    <div className="engine-picker" ref={wrapRef}>
      {open && (
        <div
          className="engine-popover is-cascading"
          role="menu"
          aria-label="供应商、模型与思考强度设置"
        >
          {pane === "root" && (
            <div className="ec-engine-pane">
              <button
                type="button"
                role="menuitem"
                className="ec-engine-cell"
                onClick={() => setPane("provider")}
              >
                <span className="ec-engine-cell-label">供应商</span>
                <span className="ec-engine-cell-value ec-engine-cell-brand">
                  <ProviderBrandIcon
                    provider={activeProvider}
                    modelId={effectiveModelId}
                    size={13}
                    className="engine-trigger-brand"
                  />
                  <span>{providerLabel}</span>
                </span>
                <ChevronRight size={13} className="ec-engine-cell-chevron" />
              </button>

              <button
                type="button"
                role="menuitem"
                className="ec-engine-cell"
                onClick={() => {
                  setModelQuery("");
                  setPane("model");
                }}
              >
                <span className="ec-engine-cell-label">模型</span>
                <span className="ec-engine-cell-value">
                  {loadingConfig && !activeModel ? (
                    <span className="ec-engine-inline-loading">
                      <Loader2 size={11} className="spin" />
                      <span>加载中…</span>
                    </span>
                  ) : (
                    modelLabel
                  )}
                </span>
                <ChevronRight size={13} className="ec-engine-cell-chevron" />
              </button>

              <button
                type="button"
                role="menuitem"
                className="ec-engine-cell"
                disabled={thoughtLevels.length === 0}
                title={
                  thoughtLevels.length === 0
                    ? "当前模型不支持独立调节思考强度"
                    : `当前思考强度：${effortLabel ?? "默认"}`
                }
                onClick={() => setPane("effort")}
              >
                <span className="ec-engine-cell-label">思考强度</span>
                <span className="ec-engine-cell-value">
                  {thoughtLevels.length === 0 ? "不支持" : effortLabel ?? "默认"}
                </span>
                <ChevronRight size={13} className="ec-engine-cell-chevron" />
              </button>

              {!isApiActive && modes.length > 0 && onSelectMode && (
                <button
                  type="button"
                  role="menuitem"
                  className="ec-engine-cell"
                  title={`当前官方授权模式：${modeLabel ?? "默认"}`}
                  onClick={() => setPane("mode")}
                >
                  <span className="ec-engine-cell-label">授权模式</span>
                  <span className="ec-engine-cell-value">{modeLabel ?? "默认"}</span>
                  <ChevronRight size={13} className="ec-engine-cell-chevron" />
                </button>
              )}

              {onOpenEngineSettings && (
                <div className="ec-engine-footer">
                  <button
                    type="button"
                    role="menuitem"
                    className="ec-engine-cell ec-engine-manage-row"
                    onClick={() => {
                      closeMenu();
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

          {pane === "provider" && (
            <div className="ec-engine-pane">
              <div className="ec-engine-subhead">
                <button
                  type="button"
                  className="ec-engine-back-btn"
                  title="返回上级菜单"
                  onClick={() => setPane("root")}
                >
                  <ChevronLeft size={14} />
                  <span>返回</span>
                </button>
                <span className="ec-engine-subhead-title">选择供应商</span>
              </div>

              <div className="ec-engine-scroll">
                <div className="ec-engine-group-label">本地 CLI (ACP)</div>
                {acpProviders.length === 0 ? (
                  <div className="ec-engine-empty">暂未检测到已安装的 CLI Agent</div>
                ) : (
                  acpProviders.map((p) => {
                    const isSelected = p.id === providerId;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className="ec-engine-option"
                        disabled={!p.ready}
                        title={
                          p.ready
                            ? `${p.label}${p.cliVersion ? ` (${p.cliVersion})` : ""}`
                            : `${p.label}（需补齐 ACP 适配器）`
                        }
                        onClick={() => {
                          onSelectProvider(p.id);
                          setPane("root");
                        }}
                      >
                        <span className="ec-engine-option-icon">
                          <ProviderBrandIcon provider={p} size={15} />
                          <span className={`status-dot ${p.ready ? "ready" : ""}`} />
                        </span>
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{p.label}</span>
                          <span className="ec-engine-option-desc">{p.vendor}</span>
                        </span>
                        <span className="ec-engine-check">
                          {isSelected ? <Check size={14} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}

                {apiProviders.length > 0 && (
                  <>
                    <div className="ec-engine-group-label">直连模型 API</div>
                    {apiProviders.map((p) => {
                      const isSelected = p.id === providerId;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          className="ec-engine-option"
                          disabled={!p.ready}
                          title={p.ready ? `${p.label} (${p.vendor})` : `${p.label}（未启用或缺少配置）`}
                          onClick={() => {
                            onSelectProvider(p.id);
                            setPane("root");
                          }}
                        >
                          <span className="ec-engine-option-icon">
                            <ProviderBrandIcon provider={p} modelId={p.cliVersion} size={15} />
                            <span className={`status-dot ${p.ready ? "ready" : ""}`} />
                          </span>
                          <span className="ec-engine-option-copy">
                            <span className="ec-engine-option-name">{p.label}</span>
                            <span className="ec-engine-option-desc">{p.vendor}</span>
                          </span>
                          <span className="ec-engine-check">
                            {isSelected ? <Check size={14} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}
              </div>

              {onOpenEngineSettings && (
                <div className="ec-engine-footer">
                  <button
                    type="button"
                    role="menuitem"
                    className="ec-engine-cell ec-engine-manage-row"
                    onClick={() => {
                      closeMenu();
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

          {pane === "model" && (
            <div className="ec-engine-pane">
              <div className="ec-engine-subhead">
                <button
                  type="button"
                  className="ec-engine-back-btn"
                  title="返回上级菜单"
                  onClick={() => {
                    setModelQuery("");
                    setPane("root");
                  }}
                >
                  <ChevronLeft size={14} />
                  <span>返回</span>
                </button>
                <span className="ec-engine-subhead-title">{providerLabel} · 模型</span>
                {loadingConfig && <Loader2 size={12} className="spin" />}
              </div>

              {showModelSearch && (
                <div className="ec-engine-search-row">
                  <Search size={12} className="ec-engine-search-icon" />
                  <input
                    ref={searchRef}
                    type="text"
                    role="searchbox"
                    aria-label="搜索模型"
                    className="ec-engine-search-input"
                    placeholder="搜索模型…"
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                  />
                  {modelQuery && (
                    <button
                      type="button"
                      className="ec-engine-search-clear"
                      aria-label="清除搜索"
                      title="清除搜索"
                      onClick={() => {
                        setModelQuery("");
                        searchRef.current?.focus();
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              )}

              <div className="ec-engine-scroll">
                {loadingConfig && models.length === 0 ? (
                  <div className="ec-engine-empty">正在读取 {providerLabel} 可用模型…</div>
                ) : models.length === 0 ? (
                  <div className="ec-engine-empty">当前引擎使用默认模型</div>
                ) : filteredModels.length === 0 ? (
                  <div className="ec-engine-empty">未找到匹配的模型</div>
                ) : (
                  filteredModels.map((m) => {
                    const isSelected = m.value === effectiveModelId;
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className="ec-engine-option"
                        title={m.description ? `${m.name} — ${m.description}` : m.name}
                        onClick={() => {
                          onSelectModel(m.value);
                          closeMenu();
                        }}
                      >
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{m.name}</span>
                          {m.description && (
                            <span className="ec-engine-option-desc">{m.description}</span>
                          )}
                        </span>
                        <span className="ec-engine-check">
                          {isSelected ? <Check size={14} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {pane === "effort" && (
            <div className="ec-engine-pane">
              <div className="ec-engine-subhead">
                <button
                  type="button"
                  className="ec-engine-back-btn"
                  title="返回上级菜单"
                  onClick={() => setPane("root")}
                >
                  <ChevronLeft size={14} />
                  <span>返回</span>
                </button>
                <span className="ec-engine-subhead-title">思考强度</span>
              </div>

              <div className="ec-engine-scroll">
                {thoughtLevels.length === 0 ? (
                  <div className="ec-engine-empty">当前模型不支持独立调节思考强度</div>
                ) : (
                  thoughtLevels.map((t) => {
                    const isSelected = t.value === effectiveThought;
                    return (
                      <button
                        key={t.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className="ec-engine-option"
                        title={t.description || t.name}
                        onClick={() => {
                          onSelectThoughtLevel(t.value);
                          closeMenu();
                        }}
                      >
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{t.name}</span>
                          {t.description && (
                            <span className="ec-engine-option-desc">{t.description}</span>
                          )}
                        </span>
                        <span className="ec-engine-check">
                          {isSelected ? <Check size={14} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {pane === "mode" && (
            <div className="ec-engine-pane">
              <div className="ec-engine-subhead">
                <button
                  type="button"
                  className="ec-engine-back-btn"
                  title="返回上级菜单"
                  onClick={() => setPane("root")}
                >
                  <ChevronLeft size={14} />
                  <span>返回</span>
                </button>
                <span className="ec-engine-subhead-title">官方授权模式</span>
              </div>

              <div className="ec-engine-scroll">
                {modes.length === 0 ? (
                  <div className="ec-engine-empty">当前引擎未返回可选官方授权模式</div>
                ) : (
                  modes.map((m) => {
                    const isSelected = m.value === effectiveModeId;
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className="ec-engine-option"
                        title={m.description || m.name}
                        onClick={() => {
                          onSelectMode?.(m.value);
                          closeMenu();
                        }}
                      >
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{m.name}</span>
                          {m.description && (
                            <span className="ec-engine-option-desc">{m.description}</span>
                          )}
                        </span>
                        <span className="ec-engine-check">
                          {isSelected ? <Check size={14} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        className={`engine-trigger ${open ? "open" : ""}`}
        disabled={disabled}
        onClick={toggleMenu}
        aria-label="选择供应商、模型、思考强度与授权模式"
        aria-haspopup="menu"
        aria-expanded={open}
        title={fullTooltip}
      >
        <ProviderBrandIcon
          provider={activeProvider}
          modelId={effectiveModelId}
          size={14}
          className="engine-trigger-brand"
        />
        <span className="engine-trigger-text">{triggerPrimary}</span>
        {effortLabel && <span className="engine-trigger-effort">{effortLabel}</span>}
        {!isApiActive && modeLabel && <span className="engine-trigger-effort">{modeLabel}</span>}
        <ChevronDown size={13} className={`engine-trigger-chevron ${open ? "open" : ""}`} />
      </button>
    </div>
  );
}
