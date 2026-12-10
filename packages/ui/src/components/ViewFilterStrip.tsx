import React from "react";

export interface ViewFilterItem {
  id: string;
  label: string;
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
  className?: string;
}

export function ViewFilterStrip({ ariaLabel, items, className }: ViewFilterStripProps) {
  return (
    <nav className={`vl-view-subnav${className ? ` ${className}` : ""}`} aria-label={ariaLabel}>
      {items.map((item) => {
        const IconComp = item.icon;
        return (
          <React.Fragment key={item.id}>
            {item.separatorBefore && <span className="vl-view-subnav-sep" aria-hidden="true" />}
            <button
              type="button"
              className="vl-view-subnav-pill"
              aria-current={item.active ? "page" : undefined}
              title={item.warnDot && item.warnTitle ? item.warnTitle : item.label}
              onClick={item.onSelect}
            >
              {IconComp && <IconComp size={14} />}
              <span>{item.label}</span>
              {item.warnDot && <span className="vl-view-subnav-warn" aria-hidden="true" />}
              {typeof item.count === "number" && (
                <span className="vl-view-subnav-count">{item.count}</span>
              )}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );
}
