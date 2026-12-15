import type { EvidenceView } from "./LoomCoreTypes.js";

const clean = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/\s+/g, "");
const metric = (s: string) =>
  clean(s).replace(
    /^(?:原有|原先|原|目前|当前|最新|结算时|(?:更正|修正|调整|变动|变化|变更|纠正)[前后])/,
    ""
  );

// The same calculation is used when checking the exact signed copy and when
// displaying an authorized difference. Receipts never store amounts or titles.
export function percentageResult(base: EvidenceView, rate: EvidenceView) {
  if (
    !["fact", "decision", "result"].includes(rate.type) ||
    rate.effective ||
    /拟|如果|可能|暂未|草案|待定|建议|讨论|假设|未批准|尚未/.test(rate.quote)
  )
    return;
  const label = metric(rate.attribute).replace(/(?:的)?(?:比例|占比|比率|率)$/, "");
  const name = metric(base.attribute);
  const text = clean(rate.quote);
  const parts = text.split(clean(rate.value));
  if (
    name.length < 2 ||
    label.length < 2 ||
    label === name ||
    parts.length !== 2 ||
    !text.includes(label) ||
    !clean(base.quote).includes(name) ||
    !clean(base.quote).includes(clean(base.value))
  )
    return;
  const basis = parts[0].match(/(?:按(?:照)?|以|基于|占)([^，。；、:,;\d%]{2,24}?)的?$/);
  if (basis?.[1] !== name) return;
  const amount = clean(base.value).match(/^(-?\d+(?:\.\d+)?)([万亿千]?元|万|亿)$/);
  const ratio = clean(rate.value).match(/^(\d+(?:\.\d+)?)%$/);
  if (
    !amount ||
    !ratio ||
    Math.abs(Number(amount[1])) >= 1e12 ||
    !(Number(ratio[1]) > 0 && Number(ratio[1]) <= 100)
  )
    return;
  const result = Number(((Number(amount[1]) * Number(ratio[1])) / 100).toFixed(8));
  if (!Number.isFinite(result)) return;
  return { label, value: String(result) + amount[2] };
}
