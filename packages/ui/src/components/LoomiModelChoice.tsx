import type React from "react";
import type { LiteView } from "@veloom/shared/LoomLite";
import { Check, ChevronRight, Cpu, Pin, RotateCcw, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "./CascadingSubmenu.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";
import styles from "./LoomiComposer.module.css";

type Model = NonNullable<LiteView["models"]>[number];
type Choice = Pick<Model, "providerId" | "modelId">;
type SubmenuKey = "provider" | "model";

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

function parseModelEntry(model: Model): ParsedModelEntry {
  const sepIdx = model.label.indexOf(" · ");
  const providerLabel = sepIdx > 0 ? model.label.slice(0, sepIdx).trim() : model.label.trim();
  const rawSuffix = sepIdx > 0 ? model.label.slice(sepIdx + 3).trim() : "";
  let modelName = rawSuffix || (model.modelId && model.modelId !== "default" ? model.modelId : "默认模型");

  // Strip redundant "<provider>/" prefix (e.g. "opencode/deepseek-v4.1-flash" under OpenCode).
  const slashIdx = modelName.indexOf("/");
  if (slashIdx > 0) {
    const prefix = modelName.slice(0, slashIdx).toLowerCase();
    if (prefix === model.providerId.toLowerCase() || prefix === providerLabel.toLowerCase()) {
      modelName = modelName.slice(slashIdx + 1) || modelName;
    }
  }
  if (!rawSuffix && model.modelId && model.modelId !== "default") {
    modelName = model.label.trim();
  }
  return {
    providerId: model.providerId,
    providerLabel,
    modelId: model.modelId,
    modelName,
    raw: model,
  };
}

function groupModelsByProvider(models: LiteView["models"]): ProviderGroup[] {
  const map = new Map<string, ProviderGroup>();
  for (const model of models ?? []) {
    const entry = parseModelEntry(model);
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
  const [open, setOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const submenu = useHoverSubmenuController<SubmenuKey>(140);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const rootMenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<SubmenuKey, HTMLButtonElement | null>>({
    provider: null,
    model: null,
  });
  const searchRef = useRef<HTMLInputElement | null>(null);
  const menuGroupId = `loomi-engine-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const groups = useMemo(() => groupModelsByProvider(models), [models]);
  const acpGroups = useMemo(() => groups.filter((g) => !g.isApi), [groups]);
  const apiGroups = useMemo(() => groups.filter((g) => g.isApi), [groups]);

  const activeGroup = useMemo(
    () => (choice ? groups.find((g) => g.id === choice.providerId) : undefined),
    [groups, choice]
  );
  const currentEntry = useMemo(() => (current ? parseModelEntry(current) : undefined), [current]);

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
          closeSubmenuImmediate();
          setModelQuery("");
        } else {
          closeMenu();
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
    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (key === "model") setModelQuery("");
      submenu.openSubmenu(key);
    } else if (e.key === "ArrowLeft" && submenu.activeKey === key) {
      e.preventDefault();
      submenu.closeSubmenuImmediate();
    }
  }

  const providerCellValue = activeGroup?.label ?? (choice ? "所选不可用" : "跟随常规对话");
  const modelCellValue = currentEntry?.modelName ?? (choice ? "所选不可用" : "默认模型");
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
            {group.models.length > 1 ? `${group.models.length} 个模型` : firstModel?.modelName || "默认模型"}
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
          aria-label="选择前台模型"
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
              <span className="ec-engine-cell-label">供应商</span>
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
              <span className="ec-engine-cell-label">模型</span>
              <span className="ec-engine-cell-value">{modelCellValue}</span>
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
                    <span>设为 {loomiName} 默认模型</span>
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
                    <span>{saved ? "取消固定，恢复常规对话默认模型" : "跟随常规对话默认模型"}</span>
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
        ariaLabel={activeSubmenu === "provider" ? "选择供应商" : `${providerCellValue} · 选择模型`}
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
                  <span className="ec-engine-option-name">跟随常规对话默认模型</span>
                  <span className="ec-engine-option-desc">与当前对话引擎保持同步</span>
                </span>
                <span className="ec-engine-check">{!choice ? <Check size={14} /> : null}</span>
              </button>

              {acpGroups.length > 0 && (
                <>
                  <div className="ec-engine-group-label">本地 CLI (ACP)</div>
                  {acpGroups.map(renderProviderButton)}
                </>
              )}

              {apiGroups.length > 0 && (
                <>
                  <div className="ec-engine-group-label">直连模型 API</div>
                  {apiGroups.map(renderProviderButton)}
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
              {visibleModelGroups.length === 0 ? (
                <div className="ec-engine-empty">未找到匹配的模型</div>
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
        type="button"
        className={styles.mode}
        aria-label={"选择前台模型，" + hint}
        aria-haspopup="menu"
        aria-expanded={open}
        title={hint}
        disabled={busy}
        onClick={toggleMenu}
      >
        <Cpu size={16} />
      </button>
    </div>
  );
}

export function useLoomiModel(
  models: LiteView["models"],
  busy: boolean,
  onError: (message: string) => void,
  loomiName = "Loomi"
) {
  const [saved, setSaved] = useState(savedChoice);
  const [once, setOnce] = useState<Choice | null>();
  const choice = once === undefined ? saved : once;
  const matches = (model: Model) =>
    model.providerId === choice?.providerId && model.modelId === choice.modelId;
  const current = models?.find(matches);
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
      onError("未能保存前台模型，本轮选择仍有效。");
    }
  }
  const label = current?.label || (choice ? "所选模型不可用" : "跟随常规对话默认模型");
  const hint = (once !== undefined ? "仅本轮 · " : saved ? "已固定 · " : "") + label;
  const menu =
    models?.length || choice || saved ? (
      <LoomiModelPopover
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
  return { menu, choice, hint: choice || saved ? hint : undefined, missing, reset: () => setOnce(undefined) };
}
