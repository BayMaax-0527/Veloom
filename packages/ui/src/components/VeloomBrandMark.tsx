import React from "react";

interface VeloomBrandMarkProps {
  size?: number;
  className?: string;
}

/**
 * Monochrome woven V-mark traced directly from Veloom's app icon (favicon-light.svg / favicon-dark.svg).
 * Uses `currentColor` so it adapts cleanly to inverted launcher pills (dark bg in light mode, white bg in dark mode)
 * as well as subtle monochrome chrome.
 */
export function VeloomBrandMark({ size = 24, className }: VeloomBrandMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="16 24 96 80"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      {/* Outer left strap */}
      <path
        d="M19 30 Q18 28 21 28 L31 28 Q33 28 34 30 L64 98 Q65 100 62 100 L56 100 Q54 100 53 98 Z"
        fill="currentColor"
      />
      {/* Outer right strap (woven contrast) */}
      <path
        d="M97 28 L107 28 Q110 28 109 30 L75 98 Q74 100 72 100 L66 100 Q63 100 64 98 L94 30 Q95 28 97 28 Z"
        fill="currentColor"
        opacity="0.62"
      />
      {/* Inner right strap */}
      <path
        d="M80 28 L90 28 Q92 28 91 30 L59 98 Q58 100 56 100 L54 100 L47 86 L77 30 Q78 28 80 28 Z"
        fill="currentColor"
        opacity="0.62"
      />
      {/* Inner left strap crossing over */}
      <path
        d="M38 28 L48 28 Q50 28 51 30 L80 86 L74 98 Q73 100 71 100 L68 98 L37 30 Q36 28 38 28 Z"
        fill="currentColor"
      />
      {/* Bottom bridge */}
      <path d="M55 100 L73 100 L69 91 L59 91 Z" fill="currentColor" opacity="0.78" />
    </svg>
  );
}
