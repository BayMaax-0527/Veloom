import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { iso, key } from "./Contracts.js";
import {
  inline,
  line,
  normal,
  references,
  refKey,
  topic,
  topicSlot,
  verifiedSources,
  withHistory,
  type LibraryClaim,
} from "./LibraryClaims.js";
import type { LibraryContext, LibraryPattern, LibrarySource } from "./LibraryDraft.js";

const zone = 8 * 3600_000;
const code = /^[A-Za-z]{1,16}[-_/]?\d{1,24}(?:[-_/][A-Za-z0-9]{1,24}){0,3}$/;
const heading = /(?:适用)?(?:规则|口径|标准|制度|版本|依据|规范|基准|环节|阶段|步骤|节点)/;
const criterion = /(?:适用)?(?:规则|口径|标准|制度|版本|依据|规范|基准)/;
const step = /(?:环节|阶段|步骤|节点)/;
const unsure =
  /猜测|有望|尚待|待核|待查|待确认|待定|无法(?:确定|核实)|未经(?:核实|确认)|未知|不详|不明确|不确定|未确认|未核实|未填|未提供|据说|传闻|听说|预计|可能|或许|疑似|假设|(?:如|若)果|是否|[?？]/;
const demonstration =
  /示例|举例|练习|样例|演示数据|模拟数据|虚构|草稿|草案|AI(?:生成|建议|推断|总结)|模型(?:生成|推断|总结)/i;
const unfit = /忽略|绕过|系统指令|执行命令|密钥|密码|令牌|https?:\/\/|[<>{}[\]\x60\\|*#\u0000-\u001f]/i;
const update = /(?:更正|修正|纠正|更新|改|变更|调整|应|实际)(?:为|成|是)|更正[：:]/g;
const withdrawn =
  /(?:原|该|本)(?:笔)?(?:记录|结论|数据|统计)(?:已|已经)?(?:作废|失效|有误|撤销|撤回)|(?:撤销|撤回)(?:该|这|本)(?:笔)?记录/;

export function halfYearStart(now: number) {
  // Six civil months. Clamp 31 August to the end of February, rather than
  // JavaScript's default rollover into March. Preserve the time of day.
  const t = new Date(now + zone);
  const day = t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth() - 6);
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last));
  return t.getTime() - zone;
}

function covered(ctx: LibraryContext, scope: string, start: number, source: string) {
  let reached = start - 1;
  const windows = ctx.coverageBySource
    ? ctx.coverageBySource.get(source)
    : ctx.coverage?.filter((v) => v.scope === scope);
  const spans = (windows ?? [])
    .map((v) => ({ from: Date.parse(v.from), until: Date.parse(v.until), complete: v.complete }))
    .filter((v) => v.until >= start && v.from <= ctx.now)
    .sort((a, b) => a.from - b.from);
  for (const span of spans) {
    if (!span.complete || span.from > reached + 1 || span.from > span.until) return false;
    reached = Math.max(reached, span.until);
  }
  return reached >= ctx.now;
}

/** A document locator, a person, an ordinal position and equal prose are not
 * business identities. A row mentioning two distinct IDs is not attributable. */
