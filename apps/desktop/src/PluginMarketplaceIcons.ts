function inlineSvgIcon(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

/**
 * Transparent-canvas vector marks crafted for Veloom's white squircle PluginAvatar tile.
 * Kept in a dedicated module so curated catalog data stays well below the 950-line budget.
 */
export const VELOOM_CHARTS_ICON_URL = inlineSvgIcon(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">` +
    `<defs>` +
    `<linearGradient id="vlChBar1" x1="11.5" y1="25" x2="11.5" y2="39" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#A695EC"/><stop offset="100%" stop-color="#7F6CD1"/>` +
    `</linearGradient>` +
    `<linearGradient id="vlChBar2" x1="24" y1="20" x2="24" y2="39" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#47CAA7"/><stop offset="100%" stop-color="#259B7C"/>` +
    `</linearGradient>` +
    `<linearGradient id="vlChBar3" x1="36.5" y1="15.5" x2="36.5" y2="39" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#69A7F5"/><stop offset="100%" stop-color="#3B79CE"/>` +
    `</linearGradient>` +
    `<linearGradient id="vlChCurve" x1="8" y1="22" x2="39" y2="10" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#F4BC55"/><stop offset="100%" stop-color="#E48445"/>` +
    `</linearGradient>` +
    `<linearGradient id="vlChArea" x1="24" y1="11" x2="24" y2="39" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#518DDC" stop-opacity="0.14"/><stop offset="100%" stop-color="#32B090" stop-opacity="0"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<path d="M8.5 22.8C15 21.8 18.8 17.5 24 15.6C29.2 13.7 32.8 13.2 37.6 10.4V38.5H8.5V22.8Z" fill="url(#vlChArea)"/>` +
    `<rect x="7.5" y="26" width="8.6" height="13" rx="3" fill="url(#vlChBar1)"/>` +
    `<rect x="19.7" y="21" width="8.6" height="18" rx="3" fill="url(#vlChBar2)"/>` +
    `<rect x="31.9" y="16" width="8.6" height="23" rx="3" fill="url(#vlChBar3)"/>` +
    `<path d="M6 39.4h36" stroke="#CBD5E1" stroke-width="1.6" stroke-linecap="round"/>` +
    `<path d="M9 21.2C14.8 20.6 18.6 16.6 24 14.8C29.2 13.1 32.6 12.8 37.5 10" stroke="#FFFFFF" stroke-width="5.2" stroke-linecap="round"/>` +
    `<path d="M9 21.2C14.8 20.6 18.6 16.6 24 14.8C29.2 13.1 32.6 12.8 37.5 10" stroke="url(#vlChCurve)" stroke-width="2.7" stroke-linecap="round"/>` +
    `<circle cx="37.5" cy="10" r="4.2" fill="#FFFFFF"/>` +
    `<circle cx="37.5" cy="10" r="2.7" fill="#E89045"/>` +
    `</svg>`
);

export const VELOOM_SPEECH_ICON_URL = inlineSvgIcon(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">` +
    `<defs>` +
    `<linearGradient id="vlSpFlow" x1="5" y1="10" x2="43" y2="38" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#FF8A5C"/><stop offset="48%" stop-color="#F43F5E"/><stop offset="100%" stop-color="#9333EA"/>` +
    `</linearGradient>` +
    `<linearGradient id="vlSpSheen" x1="24" y1="6" x2="24" y2="28" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.34"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<circle cx="24" cy="24" r="17" fill="url(#vlSpFlow)" fill-opacity="0.07"/>` +
    `<rect x="6" y="18.5" width="4.8" height="11" rx="2.4" fill="url(#vlSpFlow)" fill-opacity="0.76"/>` +
    `<rect x="13.8" y="12.5" width="4.8" height="23" rx="2.4" fill="url(#vlSpFlow)" fill-opacity="0.9"/>` +
    `<rect x="21.6" y="7" width="4.8" height="34" rx="2.4" fill="url(#vlSpFlow)"/>` +
    `<rect x="29.4" y="14" width="4.8" height="20" rx="2.4" fill="url(#vlSpFlow)" fill-opacity="0.9"/>` +
    `<rect x="37.2" y="18.5" width="4.8" height="11" rx="2.4" fill="url(#vlSpFlow)" fill-opacity="0.76"/>` +
    `<rect x="13.8" y="12.5" width="4.8" height="10" rx="2.4" fill="url(#vlSpSheen)"/>` +
    `<rect x="21.6" y="7" width="4.8" height="14" rx="2.4" fill="url(#vlSpSheen)"/>` +
    `<rect x="29.4" y="14" width="4.8" height="9" rx="2.4" fill="url(#vlSpSheen)"/>` +
    `</svg>`
);
