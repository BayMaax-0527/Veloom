import { children } from "@veloom/shared/OfficeWorkbookPackage.js";

export const child = (node: Element | undefined, name: string) =>
  node && children(node).find((e) => e.localName === name);
export const descendants = (node: Element | undefined, name: string) =>
  node ? Array.from(node.getElementsByTagNameNS("*", name)) : [];
export const attr = (node: Element | undefined, name: string, fallback = "") =>
  node?.getAttribute(name) || fallback;
export const val = (node: Element | undefined, name: string, fallback = "") =>
  attr(child(node, name), "val", fallback);
export function flag(node: Element | undefined, name: string, fallback = false) {
  const property = child(node, name);
  return property ? !["false", "0", "off"].includes(attr(property, "val")) : fallback;
}
export function hex(value?: string | null) {
  if (value && /^(?:#|[a-f\d]{2})?[a-f\d]{6}$/i.test(value)) return "#" + value.slice(-6);
}
export type Theme = Record<string, string>;
export const defaultTheme: Theme = {
  lt1: "#FFFFFF",
  dk1: "#000000",
  lt2: "#E7E6E6",
  dk2: "#44546A",
  accent1: "#4472C4",
  accent2: "#ED7D31",
  accent3: "#A5A5A5",
  accent4: "#FFC000",
  accent5: "#5B9BD5",
  accent6: "#70AD47",
  hlink: "#0563C1",
  folHlink: "#954F72",
};
export function shade(rgb: string, scale: number, shift: number) {
  return (
    "#" +
    [1, 3, 5]
      .map((i) =>
        Math.max(0, Math.min(255, Math.round(parseInt(rgb.slice(i, i + 2), 16) * scale + 255 * shift)))
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  );
}

export { formatNumber, formatText } from "@veloom/shared/SpreadsheetFormats.js";
