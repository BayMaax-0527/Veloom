import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, MoreHorizontal } from "lucide-react";

export type FileMenuItem = {
  label: string;
  subtitle?: string;
  icon?: React.ReactNode;
  run: () => void;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
} | null;

export interface FileMenuAnchor {
  trigger: HTMLElement;
  point?: { x: number; y: number };
}

interface FileActionMenuProps {
  label: string;
  items: FileMenuItem[];
  anchor: FileMenuAnchor;
  onClose: () => void;
}

export function FileActionMenu({ label, items, anchor, onClose }: FileActionMenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const rect = anchor.trigger.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const left = anchor.point?.x ?? rect.right - width;
    const below = anchor.point?.y ?? rect.bottom + 4;
    const above = (anchor.point?.y ?? rect.top - 4) - height;
    const top = below + height > window.innerHeight - 8 && above >= 8 ? above : below;
    element.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
    element.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }, [anchor]);

  useEffect(() => {
    const dismiss = () => onCloseRef.current();
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !menu.current?.contains(target) && !anchor.trigger.contains(target)) {
        dismiss();
      }
    };
    const scrolled = (event: Event) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) dismiss();
    };
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) dismiss();
    });
    visibility.observe(anchor.trigger);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      visibility.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [anchor]);

  function closeToTrigger() {
    onCloseRef.current();
    anchor.trigger.focus({ preventScroll: true });
  }

  return createPortal(
    <>
      <div
        className="file-action-menu-backdrop"
        aria-hidden="true"
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onCloseRef.current();
        }}
      />
      <div
        className="vl-menu file-action-menu"
        ref={menu}
        role="menu"
        aria-label={label}
        onPointerDown={(event) => {
          if (!(event.target instanceof Element) || !event.target.closest('button[role^="menuitem"]')) {
            event.preventDefault();
            onCloseRef.current();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" || event.key === "Tab") {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
            }
            closeToTrigger();
            return;
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")
          );
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }}
      >
        {items.map((item, index) => {
          if (!item) return <div className="vl-menu-sep" role="separator" key={index} />;
          const content = (
            <>
              {item.icon}
              <span className={`vl-menu-item-text${item.subtitle ? " file-project-option" : ""}`}>
                {item.subtitle ? (
                  <>
                    <strong>{item.label}</strong>
                    <small>{item.subtitle}</small>
                  </>
                ) : (
                  item.label
                )}
              </span>
              {item.checked && <Check size={13} />}
            </>
          );
          const sharedProps = {
            disabled: item.disabled,
            tabIndex: -1,
            title: item.subtitle ? `${item.label} — ${item.subtitle}` : item.label,
            className: `vl-menu-item${item.danger ? " danger" : ""}`,
            onClick: () => {
              closeToTrigger();
              item.run();
            },
          };
          return item.checked === undefined ? (
            <button key={`${index}-${item.label}`} type="button" role="menuitem" {...sharedProps}>
              {content}
            </button>
          ) : (
            <button
              key={`${index}-${item.label}`}
              type="button"
              role="menuitemcheckbox"
              aria-checked={item.checked}
              {...sharedProps}
            >
              {content}
            </button>
          );
        })}
      </div>
    </>,
    document.body
  );
}

export function FileMenuButton({
  label,
  title,
  items,
  className,
  children,
}: {
  label: string;
  title?: string;
  items: FileMenuItem[];
  className: string;
  children?: React.ReactNode;
}) {
  const [anchor, setAnchor] = useState<FileMenuAnchor | null>(null);
  return (
    <>
      <button
        type="button"
        className={className}
        data-tooltip={!children ? (title ?? label) : undefined}
        title={children ? (title ?? label) : undefined}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : { trigger: event.currentTarget })}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setAnchor({ trigger: event.currentTarget });
          }
        }}
      >
        {children ?? <MoreHorizontal size={16} />}
      </button>
      {anchor && (
        <FileActionMenu anchor={anchor} label={label} items={items} onClose={() => setAnchor(null)} />
      )}
    </>
  );
}
