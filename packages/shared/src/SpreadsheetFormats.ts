export const spreadsheetFormats: Record<number, string> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: "$#,##0;($#,##0)",
  6: "$#,##0;[Red]($#,##0)",
  7: "$#,##0.00;($#,##0.00)",
  8: "$#,##0.00;[Red]($#,##0.00)",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  14: "m/d/yy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "m/d/yy h:mm",
  27: "yyyy/m/d",
  28: "yyyy/m/d",
  30: "m/d/yy",
  31: "yyyy/m/d",
  32: "h:mm",
  33: "h:mm:ss",
  34: "yyyy/m",
  35: "m/d",
  36: "yyyy/m",
  37: "#,##0;(#,##0)",
  38: "#,##0;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  41: "#,##0;(#,##0)",
  42: "$#,##0;($#,##0)",
  43: "#,##0.00;(#,##0.00)",
  44: "$#,##0.00;($#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  48: "##0.0E+0",
  49: "@",
};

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
  // Sign-based section selection cannot interpret conditional thresholds.
  if (code.includes("[") && /\[\s*[<>=]/.test(code.replace(/"[^"]*"|\\./g, ""))) return String(value);
  const sections = formatSections(code);
  const section = sections[value === 0 ? 2 : value < 0 ? 1 : 0];
  const format = section ?? sections[0] ?? code;
  const stripped = format.replace(literals, "");
  if (/general/i.test(stripped) || stripped === "@") return String(Number(value.toPrecision(15)));
  if (/[ymdhs]/i.test(stripped) || /\[[hms]+\]/i.test(format)) return dateText(value, format, date1904);
  const mask = format.replace(literals, (s) => " ".repeat(s.length));
  const pattern = /([0#?,]+)(?:\.([#?0]+)(,*))?(?:E[+-]?0+)?/i.exec(mask);
  if (!pattern) return literal(format);
  // Fractions and segmented identifiers need more than one numeric mask.
  if (/[#?0]|\/\d/.test(mask.slice(pattern.index + pattern[0].length))) return String(value);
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
