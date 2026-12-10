import React from "react";

export interface ViewFilterItem {
  id: string;
  label: string;
  title?: string;
  count?: number;
  icon?: React.ComponentType<{ size?: number }>;
  active: boolean;
  warnDot?: boolean;
  warnTitle?: string;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ViewFilterStripProps {
  ariaLabel: string;
  items: ViewFilterItem[];
  trailing?: React.ReactNode;
  className?: string;
}

export function ViewFilterStrip({ ariaLabel, items, trailing, className }: ViewFilterStripProps) {
  return (
    <nav className={`vl-capsule-seg${className ? ` ${className}` : ""}`} aria-label={ariaLabel}>
      {items.map((item) => {
        const IconComp = item.icon;
        return (
          <React.Fragment key={item.id}>
            {item.separatorBefore && <span className="vl-capsule-seg-sep" aria-hidden="true" />}
            <button
              type="button"
              className="vl-capsule-seg-btn"
              aria-current={item.active ? "page" : undefined}
              title={item.warnDot && item.warnTitle ? item.warnTitle : (item.title ?? item.label)}
              onClick={item.onSelect}
            >
              {IconComp && <IconComp size={13} />}
              <span>{item.label}</span>
              {item.warnDot && <span className="vl-capsule-seg-warn" aria-hidden="true" />}
              {typeof item.count === "number" && (
                <span className="vl-capsule-seg-count">{item.count}</span>
              )}
            </button>
          </React.Fragment>
        );
      })}
      {trailing}
    </nav>
  );
}
