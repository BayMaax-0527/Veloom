import type { CoreDocument, CoreProposal, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { iso } from "./Contracts.js";
import type { Candidate, Context, Judgment } from "./Reasoning.js";

// A due label is quoted from a request, not a scheduled appointment. Never invent a clock time
// for “Friday”, "tomorrow" or a date without time. Local forms require a full date and clock.
export function exactDue(raw: string, manual = false) {
  const stamp = raw
    .trim()
    .replace(/前$/, "")
    .trim()
    .replace(/日(?=\d{1,2}:\d{2})/, "日 ");
  const parts =
    /^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d\d:\d\d)?$/.exec(
      stamp
    );
  if (!parts) return NaN;
  const [y, m, d, h, min, s, ms] = parts.slice(1, 8).map((n) => Number(n || 0));
  if (
    y < 1900 ||
    !m ||
    m > 12 ||
    !d ||
    d > new Date(Date.UTC(y, m, 0)).getUTCDate() ||
    h > 23 ||
    min > 59 ||
    s > 59
  )
    return NaN;
  const utc = Date.UTC(y, m - 1, d, h, min, s, ms * 10 ** (3 - (parts[7]?.length ?? 3)));
  if (parts[8]) return Date.parse(iso(utc).slice(0, -1) + parts[8]);
  // Date-only task controls used these local placeholders. A zoned clock above,
  // including explicit midnight, remains unambiguous.
  if (manual && !ms && (((h === 0 || h === 18) && !min && !s) || (h === 23 && min === 59 && s === 59)))
    return NaN;
  const wall = new Date(y, m - 1, d, h, min, s, new Date(utc).getUTCMilliseconds());
  if (wall.getHours() !== h || wall.getMinutes() !== min) return NaN;
  return wall.getTime();
}

const minute = 60_000;
const weights = { critical: 0, high: 1, normal: 2, low: 3 };
type DutyTiming = {
  due: number;
  start: number;
  continuous: number;
  lead: number;
  delegable: boolean;
  rank: number;
};

// Only use the request sentence containing the exact source value. Proposals, titles and
// estimates supplied by an assistant cannot invent a time commitment or reassign a duty.
function assignment(request?: EvidenceView) {
  if (!request?.value || request.type !== "request") return "";
  const parts = request.quote
    .split(/[；。！？;!?\n]|[，,](?=\s*(?:另请|还请|也请|再请|请另外|同时请|另外请|并请))/)
    .filter((text) => text.includes(request.value));
  if (parts.length !== 1) return "";
  const text = parts[0].normalize("NFKC").replace(/\s/g, "");
  if (
    /如果|若|可能|建议|假设|无需|不必|不用|不需要|不再|不能|并非|是否|暂定|已委派|已转交|改由|已完成|取消|例如|「|“|"/.test(
      text
    )
  )
    return "";
  return text;
}

function minutes(number: string, unit: string) {
  const count = number === "一" ? 1 : /二|两/.test(number) ? 2 : number === "半" ? 0.5 : Number(number);
  const result = count * (unit === "周" ? 10080 : unit === "天" ? 1440 : unit === "小时" ? 60 : 1);
  return Number.isSafeInteger(result) && result > 0 && result <= 365 * 1440 ? result : 0;
}

function timing(duty: Pick<Candidate, "due" | "priority">, request?: EvidenceView): DutyTiming {
  const due = exactDue(duty.due);
  const text = assignment(request);
  const durations = [
    ...text.matchAll(
      /连续(?:工作|处理|投入|预留|至少|不少于)?(\d{1,3}(?:\.\d{1,2})?|半|一|两|二)(分钟|小时)(?!内|以[内上下]|前|后|之内|\d|半)/g
    ),
  ];
  const leadTimes = [
    ...text.matchAll(
      /提前(\d{1,3}(?:\.\d{1,2})?|半|一|两|二)(分钟|小时|天|周)(?:开始)?(?:准备|启动|筹备)|(?:准备周期|准备时间|准备(?:需要|需)|筹备周期)(?:为|是|至少|:)?(\d{1,3}(?:\.\d{1,2})?|半|一|两|二)(分钟|小时|天|周)(?!内|以[内上下]|\d|半)/g
    ),
  ];
  const duration = durations.length === 1 ? minutes(durations[0][1], durations[0][2]) : 0;
  const continuous = duration <= 1440 ? duration : 0;
  const [leadTime] = leadTimes;
  const lead = leadTimes.length === 1 ? minutes(leadTime[1] ?? leadTime[3], leadTime[2] ?? leadTime[4]) : 0;
  const delegable =
    /(?:可以|允许|可)(?:交由他人|委派|委托他人|请人代办)/.test(text) && !/不可|不得|本人|必须亲自/.test(text);
  const start = Number.isFinite(due) ? due - Math.max(continuous, lead) * minute : Infinity;
  return { due, start, continuous, lead, delegable, rank: weights[duty.priority] };
}

export function proposalTiming(doc: Pick<CoreDocument, "evidence">, proposal: CoreProposal) {
  const requests = doc.evidence.filter((e) => e.type === "request" && proposal.refs.includes(e.id));
  return timing(proposal, requests.length === 1 ? requests[0] : undefined);
}

// Priority remains the first filter. Within a tier use the last opportunity to start, then
// the real deadline and whether someone else could help. None of these replaces the due date.
export function compareTiming(a: DutyTiming, b: DutyTiming) {
  return a.rank - b.rank || a.start - b.start || a.due - b.due || Number(a.delegable) - Number(b.delegable);
}

export function orderCandidates(ctx: Context, candidates: Candidate[]) {
  return candidates
    .map((c) => ({ c, slot: timing(c, ctx.matter.facts[c.request - 1]?.view) }))
    .sort((a, b) => compareTiming(a.slot, b.slot) || a.c.request - b.c.request)
    .map((row) => row.c);
}

export function orderForPreparation<T extends { ctx: Context; judgment?: Judgment }>(work: readonly T[]) {
  const first = (w: T) =>
    w.judgment?.candidates
      .filter((c) => c.priority !== "low")
      .map((c) => timing(c, w.ctx.matter.facts[c.request - 1]?.view))
      .sort(compareTiming)[0];
  return work
    .map((w) => ({ w, slot: first(w) }))
    .sort((a, b) => (a.slot && b.slot ? compareTiming(a.slot, b.slot) : Number(!!b.slot) - Number(!!a.slot)))
    .map((entry) => entry.w);
}
