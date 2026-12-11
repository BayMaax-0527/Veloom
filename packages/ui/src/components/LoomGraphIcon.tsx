import React from "react";

export interface LoomGraphIconProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
}

/**
 * Custom radial constellation / star-graph icon (`graph-star`) for Veloom Loom
 * and its Star Map views, tuned on Lucide's 24x24 optical grid for crisp 12-16px legibility.
 */
export function LoomGraphIcon({
  size = 16,
  strokeWidth = 1.8,
  className,
}: LoomGraphIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="10.9" cy="12" r="2.75" />
      <circle cx="5.5" cy="5.2" r="1.85" />
      <circle cx="14.9" cy="4.6" r="1.85" />
      <circle cx="19.3" cy="12.6" r="1.85" />
      <circle cx="15.5" cy="19.4" r="1.85" />
      <circle cx="4.7" cy="17.4" r="1.85" />
      <line x1="9.19" y1="9.85" x2="6.65" y2="6.65" />
      <line x1="12.21" y1="9.58" x2="14.02" y2="6.23" />
      <line x1="13.64" y1="12.2" x2="17.45" y2="12.47" />
      <line x1="12.35" y1="14.34" x2="14.52" y2="17.83" />
      <line x1="8.83" y1="13.81" x2="6.1" y2="16.18" />
    </svg>
  );
}
