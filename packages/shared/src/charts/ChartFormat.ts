/**
 * Exact BigInt-scaled decimal formatting, soft-decimal splitting, and CJK glyph width helpers.
 * Zero external runtime dependencies; safe in both Browser React and Node/MCP processes.
 */

export type ChartPrimitiveValue = string | number | boolean | null | undefined;

const SCALE_DIGITS = 12;
const SCALE_FACTOR = 10n ** BigInt(SCALE_DIGITS);

export function parseScaledBigInt(raw: ChartPrimitiveValue): bigint | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  let str = String(raw).trim();
  if (!str) return null;
  let isPct = false;
  if (str.endsWith("%")) {
    isPct = true;
    str = str.slice(0, -1).trim();
  }
  str = str.replace(/,/g, "");
  const match = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) {
    const num = Number(str);
    if (!Number.isFinite(num)) return null;
    const adjusted = isPct ? num / 100 : num;
    const scaled = adjusted * Number(SCALE_FACTOR);
    return Number.isFinite(scaled) ? BigInt(Math.round(scaled)) : null;
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";
  const exp = (match[4] ? Number.parseInt(match[4], 10) : 0) - (isPct ? 2 : 0);
  const digits = intPart + fracPart;
  const shift = SCALE_DIGITS - fracPart.length + exp;
  if (shift >= 0) {
    if (shift > 30) {
      const num = Number(str);
      if (!Number.isFinite(num)) return null;
      const adjusted = isPct ? num / 100 : num;
      const scaled = adjusted * Number(SCALE_FACTOR);
      return Number.isFinite(scaled) ? BigInt(Math.round(scaled)) : null;
    }
    return sign * BigInt(digits) * 10n ** BigInt(shift);
  }
  const divShift = -shift;
  if (divShift > digits.length + 2) return 0n;
  const divisor = 10n ** BigInt(divShift);
  const rawBig = BigInt(digits);
  const quotient = rawBig / divisor;
  const remainder = rawBig % divisor;
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;
  return sign * rounded;
}

export function scaledToNumber(val: bigint): number {
  return Number(val) / Number(SCALE_FACTOR);
}

export function sumExactValues(values: readonly ChartPrimitiveValue[]): bigint {
  let acc = 0n;
  for (const v of values) {
    const parsed = parseScaledBigInt(v);
    if (parsed !== null) acc += parsed;
  }
  return acc;
}

export function ratioPercentString(
  numerator: ChartPrimitiveValue | bigint,
  denominator: ChartPrimitiveValue | bigint,
  fractionDigits = 1
): string {
  const num = typeof numerator === "bigint" ? numerator : parseScaledBigInt(numerator);
  const den = typeof denominator === "bigint" ? denominator : parseScaledBigInt(denominator);
  if (num === null || den === null || den === 0n) return "";
  const mult = 10n ** BigInt(fractionDigits);
  const scaledPct = (num * 100n * mult * 2n + (num * den >= 0n ? den : -den)) / (2n * den);
  const neg = scaledPct < 0n;
  const abs = neg ? -scaledPct : scaledPct;
  const intPart = abs / mult;
  const fracPart = abs % mult;
  const fracStr = fractionDigits > 0 ? `.${fracPart.toString().padStart(fractionDigits, "0")}` : "";
  return `${neg ? "-" : ""}${intPart.toString()}${fracStr}%`;
}

export function formatScaledBigInt(
  scaled: bigint,
  precision = 2,
  kind: "number" | "percent" = "number",
  trimTrailingZeros = true
): string {
  const effective = kind === "percent" ? scaled * 100n : scaled;
  const neg = effective < 0n;
  const abs = neg ? -effective : effective;
  const safePrec = Math.max(0, Math.min(12, Math.trunc(precision)));
  const dropDigits = SCALE_DIGITS - safePrec;
  const divisor = 10n ** BigInt(dropDigits);
  const quotient = abs / divisor;
  const remainder = abs % divisor;
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;

  const precMult = 10n ** BigInt(safePrec);
  const intPart = rounded / precMult;
  const fracPart = rounded % precMult;
  const groupedInt = intPart.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  let fracText = "";
  if (safePrec > 0) {
    const rawFrac = fracPart.toString().padStart(safePrec, "0");
    const cleaned = trimTrailingZeros ? rawFrac.replace(/0+$/, "") : rawFrac;
    if (cleaned.length > 0) fracText = `.${cleaned}`;
  }
  const signPrefix = neg && (intPart > 0n || fracText.length > 0) ? "-" : "";
  return `${signPrefix}${groupedInt}${fracText}${kind === "percent" ? "%" : ""}`;
}