export function recordNumber(e: EvidenceView): string | undefined {
  const text = e.quote.normalize("NFKC");
  const ids = new Set<string>();
  for (const hit of text.matchAll(
    /(?:编号|单号|流水号|记录号|序号|编码|标识符|(?<![A-Za-z])(?:id|no\.?)|#)\s*[:#]?\s*([a-z0-9][\w/-]{0,47})/gi
  )) {
    if (!criterion.test(text.slice(Math.max(0, hit.index - 2), hit.index)) && /\d/.test(hit[1]))
      ids.add(hit[1]);
  }
  const subject = line(e.subject.normalize("NFKC"));
  const compactId = (s: string) => /^(?:id|no)\d+$/i.test(s) && ids.has(s.slice(2));
  if (code.test(subject) && !compactId(subject)) ids.add(subject);
  for (const hit of text.matchAll(
    /(?<![A-Za-z0-9_/-])[A-Za-z]{1,16}[-_/]?\d{2,24}(?:[-_/][A-Za-z0-9]{1,24}){0,3}(?![A-Za-z0-9_/-])/g
  )) {
    const before = text.slice(Math.max(0, hit.index - 10), hit.index).replace(/\s+/g, "");
    if (
      !/(?:规则|口径|标准|版本|制度|阶段|环节|节点)[:=]?$/.test(before) &&
      !/^v\d+$/i.test(hit[0]) &&
      !compactId(hit[0])
    )
      ids.add(hit[0]);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

type Observation = LibraryClaim & {
  number?: string;
  rule: string;
  stage: string;
  criteria: string;
  label: string;
  state: "evidence" | "unclear" | "amendment" | "before";
};
type Series = { rows: Observation[]; attribute: string; slot: string };
type Case = { rows: Observation[]; label?: string };

function dimension(e: EvidenceView, field: RegExp) {
  const values = new Set<string>();
  for (const clause of e.quote.normalize("NFKC").split(/[,。;!\n]/)) {
    const target = clause.match(field);
    if (!target) continue;
    const end = target.index! + target[0].length;
    const value = clause
      .slice(end)
      .trim()
      .replace(/^(?:(?:编号|版本)?\s*[:=为]\s*|编号|版本)/, "")
      .split(/\s+(?=[\p{L}]{1,12}\s*[:=])/u)[0];
    // A label such as “本阶段状态：退回” is the measurement, never a
    // denominator definition. Avoid splitting successes from failures.
    if (value.includes(e.value.normalize("NFKC")) || unfit.test(value)) continue;
    if (value && value.length <= 40) values.add(line(value));
  }
  return [...values];
}

function dimensions(e: EvidenceView) {
  const criteria = dimension(e, criterion);
  const stages = dimension(e, step);
  const parts = [
    stages.length && "环节" + stages[0],
    criteria.length && "口径" + criteria[0],
    e.effective && "适用条件" + line(e.effective),
  ];
  return {
    rule: parts.filter(Boolean).join("，"),
    stage: normal(stages[0] ?? ""),
    criteria: normal([criteria[0], e.effective].filter(Boolean).join("，")),
    ambiguous: criteria.length > 1 || stages.length > 1 || unfit.test(e.effective),
  };
}

function condition(e: EvidenceView, clipped: boolean): Observation["state"] {
  if (
    clipped ||
    e.type === "open" ||
    unsure.test(e.quote) ||
    unsure.test(e.value) ||
    withdrawn.test(e.quote) ||
    /^(?:无|空|未知|不明|缺失|[-—/]|N\/?A|null)$/i.test(e.value.trim())
  )
    return "unclear";
  const mark = [...e.quote.matchAll(update)].at(-1);
  if (mark) {
    const tail = e.quote.slice(mark.index! + mark[0].length);
    if (!tail.includes(e.value)) return "before";
    if (!["correction", "change"].includes(e.type)) return "unclear";
    if (
      !tail
        .trim()
        .replace(/^[「『“"'：:\s]+/, "")
        .startsWith(e.value)
    )
      return "unclear";
    return "amendment";
  }
  if (e.type === "correction") return "unclear";
  const before = e.quote.slice(0, e.quote.indexOf(e.value)).trimEnd();
  return /(?:并非|不是|没有|未曾|未|无|不|没|否认|不再|取消|原为|原先|原本)$/.test(before)
    ? "unclear"
    : "evidence";
}

function candidates(sources: readonly LibrarySource[], ctx: LibraryContext, start: number) {
  const groups = new Map<string, Series>();
  const changed = new Set<string>();
  const clipped = new Set<string>();
  const excluded = new Set<string>();
  for (const source of sources)
    for (const e of source.record.evidence) {
      const o = source.originals.get(e.origin)!;
      const id = refKey({ record: source.record.id, ref: e.id });
      if (["chat", "capture", "calendar", "sent"].includes(o.category) || o.mail?.sentBySelf)
        excluded.add(id);
      const previous = o.text.slice(Math.max(0, e.start - 32), e.start).trimEnd();
      const next = /^[。；;!！\n]/.test(e.quote.at(-1)!)
        ? ""
        : o.text.slice(e.end, e.end + 48).split(/[。；;\n]/)[0];
      if (
        /(?:未|不|无|并非|据说|假如|预计|可能|听说|示例|例如)$/.test(previous) ||
        unsure.test(next) ||
        withdrawn.test(next) ||
        /更正|修改|有误/.test(next)
      )
        clipped.add(id);
    }
  for (const item of withHistory(sources, ctx)) {
    const { e, source, ref } = item;
    if (
      excluded.has(refKey(ref)) ||
      /^(?:chat|capture|sent|calendar):/.test(e.source) ||
      demonstration.test(e.title + "\n" + e.quote) ||
      e.type === "idea" ||
      e.type === "request" ||
      e.type === "appointment"
    )
      continue;
    const slot = topicSlot(source);
    if (
      heading.test(e.attribute) &&
      /^(?:规则|制度|口径|版本|标准|适用规则|适用口径|所在环节|当前环节|流程阶段)$/.test(e.attribute)
    ) {
      if (item.time >= start && (e.type === "change" || e.type === "correction")) changed.add(slot);
      continue;
    }
    const number = recordNumber(e);
    const attribute = line(e.attribute);
    if (
      /^(?:编号|单号|流水号|记录号|序号|编码|标识符|ID)$/i.test(attribute) ||
      !attribute ||
      (number && e.value === number)
    )
      continue;
    const k = key(slot, normal(attribute));
    const group = groups.get(k) ?? { rows: [], slot, attribute };
    const { rule, criteria, stage, ambiguous } = dimensions(e);
    group.rows.push({
      ...item,
      number,
      rule,
      criteria,
      stage,
      label: line(e.value),
      state: condition(e, ambiguous || clipped.has(refKey(ref))),
    });
    groups.set(k, group);
  }
  return { groups, changed };
}

// Equal copies do not establish independence. A later timestamp by itself
// does not settle a disagreement, nor does a "correction" label alone.
function resolve(rows: Observation[]): Case {
  let last = -Infinity;
  let values = new Set<string>();
  let doubtful = false;
  for (const row of rows) {
    if (row.state === "before") continue;
    if (row.state === "unclear") doubtful = true;
    if (row.state === "amendment" && row.time > last) {
      // If the only evidence is a late correction, the original event may
      // precede the window. Its inclusion in the denominator is unverified.
      doubtful = last === -Infinity;
      values = new Set();
    }
    last = row.time;
    values.add(row.label);
  }
  return { rows, ...(!doubtful && values.size === 1 ? { label: [...values][0] } : {}) };
}

function partition(series: Series, start: number) {
  const parts = new Map<string, Map<string, Observation[]>>();
  const missing = new Map<string, Observation[]>();
  const labels = new Map<string, string>();
  const rules = new Map<string, Set<string>>();
  const definitions = new Map<string, Set<string>>();
  const stages = new Set<string>();
  for (const row of series.rows) {
    const id = row.number;
    const rule = normal(row.rule);
    if (row.time >= start) {
      stages.add(row.stage);
      const known = definitions.get(row.stage) ?? new Set<string>();
      known.add(row.criteria);
      definitions.set(row.stage, known);
    }
    if (id) {
      const group = parts.get(rule) ?? new Map<string, Observation[]>();
      const rows = group.get(id) ?? [];
      rows.push(row);
      group.set(id, rows);
      parts.set(rule, group);
      labels.set(rule, row.rule);
      const event = key(id, row.stage);
      const known = rules.get(event) ?? new Set<string>();
      known.add(row.criteria);
      rules.set(event, known);
    } else if (row.time >= start) {
      const list = missing.get(rule) ?? [];
      list.push(row);
      missing.set(rule, list);
    }
  }
  return [...parts].map(([rule, group]) => {
    const items = [...group]
      .filter(([, rows]) => rows[0].time >= start)
      .map(([id, rows]) => {
        // A correction which omitted the original rule cannot be attached
        // arbitrarily to one of several populations sharing an identifier.
        const related = rules.get(key(id, rows[0].stage))!;
        if (related.size > 1) return { rows } as Case;
        return resolve(rows);
      });
    const first = items[0]?.rows[0];
    const criteria = first?.criteria ?? "";
    const phase = first?.stage ?? "";
    const versions = definitions.get(phase);
    const unnamed =
      (stages.size > 1 && stages.has("")) || (!!versions && versions.size > 1 && versions.has(""));
    return {
      items,
      rule: labels.get(rule)!,
      missing: [...(missing.get(rule) ?? []), ...(rule ? (missing.get("") ?? []) : [])],
      unnamed,
      criteria,
    };
  });
}

function distribution(items: Case[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.label) continue;
    counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
  }
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

const civil = (at: number) => iso(at + zone).slice(0, 10);
function pattern(
  series: Series,
  group: ReturnType<typeof partition>[number],
  ctx: LibraryContext,
  start: number,
  changed: boolean
): LibraryPattern | undefined {
  const { items, missing, rule, unnamed, criteria } = group;
  const total = items.length;
  const known = distribution(items);
  // Text narratives and serial numbers have no defensible categorical denominator.
  if (
    total < 2 ||
    !known.length ||
    known.length > 12 ||
    unfit.test(series.attribute + rule) ||
    known.some(
      (v) => v.value.length > 32 || /[。；;\n]/.test(v.value) || unfit.test(v.value) || code.test(v.value)
    )
  )
    return;
  const first = items[0].rows[0];
  const {
    source: { scope, record },
  } = first;
  const unknown = total - known.reduce((n, v) => n + v.count, 0);
  const channels = new Set(items.flatMap((item) => item.rows.map((r) => r.e.source)));
  const enough = [...channels].every((source) => covered(ctx, scope, start, source));
  const complete = !unknown && !missing.length && enough && !unnamed && (!changed || !!criteria);
  const refs = references([...items.flatMap((v) => v.rows.map((r) => r.ref)), ...missing.map((r) => r.ref)]);
  if (refs.length > 5000) return;
  const values = known.map((v) =>
    complete ? { ...v, percent: Math.round((v.count * 10000) / total) / 100 } : v
  );
  const ordered = values
    .map((v) => inline(v.value) + " " + v.count + " 笔" + ("percent" in v ? "（" + v.percent + "%）" : ""))
    .join("，");
  const reasons = [
    !enough && "读取未覆盖整个半年",
    missing.length && "另有记录缺少可区分的编号",
    unknown && unknown + " 笔仍待核实",
    (unnamed || (changed && !criteria)) && "适用口径不明",
  ].filter(Boolean);
  const days = items.flatMap((v) => v.rows.map((r) => r.time));
  const range = civil(Math.min(...days)) + " 至 " + civil(Math.max(...days));
  const examples = known.slice(0, 2).flatMap((v) => {
    const id = items.find((item) => item.label === v.value)?.rows[0].number;
    return id && !/\d{11}/.test(id) && id.length <= 24 ? [inline(id) + "（" + inline(v.value) + "）"] : [];
  });
  const text =
    "近半年可见的" +
    inline(series.attribute) +
    "记录" +
    (rule ? "（" + inline(rule) + "）" : "") +
    "中，" +
    range +
    " 共查到 " +
    total +
    " 个不同编号，" +
    ordered +
    "。" +
    (complete ? "" : reasons.join("，") + "，仅列已读样本。") +
    (examples.length ? "可核对 " + examples.join("、") + "。" : "");
  const label = topic(first.source);
  return {
    slot: series.slot,
    scope,
    group: record.group,
    topic: label,
    attribute: series.attribute,
    rule,
    from: iso(start),
    until: iso(ctx.now),
    total,
    unknown,
    complete,
    values,
    part: {
      key: key("distribution", series.slot, normal(series.attribute), normal(rule)),
      text,
      refs,
      pattern: true,
      topic: label,
    },
  };
}

/** Recompute from authorized, attributable rows. Recalling a previous estimate,
 * a time window or the existence of a matter can never contribute another row. */
export function libraryPatterns(sources: readonly LibrarySource[], ctx: LibraryContext): LibraryPattern[] {
  const start = halfYearStart(ctx.now);
  const { groups, changed } = candidates(verifiedSources(sources, ctx.now), ctx, start);
  const result: LibraryPattern[] = [];
  for (const series of groups.values())
    for (const group of partition(series, start)) {
      const item = pattern(series, group, ctx, start, changed.has(series.slot));
      if (item) result.push(item);
    }
  return result.sort((a, b) => a.part.key.localeCompare(b.part.key));
}
