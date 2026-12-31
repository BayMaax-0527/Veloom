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

function formatSections(code: string) {
  if (!code.includes(";")) return [code];
  const sections: string[] = [];
  let start = 0;
  for (const token of code.matchAll(/"[^"]*"|\\.|_.|\*.|;/g)) {
    if (token[0] !== ";") continue;
    sections.push(code.slice(start, token.index));
    start = token.index + 1;
  }
  sections.push(code.slice(start));
  return sections;
}

const literals = /"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g;
function literal(text: string, value?: string) {
  return text.replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]|_.|\*.|@/g, (token, a, b, c) =>
    token === "@" ? (value ?? token) : (a ?? b ?? c ?? "")
  );
}

export function formatText(value: string, code: string) {
  if (code === "General" || code === "@") return value;
  const sections = formatSections(code);
  const section = sections.at(-1)!;
  // A fourth section controls text even when empty. Shorter formats may end with a text placeholder.
  if (sections.length < 4 && !section.replace(literals, "").includes("@")) return value;
  return literal(section, value);
}

function dateText(value: number, format: string, date1904: boolean) {
  const seconds = Math.round(value * 86400);
  const date = new Date(
    Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : value < 60 ? 31 : 30) + seconds * 1000
  );
  if (!Number.isFinite(date.getTime())) return String(value);
  const hh = date.getUTCHours();
  const pad = (v: number, n: number) => String(v).padStart(n, "0");
  const ampm = /am\/pm/i.test(format);
  let clock = false;
  return format.replace(/"[^"]*"|\\.|\[[hms]+\]|\[[^\]]+\]|am\/pm|y+|m+|d+|h+|s+|_.|\*./gi, (part, index) => {
    const n = part.length;
    const token = part.toLowerCase();
    if (token === "am/pm") return hh < 12 ? "AM" : "PM";
    if (/^\[[hms]+\]$/i.test(token))
      return pad(Math.floor(seconds / ({ h: 3600, m: 60, s: 1 }[token[1]] ?? 1)), n - 2);
    switch (token[0]) {
      case "y":
        return pad(date.getUTCFullYear(), 4).slice(n < 3 ? -2 : 0);
      case "d":
        return n < 3
          ? pad(date.getUTCDate(), n)
          : date.toLocaleDateString("en-US", { weekday: n === 3 ? "short" : "long", timeZone: "UTC" });
      case "h":
        clock = true;
        return pad(ampm ? hh % 12 || 12 : hh, n);
      case "s":
        return pad(date.getUTCSeconds(), n);
      case "m":
        if (clock || /^:s/i.test(format.slice(index + n))) return pad(date.getUTCMinutes(), n);
        return n < 3
          ? pad(date.getUTCMonth() + 1, n)
          : date.toLocaleDateString("en-US", {
              month: n === 3 ? "short" : n === 5 ? "narrow" : "long",
              timeZone: "UTC",
            });
      default:
        return literal(part);
    }
  });
}

// Native number formats are also used on chart axes and in data labels.
export function formatNumber(value: number, code = "General", date1904 = false) {
  const sections = formatSections(code);
  const section = sections[value === 0 ? 2 : value < 0 ? 1 : 0];
  const format = section ?? sections[0] ?? code;
  const stripped = format.replace(literals, "");
  if (/general/i.test(stripped) || stripped === "@") return String(Number(value.toPrecision(15)));
  if (/[ymdhs]/i.test(stripped) || /\[[hms]+\]/i.test(format)) return dateText(value, format, date1904);
  const mask = format.replace(literals, (s) => " ".repeat(s.length));
  const pattern = /([0#?,]+)(?:\.([#?0]+)(,*))?(?:E[+-]?0+)?/i.exec(mask);
  if (!pattern) return literal(format);
  const [, integer, decimals = "", afterDecimal = ""] = pattern;
  const scale = (integer.match(/,+$/)?.[0].length ?? 0) + afterDecimal.length;
  const n = (Math.abs(value) * (stripped.includes("%") ? 100 : 1)) / 1000 ** scale;
  const places = Math.min(decimals.length, 15);
  let text: string;
  if (/e/i.test(pattern[0])) {
    text = n
      .toExponential(places)
      .replace(/e([+-])(\d+)/, (_s, sign, exp) => "E" + sign + exp.padStart(2, "0"));
  } else {
    text = n.toLocaleString("en-US", {
      useGrouping: integer.replace(/,+$/, "").includes(","),
      maximumFractionDigits: places,
      minimumFractionDigits: Math.min(places, decimals.replace(/[^0]/g, "").length),
      minimumIntegerDigits: Math.min(21, integer.replace(/[^0]/g, "").length || 1),
    });
  }
  return (
    (value < 0 && section === undefined ? "-" : "") +
    literal(format.slice(0, pattern.index)) +
    text +
    literal(format.slice(pattern.index + pattern[0].length))
  );
}
