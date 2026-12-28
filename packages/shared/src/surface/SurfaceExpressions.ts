import { isSafeName, type SurfaceState } from "./SurfaceCatalog.js";

function invalid(): never {
  throw new Error("不支持的计算或参数超出范围");
}
function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : invalid();
}
// Match Math.round ties while shifting decimal places without a binary
// multiply (e.g. 1.005 * 100 can be slightly less than 100.5).
const rounding = new Map<number, Intl.NumberFormat>();
function round(value: number, digits = 0) {
  if (!Number.isInteger(digits) || digits < 0 || digits > 8) invalid();
  if (!digits) return Math.round(value);
  let formatter = rounding.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      useGrouping: false,
      maximumFractionDigits: digits,
      roundingMode: "halfCeil",
    });
    rounding.set(digits, formatter);
  }
  return numeric(Number(formatter.format(value)));
}
function compute([op, ...args]: unknown[]) {
  if (args.length < 1 || args.length > 16) invalid();
  const nums = args.map(numeric);
  const [a, b, c] = nums;
  if (op === "abs" && nums.length === 1) return Math.abs(a);
  if (op === "ceil" && nums.length === 1) return numeric(Math.ceil(a));
  if (op === "floor" && nums.length === 1) return numeric(Math.floor(a));
  if (op === "negate" && nums.length === 1) return numeric(-a);
  if (op === "round" && (nums.length === 1 || nums.length === 2)) return round(a, b);
  if (op === "powMul" || op === "compoundGain" || op === "compoundSeries") {
    if (nums.length !== 3 || !Number.isInteger(c) || c < 0 || c > 100 || b < -100) invalid();
    const amount = (year: number) => numeric(a * (1 + b / 100) ** year);
    if (op === "compoundGain") return numeric(amount(c) - a);
    return op === "powMul"
      ? amount(c)
      : Array.from({ length: c + 1 }, (_, year) => ({ year: String(year), amount: amount(year) }));
  }
  if (nums.length >= 2) {
    if (op === "add") return numeric(nums.reduce((acc, n) => acc + n, 0));
    if (op === "multiply") return numeric(nums.reduce((acc, n) => acc * n, 1));
    if (op === "min") return numeric(Math.min(...nums));
    if (op === "max") return numeric(Math.max(...nums));
  }
  if (nums.length !== 2) invalid();
  switch (op) {
    case "subtract":
      return numeric(a - b);
    case "divide":
      return numeric(a / b);
    case "pow":
      return numeric(a ** b);
    default:
      return invalid();
  }
}
const currency = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" });
const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });

// Only bounded data expressions. The renderer never sees raw directives or event definitions.
export function resolveSurfaceProps(props: Record<string, unknown>, state: SurfaceState) {
  let remaining = 12000;
  function charge(size: number) {
    remaining -= size;
    if (remaining < 0) invalid();
  }
  function evaluate(value: unknown, depth: number, item?: number): unknown {
    charge(1);
    if (depth > 18) invalid();
    const next = (child: unknown) => evaluate(child, depth + 1, item);
    if (Array.isArray(value)) return value.map(next);
    if (!value || typeof value !== "object") return value;
    const entries = Object.entries(value);
    if (!entries.some(([key]) => key.startsWith("$"))) {
      return Object.fromEntries(entries.map(([key, val]) => [key, next(val)]));
    }
    if (entries.length !== 1) invalid();
    const [op, raw] = entries[0];
    if (op === "$state") {
      if (
        typeof raw !== "string" ||
        !raw.startsWith("/") ||
        !isSafeName(raw.slice(1)) ||
        !Object.hasOwn(state, raw.slice(1))
      )
        invalid();
      const field = state[raw.slice(1)];
      if (Array.isArray(field)) charge(field.length);
      return field;
    }
    if (op === "$item") return item !== undefined && raw === true ? item : invalid();
    if (op === "$count") {
      const values = next(raw);
      return Array.isArray(values) ? values.length : invalid();
    }
    if (op === "$not") {
      const target = Array.isArray(raw) ? (raw.length === 1 ? next(raw[0]) : invalid()) : next(raw);
      return typeof target === "boolean" ? !target : invalid();
    }
    if (!Array.isArray(raw)) invalid();
    if (op === "$if") {
      const test = next(raw[0]);
      if (typeof test !== "boolean" || raw.length !== 3) invalid();
      return next(test ? raw[1] : raw[2]);
    }
    if (op === "$and" || op === "$or") {
      if (raw.length < 1 || raw.length > 16) invalid();
      let result = op === "$and";
      for (const expr of raw) {
        const val = next(expr);
        if (typeof val !== "boolean") invalid();
        if (op === "$and" && !val) return false;
        if (op === "$or" && val) return true;
        result = val;
      }
      return result;
    }
    if (op === "$map") {
      const source = next(raw[0]);
      if (raw.length !== 2 || !Array.isArray(source) || source.length > 256) invalid();
      return source.map((v) => evaluate(raw[1], depth + 1, numeric(v)));
    }
    const args = raw.map(next);
    switch (op) {
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        if (args.length !== 2) invalid();
        const left = numeric(args[0]);
        const right = numeric(args[1]);
        if (op === "$gt") return left > right;
        if (op === "$gte") return left >= right;
        if (op === "$lt") return left < right;
        return left <= right;
      }
      case "$eq":
      case "$ne": {
        if (args.length !== 2) invalid();
        const isScalar = (v: unknown) =>
          typeof v === "number" || typeof v === "string" || typeof v === "boolean";
        if (!isScalar(args[0]) || !isScalar(args[1])) invalid();
        return op === "$eq" ? args[0] === args[1] : args[0] !== args[1];
      }
      case "$math": {
        const result = compute(args);
        if (Array.isArray(result)) charge(result.length * 3);
        return result;
      }
      case "$range": {
        const from = numeric(args[0]),
          until = numeric(args[1]);
        if (
          args.length !== 2 ||
          !Number.isSafeInteger(from) ||
          !Number.isSafeInteger(until) ||
          until < from ||
          until - from > 256
        )
          invalid();
        charge(until - from);
        return Array.from({ length: until - from }, (_, i) => from + i);
      }
      case "$format": {
        if (args.length !== 2) invalid();
        const n = numeric(args[1]);
        switch (args[0]) {
          case "currency":
            return currency.format(n);
          case "percent":
            return percent.format(n);
          case "number":
            return decimal.format(n);
          default:
            return invalid();
        }
      }
      case "$concat": {
        if (args.length > 32 || !args.every((v) => ["number", "string", "boolean"].includes(typeof v)))
          invalid();
        const result = args.join("");
        charge(Math.ceil(result.length / 16));
        return result.length <= 4096 ? result : invalid();
      }
      default:
        return invalid();
    }
  }
  return evaluate(props, 0);
}
