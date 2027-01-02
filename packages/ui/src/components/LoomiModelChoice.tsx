import { t as translate } from "@veloom/shared/I18n.js";
import type { LiteView } from "@veloom/shared/LoomLite";
import { Check, ChevronRight, Cpu, Pin, RotateCcw, Search, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "./CascadingSubmenu.js";
import styles from "./LoomiComposer.module.css";
import { modelDisplayName } from "./ModelDisplay.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import { TaskAccessMenu, type TaskMenu, taskLabel, useTaskAccess } from "./TaskAccessMenu.js";

type Model = NonNullable<LiteView["models"]>[number];
type Choice = Pick<Model, "providerId" | "modelId">;
type SubmenuKey = "provider" | "model" | "mode";

interface ParsedModelEntry {
  providerId: string;
  providerLabel: string;
  modelId: string | undefined;
  modelName: string;
  raw: Model;
}

interface ProviderGroup {
  id: string;
  label: string;
  isApi: boolean;
  models: ParsedModelEntry[];
}

const storageKey = "veloom.loomi.chatModel";

export function readSavedLoomiModelChoice(): Choice | undefined {
  return savedChoice();
}

function savedChoice(): Choice | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (typeof value?.providerId === "string" && (!value.modelId || typeof value.modelId === "string"))
      return { providerId: value.providerId, modelId: value.modelId || undefined };
  } catch {
    // A temporary choice remains available without storage.
  }
  return undefined;
}

function parseModelEntry(model: Model, defaultModelLabel = translate("lc.defaultModel")): ParsedModelEntry {
  const sepIdx = model.label.indexOf(" · ");
  const providerLabel = sepIdx > 0 ? model.label.slice(0, sepIdx).trim() : model.label.trim();
  const rawSuffix = sepIdx > 0 ? model.label.slice(sepIdx + 3).trim() : "";
  // Legacy entries can have just a model label, without the provider separator.
  const modelName =
    sepIdx < 0 && model.modelId && model.modelId !== "default"
      ? model.label.trim() || model.modelId
      : modelDisplayName(model.providerId, providerLabel, rawSuffix || model.modelId) || defaultModelLabel;
  return {
    providerId: model.providerId,
    providerLabel,
    modelId: model.modelId,
    modelName,
    raw: model,
  };
}

function groupModelsByProvider(
  models: LiteView["models"],
  defaultModelLabel = translate("lc.defaultModel")
): ProviderGroup[] {
  const map = new Map<string, ProviderGroup>();
  for (const model of models ?? []) {
    const entry = parseModelEntry(model, defaultModelLabel);
    let group = map.get(entry.providerId);
    if (!group) {
      group = {
        id: entry.providerId,
        label: entry.providerLabel,
        isApi: entry.providerId.startsWith("api:"),
        models: [],
      };
      map.set(entry.providerId, group);
    }
    group.models.push(entry);
  }
  return [...map.values()];
}

interface LoomiModelPopoverProps {
  access: TaskMenu;
  official?: Model;
  models: LiteView["models"];
  busy: boolean;
  loomiName: string;
  choice: Choice | null | undefined;
  saved: Choice | undefined;
  once: Choice | null | undefined;
  current: Model | undefined;
  hint: string;
  onSelectOnce: (next: Choice | null | undefined) => void;
  onPin: (next?: Choice) => void;
}

