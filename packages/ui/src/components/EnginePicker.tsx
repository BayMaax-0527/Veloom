import { useContext } from "react";
import { TaskAccessMenu, TaskMenuContext, taskLabel } from "./TaskAccessMenu.js";
import { useT } from "../app/UseLocale.js";
import { modelDisplayName } from "./ModelDisplay.js";
import type React from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Loader2, Plus, Search, X } from "lucide-react";
import {
  thoughtLevelsForModel,
  type ProviderConfigState,
  type ProviderId,
  type ProviderInfo,
} from "../../../shared/src/CoreTypes.js";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "./CascadingSubmenu.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

type SubmenuKey = "provider" | "model" | "effort" | "mode";

interface Props {
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  selectedModeId?: string | null;
  loadingConfig: boolean;
  disabled?: boolean;
  compact?: boolean;
  onSelectProvider: (providerId: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (thoughtLevel: string) => void;
  onSelectMode?: (modeId: string) => void;
  onOpenEngineSettings?: () => void;
}

export function EnginePicker({
  providers,
  providerId,
  config: loadedConfig,
  selectedModelId,
  selectedThoughtLevel,
  selectedModeId = null,
  loadingConfig,
  disabled,
  compact = false,
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onSelectMode,
  onOpenEngineSettings,
}: Props) {
  const { locale, t } = useT();
  const [open, setOpen] = useState(false);
  const [defaultError, setDefaultError] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const submenu = useHoverSubmenuController<SubmenuKey>(140);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const rootMenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<SubmenuKey, HTMLButtonElement | null>>({
    provider: null,
    model: null,
    effort: null,
    mode: null,
  });
  const searchRef = useRef<HTMLInputElement | null>(null);
  const menuGroupId = `engine-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const closeMenu = () => {
    setOpen(false);
    submenu.closeSubmenuImmediate();
    setModelQuery("");
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!isWithinCascadingGroup(e.target, wrapRef.current, menuGroupId)) {
        closeMenu();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (submenu.activeKey !== null) {
          rowRefs.current[submenu.activeKey]?.focus();
          submenu.closeSubmenuImmediate();
          setModelQuery("");
        } else {
          closeMenu();
          triggerRef.current?.focus();
        }
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, submenu.activeKey, menuGroupId]);

  const acpProviders = useMemo(() => providers.filter((p) => p.kind !== "api" && !p.hidden), [providers]);
  const apiProviders = useMemo(() => providers.filter((p) => p.kind === "api"), [providers]);

  const activeProvider = providers.find((p) => p.id === providerId);
  const isApiActive = activeProvider?.kind === "api";
  const config = loadedConfig?.providerId === providerId ? loadedConfig : null;
  const effectiveModelId = config ? (selectedModelId ?? config.currentModelId) : null;
  const activeModel = config?.models.find((m) => m.value === effectiveModelId);
  const thoughtLevels = thoughtLevelsForModel(config, effectiveModelId);
  const effectiveThought = selectedThoughtLevel ?? config?.currentThoughtLevel ?? null;
  const activeThought = thoughtLevels.find((level) => level.value === effectiveThought);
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

  const providerLabel = activeProvider?.label ?? providerId;
  const modelLabel =
    activeModel?.name ?? (loadingConfig ? t("cc.engine.loadingModels") : t("cc.engine.defaultModel"));
  const effortLabel = activeThought?.name ?? null;
  const menu = useContext(TaskMenuContext);
  const modeLabel = isApiActive && menu ? taskLabel(menu, locale === "en-US") : (activeMode?.name ?? null);

  const confirmedName =
    activeModel?.name ??
    (effectiveModelId && effectiveModelId === config?.currentModelId ? effectiveModelId : null);
  const triggerPrimary = isApiActive
    ? activeProvider?.credentialsUnavailable
      ? t("cc.engine.providerMissingKey", { provider: providerLabel })
      : (activeModel?.name ?? (loadingConfig ? t("cc.engine.loadingModels") : providerLabel))
    : modelDisplayName(providerId, providerLabel, confirmedName);
  const fullTooltip = [
    providerLabel,
    confirmedName,
    effortLabel,
    modeLabel ? t("cc.engine.tooltipMode", { mode: modeLabel }) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  function toggleMenu() {
    setDefaultError(false);
    if (open) {
      closeMenu();
    } else {
      submenu.closeSubmenuImmediate();
      setModelQuery("");
      setOpen(true);
    }
  }

  function handleHoverRow(key: SubmenuKey, rowDisabled = false) {
    if (rowDisabled) {
      submenu.scheduleClose();
      return;
    }
    if (key === "model" && submenu.activeKey !== "model") {
      setModelQuery("");
    }
    submenu.openSubmenu(key);
  }

  function handleToggleRow(key: SubmenuKey, rowDisabled = false) {
    if (rowDisabled) return;
    if (submenu.activeKey === key) {
      submenu.closeSubmenuImmediate();
    } else {
      if (key === "model") setModelQuery("");
      submenu.openSubmenu(key);
    }
  }

  function handleRowKeyDown(e: React.KeyboardEvent, key: SubmenuKey, rowDisabled = false) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const items = Array.from(
        rootMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ??
          []
      );
      if (!items.length) return;
      e.preventDefault();
      const idx = items.indexOf(e.currentTarget as HTMLButtonElement);
      const step = e.key === "ArrowUp" ? -1 : 1;
      items[(idx + step + items.length) % items.length]?.focus();
      return;
    }
    if (rowDisabled) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (key === "model") setModelQuery("");
      submenu.openSubmenu(key);
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(
            `[data-vl-submenu-group="${menuGroupId}"] input[role="searchbox"], [data-vl-submenu-group="${menuGroupId}"] button[role^="menuitem"]:not(:disabled)`
          )
          ?.focus()
      );
    } else if (e.key === "ArrowLeft" && submenu.activeKey === key) {
      e.preventDefault();
      submenu.closeSubmenuImmediate();
    }
  }

  const activeSubmenu = submenu.activeKey;
  const submenuAriaLabel =
    activeSubmenu === "provider"
      ? t("cc.engine.chooseProvider")
      : activeSubmenu === "model"
        ? t("cc.engine.chooseModel", { provider: providerLabel })
        : activeSubmenu === "effort"
          ? t("cc.engine.chooseEffort")
          : isApiActive
            ? t("cc.engine.chooseModeApi")
            : t("cc.engine.chooseModeCli");

  return (
    <div className={`engine-picker${compact ? " is-compact" : ""}`} ref={wrapRef}>
      {open && (
        <div
          ref={rootMenuRef}
          className="engine-popover is-cascading"
          role="menu"
          aria-label={t("cc.engine.menuAria")}
          onMouseEnter={submenu.cancelClose}
          onMouseLeave={submenu.scheduleClose}
        >
          <div className="ec-engine-pane">
            <button
              ref={(el) => {
                rowRefs.current.provider = el;
              }}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={activeSubmenu === "provider"}
              className={`ec-engine-cell${activeSubmenu === "provider" ? " is-submenu-open" : ""}`}
              onMouseEnter={() => handleHoverRow("provider")}
              onClick={() => handleToggleRow("provider")}
              onKeyDown={(e) => handleRowKeyDown(e, "provider")}
            >
              <span className="ec-engine-cell-label">{t("cc.engine.provider")}</span>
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
              ref={(el) => {
                rowRefs.current.model = el;
              }}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={activeSubmenu === "model"}
              className={`ec-engine-cell${activeSubmenu === "model" ? " is-submenu-open" : ""}`}
              onMouseEnter={() => handleHoverRow("model")}
              onClick={() => handleToggleRow("model")}
              onKeyDown={(e) => handleRowKeyDown(e, "model")}
            >
              <span className="ec-engine-cell-label">{t("cc.engine.model")}</span>
              <span className="ec-engine-cell-value">
                {loadingConfig && !activeModel ? (
                  <span className="ec-engine-inline-loading">
                    <Loader2 size={11} className="spin" />
                    <span>{t("cc.engine.loadingInline")}</span>
                  </span>
                ) : (
                  modelLabel
                )}
              </span>
              <ChevronRight size={13} className="ec-engine-cell-chevron" />
            </button>

            <button
              ref={(el) => {
                rowRefs.current.effort = el;
              }}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={activeSubmenu === "effort"}
              className={`ec-engine-cell${activeSubmenu === "effort" ? " is-submenu-open" : ""}`}
              disabled={thoughtLevels.length === 0}
              title={
                thoughtLevels.length === 0
                  ? t("cc.engine.effortUnsupported")
                  : t("cc.engine.currentEffort", { effort: effortLabel ?? t("cc.engine.default") })
              }
              onMouseEnter={() => handleHoverRow("effort", thoughtLevels.length === 0)}
              onClick={() => handleToggleRow("effort", thoughtLevels.length === 0)}
              onKeyDown={(e) => handleRowKeyDown(e, "effort", thoughtLevels.length === 0)}
            >
              <span className="ec-engine-cell-label">{t("cc.engine.reasoning")}</span>
              <span className="ec-engine-cell-value">
                {thoughtLevels.length === 0
                  ? t("cc.engine.unavailable")
                  : (effortLabel ?? t("cc.engine.default"))}
              </span>
              <ChevronRight size={13} className="ec-engine-cell-chevron" />
            </button>

            {(isApiActive ? Boolean(menu) : Boolean(onSelectMode)) && (
              <button
                ref={(el) => {
                  rowRefs.current.mode = el;
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={activeSubmenu === "mode"}
                className={`ec-engine-cell${activeSubmenu === "mode" ? " is-submenu-open" : ""}`}
                title={t("cc.engine.currentMode", { mode: modeLabel ?? t("cc.engine.default") })}
                onMouseEnter={() => handleHoverRow("mode")}
                onClick={() => handleToggleRow("mode")}
                onKeyDown={(e) => handleRowKeyDown(e, "mode")}
              >
                <span className="ec-engine-cell-label">{t("cc.engine.permissions")}</span>
                <span className="ec-engine-cell-value">{modeLabel ?? t("cc.engine.cliDefault")}</span>
                <ChevronRight size={13} className="ec-engine-cell-chevron" />
              </button>
            )}

            {onOpenEngineSettings && (
              <div className="ec-engine-footer" onMouseEnter={submenu.scheduleClose}>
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
                  <span>{t("cc.engine.manageEngines")}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <CascadingSubmenuPortal
        open={open && activeSubmenu !== null}
        anchorEl={activeSubmenu ? rowRefs.current[activeSubmenu] : null}
        parentEl={rootMenuRef.current}
        groupId={menuGroupId}
        ariaLabel={submenuAriaLabel}
        className="ec-engine-flyout"
        onMouseEnter={submenu.cancelClose}
        onMouseLeave={submenu.scheduleClose}
      >
        {activeSubmenu === "provider" && (
          <div className="ec-engine-pane">
            <div className="ec-engine-scroll">
              <div className="ec-engine-group-label">{t("cc.engine.localCliGroup")}</div>
              {acpProviders.length === 0 ? (
                <div className="ec-engine-empty">{t("cc.engine.noCliDetected")}</div>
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
                          : t("cc.engine.needsAdapter", { label: p.label })
                      }
                      onClick={() => {
                        onSelectProvider(p.id);
                        submenu.closeSubmenuImmediate();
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
                      <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                    </button>
                  );
                })
              )}

              {apiProviders.length > 0 && (
                <>
                  <div className="ec-engine-group-label">{t("cc.engine.directApiGroup")}</div>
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
                        title={
                          p.credentialsUnavailable
                            ? t("cc.engine.missingKeyParen", { label: p.label })
                            : p.ready
                              ? `${p.label} (${p.vendor})`
                              : t("cc.engine.disabledOrUnconfigured", { label: p.label })
                        }
                        onClick={() => {
                          onSelectProvider(p.id);
                          submenu.closeSubmenuImmediate();
                        }}
                      >
                        <span className="ec-engine-option-icon">
                          <ProviderBrandIcon provider={p} modelId={p.cliVersion} size={15} />
                          <span className={`status-dot ${p.ready ? "ready" : ""}`} />
                        </span>
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{p.label}</span>
                          <span className="ec-engine-option-desc">
                            {p.credentialsUnavailable ? t("cc.engine.missingKey") : p.vendor}
                          </span>
                        </span>
                        <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                      </button>
                    );
                  })}
                </>
              )}
            </div>
          </div>
        )}

        {activeSubmenu === "model" && (
          <div className="ec-engine-pane">
            {showModelSearch && (
              <div className="ec-engine-search-row">
                <Search size={12} className="ec-engine-search-icon" />
                <input
                  ref={searchRef}
                  type="text"
                  role="searchbox"
                  aria-label={t("cc.engine.searchModelsAria")}
                  className="ec-engine-search-input"
                  placeholder={t("cc.engine.searchModelsPlaceholder")}
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                />
                {modelQuery && (
                  <button
                    type="button"
                    className="ec-engine-search-clear"
                    aria-label={t("cc.common.clearSearch")}
                    title={t("cc.common.clearSearch")}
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
                <div className="ec-engine-empty">
                  {t("cc.engine.readingModels", { provider: providerLabel })}
                </div>
              ) : models.length === 0 ? (
                <div className="ec-engine-empty">{t("cc.engine.usingDefaultModel")}</div>
              ) : filteredModels.length === 0 ? (
                <div className="ec-engine-empty">{t("cc.engine.noMatchingModels")}</div>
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
                        submenu.closeSubmenuImmediate();
                      }}
                    >
                      <span className="ec-engine-option-copy">
                        <span className="ec-engine-option-name">{m.name}</span>
                        {m.description && <span className="ec-engine-option-desc">{m.description}</span>}
                      </span>
                      <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {activeSubmenu === "effort" && (
          <div className="ec-engine-pane">
            <div className="ec-engine-scroll">
              {thoughtLevels.length === 0 ? (
                <div className="ec-engine-empty">{t("cc.engine.effortUnsupported")}</div>
              ) : (
                thoughtLevels.map((level) => {
                  const isSelected = level.value === effectiveThought;
                  return (
                    <button
                      key={level.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      className="ec-engine-option"
                      title={level.description || level.name}
                      onClick={() => {
                        onSelectThoughtLevel(level.value);
                        submenu.closeSubmenuImmediate();
                      }}
                    >
                      <span className="ec-engine-option-copy">
                        <span className="ec-engine-option-name">{level.name}</span>
                        {level.description && (
                          <span className="ec-engine-option-desc">{level.description}</span>
                        )}
                      </span>
                      <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {activeSubmenu === "mode" && (
          <div className="ec-engine-pane">
            <div className="ec-engine-scroll">
              {isApiActive && menu ? (
                <TaskAccessMenu menu={menu} close={submenu.closeSubmenuImmediate} />
              ) : modes.length === 0 ? (
                <div className="ec-engine-empty">{t("cc.engine.cliManagesPermissions")}</div>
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
                        submenu.closeSubmenuImmediate();
                      }}
                    >
                      <span className="ec-engine-option-copy">
                        <span className="ec-engine-option-name">{m.name}</span>
                        {m.description && <span className="ec-engine-option-desc">{m.description}</span>}
                      </span>
                      <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                    </button>
                  );
                })
              )}
              {!isApiActive && menu?.defaults && (activeMode || menu.defaults.mode) && (
                <div className="ec-engine-footer">
                  <button
                    type="button"
                    role="menuitem"
                    className={`ec-engine-option${defaultError ? " is-danger" : ""}`}
                    onClick={() => {
                      const defaults = menu.defaults!;
                      const next = defaults.mode || !activeMode ? null : activeMode.value;
                      void defaults
                        .save(next)
                        .then(submenu.closeSubmenuImmediate)
                        .catch(() => setDefaultError(true));
                    }}
                  >
                    <span className="ec-engine-option-copy">
                      <span className="ec-engine-option-name">
                        {defaultError
                          ? t("cc.engine.saveFailedRetry")
                          : menu.defaults.mode
                            ? t("cc.engine.resetDefaultMode")
                            : t("cc.engine.setDefaultMode")}
                      </span>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </CascadingSubmenuPortal>

      <button
        ref={triggerRef}
        type="button"
        className={`engine-trigger${open ? " open" : ""}${compact ? " is-compact" : ""}`}
        disabled={disabled}
        onClick={toggleMenu}
        aria-label={t("cc.engine.triggerAria", { summary: fullTooltip })}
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
        {triggerPrimary && <span className="engine-trigger-text">{triggerPrimary}</span>}
        {!compact && effortLabel && <span className="engine-trigger-effort">{effortLabel}</span>}
        {!compact && modeLabel && <span className="engine-trigger-effort">{modeLabel}</span>}
        <ChevronDown size={13} className={`engine-trigger-chevron ${open ? "open" : ""}`} />
      </button>
    </div>
  );
}
