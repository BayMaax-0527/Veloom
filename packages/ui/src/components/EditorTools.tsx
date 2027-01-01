import { ChevronDown, ChevronRight, Ellipsis } from "lucide-react";
import type React from "react";
import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../app/UseLocale.js";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "./CascadingSubmenu.js";

interface EditorMenuContextValue {
  groupId: string;
  popoverRef: React.RefObject<HTMLDivElement | null>;
  activeSubmenuId: string | null;
  openSubmenu: (id: string) => void;
  closeSubmenuImmediate: () => void;
  scheduleClose: () => void;
  cancelClose: () => void;
}

const EditorMenuContext = createContext<EditorMenuContextValue | null>(null);

const MENU_HOST_SELECTOR =
  ".mde-root, .mm-wrap, .dp-root, .rb-root, .rcat-root, .rft-root, .office-wrap, .pdf-wrap, .sheet-wrap, .space-page, .lv2-page";

export interface EditorMenuProps {
  label: string;
  children: React.ReactNode;
  format?: boolean;
  className?: string;
  activeIndicator?: boolean;
  activeDescription?: string;
}

export function EditorMenu({
  label,
  children,
  format = false,
  className = "",
  activeIndicator = false,
  activeDescription,
}: EditorMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<"first" | "last" | null>(null);
  const submenu = useHoverSubmenuController<string>(140);
  const menuGroupId = `editor-menu-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const menuContextValue = useMemo<EditorMenuContextValue>(
    () => ({
      groupId: menuGroupId,
      popoverRef,
      activeSubmenuId: submenu.activeKey,
      openSubmenu: submenu.openSubmenu,
      closeSubmenuImmediate: submenu.closeSubmenuImmediate,
      scheduleClose: submenu.scheduleClose,
      cancelClose: submenu.cancelClose,
    }),
    [
      menuGroupId,
      submenu.activeKey,
      submenu.openSubmenu,
      submenu.closeSubmenuImmediate,
      submenu.scheduleClose,
      submenu.cancelClose,
    ]
  );

  useEffect(() => {
    if (!open) {
      pendingFocusRef.current = null;
      submenu.closeSubmenuImmediate();
      return;
    }
    if (pendingFocusRef.current && popoverRef.current) {
      const targetMode = pendingFocusRef.current;
      pendingFocusRef.current = null;
      const buttons = Array.from(popoverRef.current.querySelectorAll<HTMLButtonElement>("button:enabled"));
      const targetBtn = targetMode === "last" ? buttons[buttons.length - 1] : buttons[0];
      targetBtn?.focus();
    }
    const close = (e: PointerEvent) => {
      if (!isWithinCascadingGroup(e.target, root.current, menuGroupId)) setOpen(false);
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !root.current?.getClientRects().length || !(e.target instanceof Element))
        return;
      const host = root.current.closest(MENU_HOST_SELECTOR);
      if (!host || e.target.closest(MENU_HOST_SELECTOR) !== host) return;
      if (submenu.activeKey !== null) {
        submenu.closeSubmenuImmediate();
        return;
      }
      setOpen(false);
      trigger.current?.focus();
    };
    const onBlur = () => setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onEscape);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, menuGroupId, submenu.activeKey, submenu.closeSubmenuImmediate]);

  const triggerClass = format
    ? `editor-strip-more ${className}`.trim()
    : `vl-capsule-pill vl-capsule-neutral vl-capsule-icon editor-menu-trigger ${className}`.trim();

  const resolvedTitle = activeIndicator && activeDescription ? `${label} · ${activeDescription}` : label;

  return (
    <div ref={root} className="editor-menu">
      <button
        ref={trigger}
        type="button"
        className={triggerClass}
        title={resolvedTitle}
        aria-label={resolvedTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        data-active-indicator={activeIndicator || undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (e.detail === 0 && !open) {
            pendingFocusRef.current = "first";
          }
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            pendingFocusRef.current = "first";
            setOpen(true);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            pendingFocusRef.current = "last";
            setOpen(true);
          }
        }}
      >
        {format ? <ChevronDown size={14} /> : <Ellipsis size={15} />}
      </button>
      {open && (
        <EditorMenuContext.Provider value={menuContextValue}>
          <div
            ref={popoverRef}
            className={`editor-popover ${format ? "editor-format-popover" : ""}`}
            role="menu"
            aria-label={label}
            onClick={(e) => {
              const button = (e.target as Element).closest("button");
              if (!button) return;
              if (button.dataset.submenuToggle === "true") return;
              if (!button.closest(".vl-rich-menu-wrap, .mm-dropdown-wrap")) {
                setOpen(false);
                return;
              }
              if (button.matches(".vl-rich-menu-item, .mm-menu-item")) setOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                if (submenu.activeKey !== null) {
                  submenu.closeSubmenuImmediate();
                } else {
                  setOpen(false);
                  trigger.current?.focus();
                }
                return;
              }
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
              const target = e.target as HTMLElement | null;
              if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")
              );
              if (buttons.length === 0) return;
              e.preventDefault();
              const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? buttons.length - 1
                    : idx < 0
                      ? 0
                      : (idx + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
              buttons[next]?.focus();
            }}
          >
            {children}
          </div>
        </EditorMenuContext.Provider>
      )}
    </div>
  );
}

export interface ToolbarActionItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** Inline display style on toolbar when uncollapsed: "icon" (default) or "pill" (icon + text) */
  display?: "icon" | "pill";
  /** Optional custom inline control rendered on the toolbar when uncollapsed */
  control?: React.ReactNode;
  /** Always stays inside the `···` menu; never promoted onto the toolbar */
  menuOnly?: boolean;
  /** Lower number = higher importance (kept on the bar longest). Defaults to array index. */
  priority?: number;
  onSelect?: () => void;
  submenu?: ToolbarActionItem[];
  dividerBefore?: boolean;
  disabled?: boolean;
  active?: boolean;
  activeHint?: string;
  title?: string;
}

function MenuActionEntry({
  item,
  isFirst = false,
  onLeafSelect,
  isNested = false,
}: {
  item: ToolbarActionItem;
  isFirst?: boolean;
  onLeafSelect?: () => void;
  isNested?: boolean;
}) {
  const menuCtx = useContext(EditorMenuContext);
  const localSubmenu = useHoverSubmenuController<string>(140);
  const entryUid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const submenuKey = `${item.id}-${entryUid}`;
  const groupId = menuCtx?.groupId ?? `submenu-${entryUid}`;
  const triggerRef = useRef<HTMLButtonElement>(null);

  const useSharedCtx = Boolean(menuCtx && !isNested);
  const activeKey = useSharedCtx ? menuCtx!.activeSubmenuId : localSubmenu.activeKey;
  const openSubmenu = useSharedCtx ? menuCtx!.openSubmenu : localSubmenu.openSubmenu;
  const closeSubmenuImmediate = useSharedCtx
    ? menuCtx!.closeSubmenuImmediate
    : localSubmenu.closeSubmenuImmediate;
  const scheduleClose = useSharedCtx ? menuCtx!.scheduleClose : localSubmenu.scheduleClose;
  const cancelClose = useSharedCtx ? menuCtx!.cancelClose : localSubmenu.cancelClose;

  if (item.submenu && item.submenu.length > 0) {
    const expanded = activeKey === submenuKey;
    return (
      <div>
        {!isFirst && item.dividerBefore && <div className="vl-menu-divider" role="separator" />}
        <button
          ref={triggerRef}
          type="button"
          className={`vl-menu-submenu-trigger${expanded ? " is-submenu-open" : ""}`}
          data-submenu-toggle="true"
          aria-haspopup="menu"
          aria-expanded={expanded}
          disabled={item.disabled}
          onMouseEnter={() => {
            if (!item.disabled) openSubmenu(submenuKey);
            else scheduleClose();
          }}
          onMouseLeave={scheduleClose}
          onClick={() => {
            if (item.disabled) return;
            if (expanded) closeSubmenuImmediate();
            else openSubmenu(submenuKey);
          }}
          onKeyDown={(e) => {
            if (item.disabled) return;
            if (e.key === "ArrowRight") {
              e.preventDefault();
              openSubmenu(submenuKey);
            } else if (e.key === "ArrowLeft" && expanded) {
              e.preventDefault();
              closeSubmenuImmediate();
            }
          }}
        >
          {item.icon}
          <span className="vl-menu-item-text">{item.label}</span>
          <ChevronRight size={13} className="vl-menu-submenu-arrow" />
        </button>
        <CascadingSubmenuPortal
          open={expanded}
          anchorEl={triggerRef.current}
          parentEl={useSharedCtx ? (menuCtx!.popoverRef.current ?? triggerRef.current) : triggerRef.current}
          groupId={groupId}
          ariaLabel={item.label}
          className="vl-menu-submenu-flyout"
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          {item.submenu.map((sub, subIdx) => (
            <MenuActionEntry
              key={sub.id}
              item={sub}
              isFirst={subIdx === 0}
              isNested
              onLeafSelect={() => {
                closeSubmenuImmediate();
                onLeafSelect?.();
              }}
            />
          ))}
        </CascadingSubmenuPortal>
      </div>
    );
  }

  return (
    <>
      {!isFirst && item.dividerBefore && <div className="vl-menu-divider" role="separator" />}
      <button
        type="button"
        className={item.active ? "is-active" : undefined}
        disabled={item.disabled}
        title={item.title ?? item.label}
        onMouseEnter={!isNested ? scheduleClose : undefined}
        onClick={() => {
          item.onSelect?.();
          onLeafSelect?.();
        }}
      >
        {item.icon}
        <span className="vl-menu-item-text">{item.label}</span>
      </button>
    </>
  );
}

function InlineActionControl({ item }: { item: ToolbarActionItem }) {
  if (item.control) return <>{item.control}</>;
  const isPill = item.display === "pill";
  return (
    <button
      type="button"
      className={`vl-capsule-pill vl-capsule-neutral${isPill ? "" : " vl-capsule-icon"}${item.active ? " is-active" : ""}`}
      title={item.title ?? item.label}
      aria-label={item.label}
      aria-pressed={item.active !== undefined ? item.active : undefined}
      disabled={item.disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => item.onSelect?.()}
    >
      {item.icon}
      {isPill && <span>{item.label}</span>}
    </button>
  );
}

export interface ResponsiveToolbarActionsProps {
  items: ToolbarActionItem[];
  /** Pinned primary CTA (e.g. 编辑 / 保存) that never folds into `···` */
  primary?: React.ReactNode;
  /** Place primary CTA after `···` (default: true, right-aligned) */
  primaryLast?: boolean;
  /** Accessible label for the single `···` overflow menu */
  menuLabel?: string;
  /** Optional extra raw menu buttons appended at the bottom of `···` (e.g. fileActions) */
  extraMenuChildren?: React.ReactNode;
  /** Minimum reserved pixels for left identity/address area before folding begins */
  minStartReserve?: number;
}

/**
 * Space- and priority-aware responsive toolbar actions (aligned with EverCalc SidebarToolbar).
 * Keeps each promotable control mounted offscreen while collapsed so ResizeObserver always
 * measures its exact intrinsic width and promotes/folds cleanly with a single `···` menu.
 */
export function ResponsiveToolbarActions({
  items,
  primary,
  primaryLast = true,
  menuLabel,
  extraMenuChildren,
  minStartReserve,
}: ResponsiveToolbarActionsProps) {
  const { t } = useT();
  const resolvedMenuLabel = menuLabel ?? t("sf.common.moreActions");
  const rootRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLSpanElement>(null);

  const promotable = useMemo(() => items.filter((item) => !item.menuOnly), [items]);
  const menuOnly = useMemo(() => items.filter((item) => item.menuOnly), [items]);

  const rankedIndices = useMemo(
    () =>
      promotable
        .map((item, index) => ({ index, rank: item.priority ?? index }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map((entry) => entry.index),
    [promotable]
  );

  const promotableSignature = useMemo(
    () => promotable.map((item) => `${item.id}:${item.display ?? "icon"}:${item.priority ?? ""}`).join("|"),
    [promotable]
  );
  const hasAlwaysMenu = menuOnly.length > 0 || Boolean(extraMenuChildren);

  const [visibleKey, setVisibleKey] = useState<string>(() => promotable.map((_, i) => i).join(","));

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const toolbar = root.closest(".editor-header, .rp-subtoolbar, .vl-catalog-toolbar") as HTMLElement | null;
    if (!toolbar) return;

    const actionsContainer = root.parentElement;

    const measure = () => {
      const toolbarWidth = toolbar.clientWidth;
      if (!toolbarWidth) return;

      const style = getComputedStyle(toolbar);
      const padLeft = parseFloat(style.paddingLeft) || 0;
      const padRight = parseFloat(style.paddingRight) || 0;
      const innerWidth = Math.max(0, toolbarWidth - padLeft - padRight);
      const gap = parseFloat(style.columnGap) || parseFloat(style.gap) || 6;
      const controlHeight = parseFloat(style.getPropertyValue("--vl-capsule-height")) || 28;
      const isCompact = Boolean(toolbar.closest(".right-pane, .compact"));

      // Measure ALL direct left-side siblings inside toolbar (never miss segmented tabs, search bars, nav capsules, etc.)
      let startReserve = 0;
      const directChildren = Array.from(toolbar.children) as HTMLElement[];
      for (const child of directChildren) {
        if (child === root || child === actionsContainer || child.contains(root)) continue;
        if (getComputedStyle(child).display === "none") continue;

        if (child.matches(".rb-address-capsule")) {
          startReserve += (minStartReserve ?? 156) + gap;
          continue;
        }
        if (child.matches(".editor-tool-rail, .editor-rich-seat")) {
          startReserve += (minStartReserve ?? (isCompact ? 96 : 180)) + gap;
          continue;
        }
        if (child.matches(".vl-capsule-search")) {
          startReserve += (minStartReserve ?? 116) + gap;
          continue;
        }
        if (child.matches(".editor-header-start, .vl-catalog-start, .vl-capsule-identity")) {
          const identityEl = child.matches(".vl-capsule-identity")
            ? child
            : (child.querySelector(".vl-capsule-identity, .editor-identity") as HTMLElement | null);
          const backButtons = child.matches(".vl-capsule-identity")
            ? []
            : Array.from(child.children).filter((el) => el !== identityEl);
          const backW = backButtons.reduce((sum, el) => {
            const w = el.getBoundingClientRect().width;
            return sum + (w > 0 ? w + gap : 0);
          }, 0);
          const maxIdReserve = minStartReserve ?? (isCompact ? 128 : 190);
          let idW = 0;
          if (identityEl && getComputedStyle(identityEl).display !== "none") {
            const naturalId = Math.max(identityEl.scrollWidth + 2, identityEl.getBoundingClientRect().width);
            idW = Math.min(naturalId, maxIdReserve, Math.floor(innerWidth * 0.44));
          }
          startReserve += backW + idW + (backW + idW > 0 ? gap : 0);
          continue;
        }
        // Any other left sibling (e.g. .vl-capsule-view segmented tabs, .rb-nav-capsule): reserve its real width
        const w = Math.ceil(child.getBoundingClientRect().width);
        if (w > 0) startReserve += w + gap;
      }

      // Measure peer controls inside the same actions container outside this component
      let peersReserve = 0;
      if (actionsContainer && actionsContainer !== toolbar) {
        for (const child of Array.from(actionsContainer.children)) {
          if (child === root || child.contains(root)) continue;
          const w = Math.ceil(child.getBoundingClientRect().width);
          if (w > 0) peersReserve += w + gap;
        }
      }

      const available = Math.max(0, innerWidth - startReserve - peersReserve);
      const itemEls = Array.from(root.querySelectorAll(":scope > .vl-rta-item")) as HTMLElement[];
      const widths = itemEls.map((el) => Math.ceil(el.getBoundingClientRect().width));
      const occupied = (w: number) => (w > 0 ? w + gap : 0);
      const primaryW = primaryRef.current ? Math.ceil(primaryRef.current.getBoundingClientRect().width) : 0;
      const primaryUsed = occupied(primaryW);

      const allPromotableTotal = widths.reduce((sum, w) => sum + occupied(w), 0);
      if (
        !hasAlwaysMenu &&
        primaryUsed + allPromotableTotal - (primaryUsed + allPromotableTotal > 0 ? gap : 0) <= available
      ) {
        const allKey = promotable.map((_, i) => i).join(",");
        setVisibleKey((prev) => (prev === allKey ? prev : allKey));
        return;
      }

      const moreUsed = occupied(controlHeight);
      let used = primaryUsed + moreUsed;
      const kept: number[] = [];

      for (const idx of rankedIndices) {
        const w = widths[idx] ?? 0;
        const need = occupied(w);
        if (used + need - gap > available) break;
        used += need;
        kept.push(idx);
      }

      kept.sort((a, b) => a - b);
      const nextKey = kept.join(",");
      setVisibleKey((prev) => (prev === nextKey ? prev : nextKey));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(toolbar);
    if (primaryRef.current) observer.observe(primaryRef.current);
    for (const child of Array.from(toolbar.children)) {
      if (child !== root && child !== actionsContainer && !child.contains(root)) {
        observer.observe(child);
      }
    }
    if (actionsContainer && actionsContainer !== toolbar) {
      for (const child of Array.from(actionsContainer.children)) {
        if (child !== root && !child.contains(root)) observer.observe(child);
      }
    }
    const itemEls = Array.from(root.querySelectorAll(":scope > .vl-rta-item"));
    for (const el of itemEls) observer.observe(el);
    return () => observer.disconnect();
  }, [promotableSignature, hasAlwaysMenu, rankedIndices, minStartReserve]);

  // Real-pixel post-layout overflow guard: if rendered controls still exceed the toolbar right edge,
  // fold one lowest-priority visible item into `···` until zero right-side overflow remains.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !visibleKey) return;
    const toolbar = root.closest(".editor-header, .rp-subtoolbar, .vl-catalog-toolbar") as HTMLElement | null;
    if (!toolbar || !toolbar.clientWidth) return;

    const toolbarRect = toolbar.getBoundingClientRect();
    const padRight = parseFloat(getComputedStyle(toolbar).paddingRight) || 0;
    const rootRect = root.getBoundingClientRect();
    const overflowsRight =
      toolbar.scrollWidth > toolbar.clientWidth + 1 || rootRect.right > toolbarRect.right - padRight + 1.5;

    if (!overflowsRight) return;

    const currentVisible = visibleKey
      .split(",")
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n));
    if (currentVisible.length === 0) return;

    // Drop the lowest-priority item (last in rankedIndices that is currently visible)
    const visibleLookup = new Set(currentVisible);
    let dropIdx = -1;
    for (let i = rankedIndices.length - 1; i >= 0; i -= 1) {
      if (visibleLookup.has(rankedIndices[i])) {
        dropIdx = rankedIndices[i];
        break;
      }
    }
    if (dropIdx < 0) return;
    const nextKey = currentVisible.filter((idx) => idx !== dropIdx).join(",");
    setVisibleKey((prev) => (prev === nextKey ? prev : nextKey));
  }, [visibleKey, rankedIndices]);

  const visibleSet = useMemo(() => {
    if (!visibleKey) return new Set<number>();
    return new Set(
      visibleKey
        .split(",")
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n))
    );
  }, [visibleKey]);

  const collapsedPromotable = promotable.filter((_, idx) => !visibleSet.has(idx));
  const menuItems = [...collapsedPromotable, ...menuOnly];
  const showMenu = menuItems.length > 0 || Boolean(extraMenuChildren);

  const activeFoldedItem =
    collapsedPromotable.find((item) => item.active) ?? menuOnly.find((item) => item.active);

  const primaryNode = primary ? (
    <span ref={primaryRef} className="vl-rta-primary">
      {primary}
    </span>
  ) : null;

  return (
    <div ref={rootRef} className="vl-rta-root">
      {!primaryLast && primaryNode}
      {promotable.map((item, idx) => {
        const collapsed = !visibleSet.has(idx);
        return (
          <span
            key={item.id}
            className="vl-rta-item"
            data-collapsed={collapsed || undefined}
            aria-hidden={collapsed || undefined}
          >
            <InlineActionControl item={item} />
          </span>
        );
      })}
      {showMenu && (
        <EditorMenu
          label={resolvedMenuLabel}
          activeIndicator={Boolean(activeFoldedItem)}
          activeDescription={activeFoldedItem?.activeHint ?? activeFoldedItem?.label}
        >
          {menuItems.map((item, idx) => (
            <MenuActionEntry key={item.id} item={item} isFirst={idx === 0} />
          ))}
          {extraMenuChildren && (
            <>
              {menuItems.length > 0 && <div className="vl-menu-divider" role="separator" />}
              {extraMenuChildren}
            </>
          )}
        </EditorMenu>
      )}
      {primaryLast && primaryNode}
    </div>
  );
}

function commands(children: React.ReactNode): React.ReactElement[] {
  const result: React.ReactElement[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<{ className?: string; children?: React.ReactNode }>(child)) return;
    const name = child.props.className;
    if (child.type === Fragment || name === "mm-btn-group") result.push(...commands(child.props.children));
    else if (name !== "mde-fmt-sep") result.push(child);
  });
  return result;
}

function getToolId(element: React.ReactElement): string | undefined {
  const props = element.props as Record<string, unknown>;
  if (typeof props["data-tool-id"] === "string") return props["data-tool-id"];
  if (typeof element.key === "string") return element.key;
  return undefined;
}

function isCommandActive(element: React.ReactElement): boolean {
  const props = element.props as Record<string, unknown>;
  if (props["data-active"] === true || props["data-active"] === "true") return true;
  if (props["aria-pressed"] === true || props["aria-pressed"] === "true") return true;
  if (typeof props.className === "string" && /\b(active|is-active)\b/.test(props.className)) return true;
  const children = props.children;
  if (isValidElement(children)) return isCommandActive(children);
  if (Array.isArray(children)) {
    return children.some((c) => isValidElement(c) && isCommandActive(c));
  }
  return false;
}

/**
 * Floating capsule tool strip with importance-ordered pruning, pixel overflow fallback,
 * labeled-vs-icon-only degradation, and active-state passthrough to the overflow chevron.
 */
export function EditorToolStrip({
  children,
  label,
  className = "",
  priority,
  labeledThreshold = 520,
}: {
  children: React.ReactNode;
  label: string;
  className?: string;
  priority?: readonly string[];
  labeledThreshold?: number;
}) {
  const { t } = useT();
  const rail = useRef<HTMLDivElement>(null);
  const seat = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState({ width: 0, compact: false });
  const [fit, setFit] = useState<{ key: string; maxVisible: number } | null>(null);

  useLayoutEffect(() => {
    const el = rail.current;
    if (!el) return;
    const measure = () => {
      const compact = Boolean(
        el.closest(
          ".right-pane, .mde-root.compact, .mm-wrap.compact, .office-wrap.compact, .sheet-wrap.compact, .pdf-wrap.compact"
        )
      );
      const width = el.clientWidth;
      setMetrics((prev) => (prev.width === width && prev.compact === compact ? prev : { width, compact }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const items = commands(children);
  const labeled = !metrics.compact && metrics.width >= labeledThreshold;
  const pitch = metrics.compact ? 24 : 30;
  const chromePadding = metrics.compact ? 10 : 12;
  const avail = Math.max(0, metrics.width - chromePadding);

  const fitKey = `${metrics.width}/${metrics.compact ? 1 : 0}/${labeled ? 1 : 0}/${items.length}`;
  const estimatedAll = metrics.width === 0 ? true : items.length * pitch <= avail;
  const estimatedCount = estimatedAll ? items.length : Math.max(0, Math.floor((avail - pitch) / pitch));
  const limit = fit?.key === fitKey ? Math.min(estimatedCount, fit.maxVisible) : estimatedCount;

  const { visibleIndices, overflowIndices } = useMemo(() => {
    if (limit >= items.length) {
      return {
        visibleIndices: items.map((_, i) => i),
        overflowIndices: [] as number[],
      };
    }
    if (!priority || priority.length === 0) {
      return {
        visibleIndices: items.slice(0, limit).map((_, i) => i),
        overflowIndices: items.slice(limit).map((_, i) => i + limit),
      };
    }
    const ranked = items
      .map((el, index) => {
        const id = getToolId(el);
        const pIdx = id ? priority.indexOf(id) : -1;
        return { index, rank: pIdx >= 0 ? pIdx : priority.length + index };
      })
      .sort((a, b) => a.rank - b.rank || a.index - b.index);
    const chosen = new Set(ranked.slice(0, limit).map((r) => r.index));
    const vis: number[] = [];
    const ovf: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if (chosen.has(i)) vis.push(i);
      else ovf.push(i);
    }
    return { visibleIndices: vis, overflowIndices: ovf };
  }, [items, limit, priority]);

  // Real-pixel overflow guard (handles variable-width labeled pills & font variations)
  useLayoutEffect(() => {
    const railEl = rail.current;
    const seatEl = seat.current;
    if (!railEl || !seatEl || visibleIndices.length === 0) return;

    const checkOverflow = () => {
      const railRect = railEl.getBoundingClientRect();
      if (!railRect.width) return;
      const seatRect = seatEl.getBoundingClientRect();
      const seatOverflows =
        seatEl.scrollWidth > railEl.clientWidth + 1 ||
        seatRect.width > railRect.width + 1 ||
        seatRect.right > railRect.right + 0.5;
      if (seatOverflows) {
        setFit((prev) => {
          const nextMax = visibleIndices.length - 1;
          if (prev?.key === fitKey && prev.maxVisible <= nextMax) return prev;
          return { key: fitKey, maxVisible: Math.max(0, nextMax) };
        });
      }
    };

    checkOverflow();
    const observer = new ResizeObserver(checkOverflow);
    observer.observe(seatEl);
    return () => observer.disconnect();
  }, [fitKey, visibleIndices.length]);

  const overflowHasActive = overflowIndices.some((i) => isCommandActive(items[i]));

  const renderCommand = (index: number) => {
    const element = items[index];
    const id = getToolId(element);
    return (
      <div key={element.key ?? id ?? index} className="editor-command" data-tool-id={id}>
        {element}
      </div>
    );
  };

  return (
    <div
      className={`editor-tool-rail ${className}`.trim()}
      ref={rail}
      data-strip-labeled={labeled || undefined}
    >
      <div ref={seat} className="vl-capsule-view editor-tool-seat" role="toolbar" aria-label={label}>
        {visibleIndices.map(renderCommand)}
        {overflowIndices.length > 0 && (
          <EditorMenu
            label={label}
            format
            activeIndicator={overflowHasActive}
            activeDescription={t("sf.tools.hasActive")}
          >
            {overflowIndices.map(renderCommand)}
          </EditorMenu>
        )}
      </div>
    </div>
  );
}