export function chartPlotNumber(raw: ChartPrimitiveValue): number | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const isPct = trimmed.endsWith("%");
  const cleaned = (isPct ? trimmed.slice(0, -1) : trimmed).replace(/,/g, "").trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return isPct ? num / 100 : num;
}

export function chartRichNumberFormat(
  raw: ChartPrimitiveValue,
  precision = 2,
  kind: "number" | "percent" = "number"
): string {
  if (raw === null || raw === undefined) return "空值";
  const scaled = parseScaledBigInt(raw);
  if (scaled !== null) {
    const num = scaledToNumber(kind === "percent" ? scaled * 100n : scaled);
    // Use compact decimal trim except when user explicitly asked for 0 decimals
    return formatScaledBigInt(scaled, precision, kind, Math.abs(num) >= 100 || precision === 2);
  }
  const num = chartPlotNumber(raw);
  if (num === null) return String(raw);
  const display = kind === "percent" ? num * 100 : num;
  return (
    display.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: Math.max(0, Math.min(20, precision)),
    }) + (kind === "percent" ? "%" : "")
  );
}

export function chartCategoryLabel(value: ChartPrimitiveValue): string {
  if (value === null || value === undefined) return "空值";
  if (typeof value === "boolean") return value ? "是" : "否";
  const text = String(value).trim();
  return text.length > 0 ? text : "空值";
}

export function chartValueSuffix(unit?: string, fieldType?: string): string {
  const clean = (unit ?? "").trim();
  if (!clean) return "";
  if (fieldType === "percentage" && clean === "%") return "";
  return ` ${clean}`;
}

export function descendingChartValue(a: ChartPrimitiveValue, b: ChartPrimitiveValue): number {
  const sa = parseScaledBigInt(a);
  const sb = parseScaledBigInt(b);
  if (sa === null && sb === null) return 0;
  if (sa === null) return 1;
  if (sb === null) return -1;
  return sb > sa ? 1 : sb < sa ? -1 : 0;
}

export interface SoftNumberParts {
  raw: string;
  prefix: string;
  integer: string;
  decimal: string;
  suffix: string;
}

export function splitSoftDecimalParts(text: string): SoftNumberParts {
  const clean = text.trim();
  const match = /^([¥$€£+-]?)(-?[\d,]+)(\.\d+)?([%A-Za-z]*)$/u.exec(clean);
  if (!match) {
    return { raw: clean, prefix: "", integer: clean, decimal: "", suffix: "" };
  }
  return {
    raw: clean,
    prefix: match[1] ?? "",
    integer: match[2] ?? clean,
    decimal: match[3] ?? "",
    suffix: match[4] ?? "",
  };
}

export function glyphVisualWidth(glyph: string, fontSize = 11): number {
  const code = glyph.codePointAt(0) ?? 0;
  if (code >= 0x20 && code <= 0x7e) {
    return fontSize * 0.62;
  }
  return fontSize * 1.02;
}

export function chartLabelWidth(text: string, fontSize = 11): number {
  let total = 0;
  for (const ch of text) total += glyphVisualWidth(ch, fontSize);
  return total;
}

export function fitChartLabel(text: string, maxWidthPx: number, fontSize = 11): string {
  if (maxWidthPx <= 0) return "";
  if (chartLabelWidth(text, fontSize) <= maxWidthPx) return text;
  const ellipsisW = glyphVisualWidth("…", fontSize);
  let budget = maxWidthPx - ellipsisW;
  let out = "";
  for (const ch of text) {
    const w = glyphVisualWidth(ch, fontSize);
    if (budget - w < 0) break;
    budget -= w;
    out += ch;
  }
  return out.length > 0 ? `${out}…` : "";
}

export function escapeSvgXml(raw: string): string {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