function LoomiModelPopover({
  access,
  official,
  models,
  busy,
  loomiName,
  choice,
  saved,
  once,
  current,
  hint,
  onSelectOnce,
  onPin,
}: LoomiModelPopoverProps) {
  const { locale, t } = useT();
  const [open, setOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const submenu = useHoverSubmenuController<SubmenuKey>(140);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const rootMenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<SubmenuKey, HTMLButtonElement | null>>({
    provider: null,
    model: null,
    mode: null,
  });
  const searchRef = useRef<HTMLInputElement | null>(null);
  const menuGroupId = `loomi-engine-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const groups = useMemo(() => groupModelsByProvider(models, t("lc.defaultModel")), [models, t]);
  const acpGroups = useMemo(() => groups.filter((g) => !g.isApi), [groups]);
  const apiGroups = useMemo(() => groups.filter((g) => g.isApi), [groups]);

  const activeGroup = useMemo(
    () => (choice ? groups.find((g) => g.id === choice.providerId) : undefined),
    [groups, choice]
  );
  const currentEntry = useMemo(
    () => (current ? parseModelEntry(current, t("lc.defaultModel")) : undefined),
    [current, t]
  );

  const visibleModelGroups = useMemo(() => {
    const base = activeGroup ? [activeGroup] : groups;
    const q = modelQuery.trim().toLowerCase();
    if (!q) return base;
    return base
      .map((g) => ({
        ...g,
        models: g.models.filter(
          (m) =>
            m.modelName.toLowerCase().includes(q) ||
            (m.modelId?.toLowerCase().includes(q) ?? false) ||
            g.label.toLowerCase().includes(q)
        ),
      }))
      .filter((g) => g.models.length > 0);
  }, [activeGroup, groups, modelQuery]);

  const totalModelCount = useMemo(
    () => (activeGroup ? activeGroup.models.length : (models?.length ?? 0)),
    [activeGroup, models]
  );
  const showModelSearch = totalModelCount > 4;

  const closeSubmenuImmediate = submenu.closeSubmenuImmediate;
  const closeMenu = useCallback(() => {
    setOpen(false);
    closeSubmenuImmediate();
    setModelQuery("");
  }, [closeSubmenuImmediate]);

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
          closeSubmenuImmediate();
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
  }, [open, submenu.activeKey, menuGroupId, closeMenu, closeSubmenuImmediate]);

  function toggleMenu() {
    if (busy) return;
    if (open) {
      closeMenu();
    } else {
      submenu.closeSubmenuImmediate();
      setModelQuery("");
      setOpen(true);
    }
  }

  function handleHoverRow(key: SubmenuKey) {
    if (key === "model" && submenu.activeKey !== "model") {
      setModelQuery("");
    }
    submenu.openSubmenu(key);
  }

  function handleToggleRow(key: SubmenuKey) {
    if (submenu.activeKey === key) {
      submenu.closeSubmenuImmediate();
    } else {
      if (key === "model") setModelQuery("");
      submenu.openSubmenu(key);
    }
  }

  function handleRowKeyDown(e: React.KeyboardEvent, key: SubmenuKey) {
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

  const api = access.value.providerId.startsWith("api:");
  const providerCellValue =
    activeGroup?.label ?? (choice ? t("lc.mdl.selectedUnavailable") : t("lc.mdl.followChat"));
  const modelCellValue =
    currentEntry?.modelName ?? (choice ? t("lc.mdl.selectedUnavailable") : t("lc.defaultModel"));
  const activeSubmenu = submenu.activeKey;

  const renderProviderButton = (group: ProviderGroup) => {
    const isSelected = activeGroup?.id === group.id;
    const firstModel = group.models[0];
    return (
      <button
        key={group.id}
        type="button"
        role="menuitemradio"
        aria-checked={isSelected}
        className="ec-engine-option"
        disabled={busy || !firstModel}
        onClick={() => {
          if (!firstModel) return;
          onSelectOnce({ providerId: firstModel.providerId, modelId: firstModel.modelId });
          submenu.closeSubmenuImmediate();
        }}
      >
        <span className="ec-engine-option-icon">
          <ProviderBrandIcon
            provider={{ id: group.id, label: group.label, kind: group.isApi ? "api" : "acp" }}
            modelId={firstModel?.modelId}
            size={15}
          />
          <span className="status-dot ready" />
        </span>
        <span className="ec-engine-option-copy">
          <span className="ec-engine-option-name">{group.label}</span>
          <span className="ec-engine-option-desc">
            {group.models.length > 1
              ? t("lc.mdl.modelCount", { count: group.models.length })
              : firstModel?.modelName || t("lc.defaultModel")}
          </span>
        </span>
        <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
      </button>
    );
  };

  return (
    <div className="engine-picker" ref={wrapRef}>
      {open && (
        <div
          ref={rootMenuRef}
          className="engine-popover is-cascading"
          role="menu"
          aria-label={t("lc.mdl.chooseAria")}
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
              <span className="ec-engine-cell-label">{t("lc.mdl.provider")}</span>
              <span className="ec-engine-cell-value ec-engine-cell-brand">
                {activeGroup && (
                  <ProviderBrandIcon
                    provider={{
                      id: activeGroup.id,
                      label: activeGroup.label,
                      kind: activeGroup.isApi ? "api" : "acp",
                    }}
                    modelId={choice?.modelId}
                    size={13}
                    className="engine-trigger-brand"
                  />
                )}
                <span>{providerCellValue}</span>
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
              <span className="ec-engine-cell-label">{t("lc.mdl.model")}</span>
              <span className="ec-engine-cell-value">{modelCellValue}</span>
              <ChevronRight size={13} className="ec-engine-cell-chevron" />
            </button>

            <button
              ref={(el) => {
                rowRefs.current.mode = el;
              }}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={activeSubmenu === "mode"}
              className={`ec-engine-cell${activeSubmenu === "mode" ? " is-submenu-open" : ""}`}
              onMouseEnter={() => handleHoverRow("mode")}
              onClick={() => handleToggleRow("mode")}
              onKeyDown={(e) => handleRowKeyDown(e, "mode")}
            >
              <span className="ec-engine-cell-label">{t("lc.mdl.permissions")}</span>
              <span className="ec-engine-cell-value">
                {api
                  ? taskLabel(access, locale.startsWith("en"))
                  : (official?.modes?.find((m) => m.value === (access.modeId ?? official?.currentModeId))
                      ?.name ?? t("lc.mdl.cliDefault"))}
              </span>
              <ChevronRight size={13} className="ec-engine-cell-chevron" />
            </button>

            {(Boolean(current && once) || Boolean(saved) || Boolean(choice)) && (
              <div className="ec-engine-footer" onMouseEnter={submenu.scheduleClose}>
                {current && once && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ec-engine-cell ec-engine-manage-row"
                    disabled={busy}
                    onClick={() => {
                      onPin(once);
                      closeMenu();
                    }}
                  >
                    <Pin size={13} />
                    <span>{t("lc.mdl.pinDefault", { loomiName })}</span>
                  </button>
                )}
                {(saved || choice) && (
                  <button
                    type="button"
                    role="menuitem"
                    className="ec-engine-cell ec-engine-manage-row"
                    disabled={busy}
                    onClick={() => {
                      if (saved) onPin();
                      else onSelectOnce(undefined);
                      closeMenu();
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>{saved ? t("lc.mdl.unpinDefault") : t("lc.followDefaultModel")}</span>
                  </button>
                )}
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
        ariaLabel={
          activeSubmenu === "mode"
            ? t("lc.mdl.permissions")
            : activeSubmenu === "provider"
              ? t("lc.mdl.selectProvider")
              : t("lc.mdl.selectModelFor", { provider: providerCellValue })
        }
        className="ec-engine-flyout"
        onMouseEnter={submenu.cancelClose}
        onMouseLeave={submenu.scheduleClose}
      >
        {activeSubmenu === "provider" && (
          <div className="ec-engine-pane">
            <div className="ec-engine-scroll">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!choice}
                className="ec-engine-option"
                disabled={busy}
                onClick={() => {
                  onSelectOnce(saved ? null : undefined);
                  closeMenu();
                }}
              >
                <span className="ec-engine-option-copy">
                  <span className="ec-engine-option-name">{t("lc.followDefaultModel")}</span>
                  <span className="ec-engine-option-desc">{t("lc.mdl.followChatDesc")}</span>
                </span>
                <span className="ec-engine-check">{!choice ? <Check size={14} /> : null}</span>
              </button>

              {acpGroups.length > 0 && (
                <>
                  <div className="ec-engine-group-label">{t("lc.mdl.localCli")}</div>
                  {acpGroups.map(renderProviderButton)}
                </>
              )}

              {apiGroups.length > 0 && (
                <>
                  <div className="ec-engine-group-label">{t("lc.mdl.directApi")}</div>
                  {apiGroups.map(renderProviderButton)}
                </>
              )}
            </div>
          </div>
        )}

        {activeSubmenu === "mode" && (
          <div className="ec-engine-pane">
            <div className="ec-engine-scroll">
              {api ? (
                <TaskAccessMenu menu={access} close={submenu.closeSubmenuImmediate} />
              ) : official?.modes?.length ? (
                <>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={access.modeId === undefined}
                    className="ec-engine-option"
                    onClick={() => {
                      access.setMode(undefined);
                      submenu.closeSubmenuImmediate();
                    }}
                  >
                    <span className="ec-engine-option-copy">
                      <span className="ec-engine-option-name">{t("lc.mdl.cliDefault")}</span>
                    </span>
                    <span className="ec-engine-check">
                      {access.modeId === undefined ? <Check size={14} /> : null}
                    </span>
                  </button>
                  {official.modes.map((m) => {
                    const isSelected = access.modeId === m.value;
                    return (
                      <button
                        key={m.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className="ec-engine-option"
                        title={m.description || m.name}
                        onClick={() => {
                          access.setMode(m.value);
                          submenu.closeSubmenuImmediate();
                        }}
                      >
                        <span className="ec-engine-option-copy">
                          <span className="ec-engine-option-name">{m.name}</span>
                          {m.description ? (
                            <span className="ec-engine-option-desc">{m.description}</span>
                          ) : null}
                        </span>
                        <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                      </button>
                    );
                  })}
                </>
              ) : (
                <div className="ec-engine-empty">{t("lc.mdl.cliManagesAccess")}</div>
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
                  aria-label={t("lc.mdl.searchAria")}
                  className="ec-engine-search-input"
                  placeholder={t("lc.mdl.searchPlaceholder")}
                  value={modelQuery}
                  onChange={(e) => setModelQuery(e.target.value)}
                />
                {modelQuery && (
                  <button
                    type="button"
                    className="ec-engine-search-clear"
                    aria-label={t("sidebar.clearSearch")}
                    title={t("sidebar.clearSearch")}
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
              {visibleModelGroups.length === 0 ? (
                <div className="ec-engine-empty">{t("lc.mdl.noMatch")}</div>
              ) : (
                visibleModelGroups.map((group) => (
                  <div key={group.id}>
                    {!activeGroup && visibleModelGroups.length > 1 && (
                      <div className="ec-engine-group-label">{group.label}</div>
                    )}
                    {group.models.map((entry) => {
                      const isSelected =
                        choice?.providerId === entry.providerId && choice?.modelId === entry.modelId;
                      return (
                        <button
                          key={`${entry.providerId}:${entry.modelId ?? ""}`}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          className="ec-engine-option"
                          disabled={busy}
                          title={entry.raw.label}
                          onClick={() => {
                            onSelectOnce({ providerId: entry.providerId, modelId: entry.modelId });
                            closeMenu();
                          }}
                        >
                          <span className="ec-engine-option-copy">
                            <span className="ec-engine-option-name">{entry.modelName}</span>
                          </span>
                          <span className="ec-engine-check">{isSelected ? <Check size={14} /> : null}</span>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </CascadingSubmenuPortal>

      <button
        ref={triggerRef}
        type="button"
        className={styles.mode}
        aria-label={t("lc.mdl.chooseWithHint", { hint })}
        aria-haspopup="menu"
        aria-expanded={open}
        title={hint}
        disabled={busy}
        onClick={toggleMenu}
      >
        {activeGroup && current ? (
          <ProviderBrandIcon
            provider={{
              id: activeGroup.id,
              label: activeGroup.label,
              kind: activeGroup.isApi ? "api" : "acp",
            }}
            modelId={current.modelId}
            size={16}
          />
        ) : (
          <Cpu size={16} />
        )}
      </button>
    </div>
  );
}

export function useLoomiModel(
  models: LiteView["models"],
  busy: boolean,
  onError: (message: string) => void,
  loomiName = "Loomi",
  defaultProvider?: string | null,
  defaultModel?: string | null,
  projectId?: string | null,
  taskContextKey = "loomi",
  workspaceLabel?: string | null
) {
  const { t } = useT();
  const [saved, setSaved] = useState(savedChoice);
  const [once, setOnce] = useState<Choice | null>();
  const choice = once === undefined ? saved : once;
  const matches = (model: Model) =>
    model.providerId === choice?.providerId && model.modelId === choice.modelId;
  const current = models?.find(matches);
  const fallbackModel = !choice && !defaultProvider ? models?.[0] : undefined;
  const provider = choice?.providerId || defaultProvider || fallbackModel?.providerId || "";
  const effectiveModel = choice
    ? (choice.modelId ?? null)
    : defaultProvider
      ? (defaultModel ?? null)
      : (fallbackModel?.modelId ?? defaultModel ?? null);
  const access = useTaskAccess(
    taskContextKey,
    provider,
    effectiveModel,
    projectId,
    undefined,
    undefined,
    workspaceLabel
  );
  const official = current ?? models?.find((m) => m.providerId === provider);
  const permission = provider.startsWith("api:")
    ? { access: access.value }
    : access.modeId
      ? { providerId: provider, modelId: effectiveModel ?? undefined, modeId: access.modeId }
      : {};
  const missing = Boolean(choice && models && !current);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === storageKey) setSaved(savedChoice());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  function pin(next?: Choice) {
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
      setSaved(next);
      setOnce(undefined);
    } catch {
      onError(t("lc.mdl.saveFailed"));
    }
  }
  const label = current?.label || (choice ? t("lc.mdl.unavailable") : t("lc.followDefaultModel"));
  const hint =
    once !== undefined
      ? t("lc.mdl.oncePrefix", { label })
      : saved
        ? t("lc.mdl.pinnedPrefix", { label })
        : label;
  const menu =
    models?.length || choice || saved ? (
      <LoomiModelPopover
        access={access}
        official={official}
        models={models}
        busy={busy}
        loomiName={loomiName}
        choice={choice}
        saved={saved}
        once={once}
        current={current}
        hint={hint}
        onSelectOnce={setOnce}
        onPin={pin}
      />
    ) : null;
  return {
    menu,
    permission,
    choice,
    hint: choice || saved ? hint : undefined,
    missing,
    accessUnchanged: access.unchanged,
    reset: () => setOnce(undefined),
  };
}
