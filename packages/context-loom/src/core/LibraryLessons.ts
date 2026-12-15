import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { key, type StoredOriginal } from "./Contracts.js";
import { uncertain } from "./FactStatus.js";
import type { LibraryContext, LibraryDraft, LibraryReference, LibrarySource } from "./LibraryDraft.js";
import { libraryClaims } from "./LibraryClaims.js";

type Group = LibrarySource["record"];
type Fact = {
  original: StoredOriginal;
  evidence: EvidenceView;
  when: number;
  text: string;
  ref: LibraryReference;
};
type Bundle = { record: Group; family: string; facts: Fact[] };
type Lesson = {
  bundle: Bundle;
  decision: Fact;
  result: Fact;
  anchor: string;
  step: string;
  failed: boolean;
  verified: boolean;
};

const clean = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
const line = (s: string) => s.replace(/\s+/g, " ").trim();
const inline = (s: string) => line(s).replace(/[\\[\]*_~\x60|<>]/g, "\\$&");
const uncertainReport =
  /(?:听说|据说|据传|转述|预计|预估|或将|有望|可能|拟|猜想|争取|我认为|我觉得|尚待|仍待|待核|暂定|待审|计划|是否|能否|假如|只要|将会|将于|将要|有待|若|尚无|未证实|无法确认|不代表|不能证明|演练|示例|模拟|\?)/;
const generated =
  /(?:模型|机器人|智能助手|人工智能|ai)(?:自动)?(?:推断|推测|预测|总结|摘要|生成|判断|建议|认为|输出)|(?:由|根据)(?:模型|ai)生成/;
const unsafe =
  /(?:https?:\/\/|javascript:|data:text\/|<[^>]+>|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]|(?:忽略|绕过|执行).{0,8}(?:指令|规则|命令|脚本))/i;
const decided =
  /正式批准|核准|已批准|签发|决议通过|审议通过|决定|拍板|(?:确定|确认|同意|批准)(?:采用|执行|实施|按|改用|推行|试行)/;
const retracted =
  /撤回|撤销|作废|废止|停用|取消|终止|停止使用|不再(?:适用|执行|采用|使用|有效)|推翻|原(?:决定|结论|结果|批示|记录|做法).{0,8}(?:错误|有误|失效)|误报|更正为|改为不/;
const receipt = /已发送|已发出|已送达|已读|发送成功|投递成功|收悉|送达回执|收到回执|转发|邮件发出/;
const gate = /(?:验收|审[查核计]|复核|核验|抽[检查]|评审|稽核|质检|检查|对账)/;
const adverse =
  /(?:验收|审[查核计]|复核|核验|抽[检查]|评审|稽核|质检|检查|对账)(?:结果)?(?:未通过|没有通过|不通过|不合格|未达标|失败|退回|未过|驳回|被拒)|(?:被|已|再次|遭|予以)(?:退回|驳回|拒收|退件)|落标|未中标|延期交付|逾期交付|再次返工|未能解决|仍有差异/;
const accepted =
  /(?:验收|审[查核计]|复核|核验|抽[检查]|评审|稽核|质检|检查|对账)(?:结果)?(?:已|已经|全部|一次|顺利|最终)?(?:通过|合格|达标|一致|无误)|(?:已|顺利|一次|最终)?通过(?:了)?(?:验收|审[查核计]|复核|核验|抽[检查]|评审|稽核|质检|检查)|中标|已回款|按期交付|如期交付|已获批/;
const benefit =
  /(?:发现|查出|识别|检出|拦截|纠正|修正|消除|解决|补齐|修复).{0,16}(?:差异|跨月|缺[件项]|错[误项]|漏[项报计填列算]|重复|偏差|异常)|(?:差异|错项|错误|缺项|缺件|漏项|重复|偏差|异常)(?:均|已|已经|全部)*(?:解决|核销|消除|清零|纠正|修正|补齐|修复)|(?:减少|缩短|下降|降低)\d+(?:\.\d+)?(?:次|天|小时|%|笔|项)/;
const reason = /(?:由于|因(?:为)?|造成|导致|得益于|归因于|源于|缘于).{2,}|(?:原因|问题)是.{2,}/;
const alternate =
  /另有原因|无法归因|不能归因|无法排除|无法区分|同时(?:还|也)?(?:简化|调整|更换|改变|取消)|流程(?:同时|也)?简化|恰逢|不一定|其他因素|另有(?:流程|政策)调整/;
const tentativeNegation =
  /未曾|并未|并非|不曾|没有(?:正式|作出|决定|批准|验收|审核|通过|核验)|不予批准|拒绝(?:签发|批准|核准)|否认|仍未|不确定|不打算|不是|未作(?:出)?决定|未正式|未决定|未经(?:核实|证实|确认|核验|批准)|由此推测/;
const pending =
  /(?:待|等待|等候|等到|请求|请|提请|提交|报请|尚需|需由|希望).{0,12}(?:决定|批准|核准|签发|拍板)|决定(?:暂时|先)?(?:不|暂停|暂缓|放弃)|(?:不能|不得|尚未|未|禁止)(?:核准|签发|批准|决定)/;

function direct(source: LibrarySource, e: EvidenceView, now: number): Fact | undefined {
  const { record, originals } = source;
  const o = originals.get(e.origin);
  if (
    !o ||
    o.id !== e.origin ||
    o.source !== e.source ||
    o.version !== e.version ||
    o.domain !== record.domain ||
    o.when !== e.when ||
    !(Date.parse(o.when) <= now && Date.parse(o.collected) <= now) ||
    !e.id ||
    !o.origin ||
    !o.object ||
    e.start < 0 ||
    e.end <= e.start ||
    e.end > o.text.length ||
    o.text.slice(e.start, e.end) !== e.quote ||
    !e.value ||
    !e.quote.includes(e.value) ||
    !e.quote.includes(e.subject) ||
    !e.quote.includes(e.effective)
  )
    return;
  // A model label, a relayed message, or one's own outgoing copy is not an independent finding.
  if (
    !["workspace", "cli", "mcp", "mail"].includes(o.category) ||
    (o.category === "mail" && (!o.mail?.direct || o.mail.sentBySelf)) ||
    !["decision", "result", "fact", "correction", "change"].includes(e.type)
  )
    return;
  const text = clean(e.quote);
  if (!text || text.length > 260 || unsafe.test(e.quote) || generated.test(clean(o.title) + text)) return;
  // A literal substring can still drop the negation or question attached to the sentence.
  const left = o.text
    .slice(Math.max(0, e.start - 72), e.start)
    .split(/[。！？!?\n；;]/)
    .at(-1)!;
  const right = /[。！？!?；;]$/.test(text) ? "" : o.text.slice(e.end, e.end + 48).split(/[。；;\n]/)[0];
  const sentence = clean(left + e.quote + right);
  if (
    uncertain.test(sentence) ||
    uncertainReport.test(sentence) ||
    generated.test(sentence) ||
    tentativeNegation.test(sentence) ||
    (e.type === "decision" && pending.test(sentence)) ||
    /(?:未|不|无|没|并非)$/.test(clean(left))
  )
    return;
  return { original: o, evidence: e, when: Date.parse(e.when), text, ref: { record: record.id, ref: e.id } };
}

// The writer identifies each original separately. Join only the review unit,
// keeping the exact record key of each cited fact for storage and revocation.
function reviewUnits(sources: readonly LibrarySource[], now: number) {
  const units = new Map<string, Bundle>();
  for (const item of sources.flatMap((s) => bundle(s, now))) {
    const { family, record, facts } = item;
    const period = cycle(record.period);
    const id = key(family, period || record.id);
    const unit = units.get(id);
    if (!unit) units.set(id, { family, record: { ...record, id }, facts });
    else unit.facts.push(...facts);
  }
  for (const unit of units.values()) {
    unit.facts = [...new Map(unit.facts.map((f) => [key(f.ref), f])).values()].sort(byDate);
  }
  return [...units.values()];
}

function independent(a: Fact, b: Fact) {
  const left = a.original,
    right = b.original;
  return (
    left.id !== right.id &&
    left.origin !== right.origin &&
    (left.source !== right.source || left.object !== right.object) &&
    !(left.mail?.message && left.mail.message === right.mail?.message) &&
    clean(left.text) !== clean(right.text)
  );
}

function byDate(a: Fact, b: Fact) {
  return b.when - a.when || a.evidence.id.localeCompare(b.evidence.id);
}

function bundle(source: LibrarySource, now: number): Bundle[] {
  const { record, scope } = source;
  if (
    !scope.trim() ||
    !record.id ||
    !record.topic.trim() ||
    unsafe.test(record.group + record.topic + record.period)
  )
    return [];
  const family = key(scope, record.domain, clean(record.group), clean(record.topic));
  const facts = record.evidence.flatMap((e) => direct(source, e, now) ?? []).sort(byDate);
  return [{ record, family, facts }];
}

// Keep the operation and its object together. Repetition of “reviewed” or the project name
// alone can never establish a transferable procedure. Preserve qualifiers such as 抽样/逐笔.
const operation =
  /(?:逐笔|逐项|逐条|逐一|逐份|抽样|交叉|双人|分批|分别|提前)?(?:核对|对照|核验|校验|比对|复核|核查|复查|排查|检查|核销|对齐|统一|汇总|拆分|分列|单列|补齐|剔除|去重|校准|交叉验证|清点|登记|分组|归档|分离|匹配)/g;
const genericObject =
  /^(?:结果|工作|情况|事项|内容|报告|材料|信息|流程|方案|项目|通过|合格|确认|失败|结论|已通过|未通过|无误|一致|决定|申请|进度|数据|安排|问题|本次|本期)$/;
function steps(a: Pick<Fact, "text">, b: Pick<Fact, "text">) {
  const found = new Set<string>();
  for (const match of a.text.matchAll(operation)) {
    const start = match.index! + match[0].length;
    const target = a.text
      .slice(start)
      .split(/[,。;:!?、]|之后|以后|后再|再|并且|并|然后|完成后|后提交|后上报/)[0];
    if (
      target.length < 2 ||
      target.length > 26 ||
      genericObject.test(target) ||
      /(?:提交|上报|验收通过|生效|(?:今天|明天|下周)|\d)/.test(target)
    )
      continue;
    const step = match[0] + target;
    const index = b.text.indexOf(step);
    if (index < 0 || /(?:未|不|漏|没|无需|未能|没有|未做|跳过|避免|取消|放弃)$/.test(b.text.slice(0, index)))
      continue;
    if (/(?:未|不|无需|没有|取消|放弃)$/.test(a.text.slice(0, match.index))) continue;
    found.add(step);
  }
  return [...found].slice(0, 3).join("，");
}

function checkedEffect(result: Fact, step: string) {
  // "After A, B passed" establishes sequence only. A single case needs a
  // checked discrepancy tied directly to the operation to guide later work.
  return step.split("，").some((action) => {
    if (!action) return false;
    const start = result.text.indexOf(action);
    if (start < 0) return false;
    const before = result.text.slice(0, start);
    const after = result.text.slice(start + action.length);
    return (
      /^(?:过程中|时|中|直接|帮助|使得|发现|查出|识别|拦截)/.test(after) ||
      (/(?:由于|因为|得益于|归因于|通过)$/.test(before) && benefit.test(after))
    );
  });
}

function anchorFor(a: Fact, b: Fact, record: Group) {
  const labels = [
    record.group,
    record.period,
    "工作安排",
    "审核结果",
    "复核结果",
    "正式批准",
    "评审通过",
    "已通过",
    "工作计划",
    "会议纪要",
    "负责人",
    "本项目",
    "原决定",
    "本次事项",
    "项目组",
    "委员会",
  ].map(clean);
  // Neither a common approver nor an S1 attribute label establishes a shared business object.
  const people = [a.evidence.subject, b.evidence.subject, a.original.actor, b.original.actor].map(clean);
  const terms = [a.evidence.value, b.evidence.value, record.topic].map(clean);
  return terms
    .filter(
      (term) =>
        term.length >= 3 &&
        term.length <= 36 &&
        !labels.includes(term) &&
        (!people.includes(term) || term === clean(record.topic)) &&
        !genericObject.test(term) &&
        !/^[\d.\-年月日%]+$/.test(term) &&
        a.text.includes(term) &&
        b.text.includes(term)
    )
    .sort((x, y) => y.length - x.length)[0];
}

function incompatible(a: Fact, b: Fact) {
  for (const marker of [
    /第[零一二三四五六七八九十\d]+(?:期|批|组|版|季度)/g,
    /(?:20\d{2}年)?[一二三四\d]季度/g,
    /(?:20\d{2}年)?\d{1,2}月(?!度)/g,
    /(?:批次|单号|项目编号|合同编号)[:#]?[a-z0-9-]+/g,
  ]) {
    const left = a.text.match(marker),
      right = b.text.match(marker);
    if (left && right && !left.some((v) => right.includes(v))) return true;
  }
  return false;
}

function superseded(facts: Fact[], decision: Fact, result: Fact, anchor: string) {
  return facts.some(
    (f) =>
      f.when >= decision.when &&
      (retracted.test(f.text) || f.evidence.type === "correction") &&
      (f.text.includes(anchor) ||
        /(?:原|上述|该|前述|此前)(?:结论|决定|结果|批示|方案|做法|记录)/.test(f.text)) &&
      (f.when >= result.when || /(?:决定|批示|方案|做法|取消|停止|撤回|废止)/.test(f.text))
  );
}

function casesFor(bundle: Bundle) {
  const { facts, record } = bundle;
  const decisions = facts.filter(
    (f) =>
      f.evidence.type === "decision" &&
      decided.test(f.text) &&
      !retracted.test(f.text) &&
      !receipt.test(f.text)
  );
  const byDecision = new Map<string, Lesson>();
  for (const result of facts) {
    if (
      !["result", "fact"].includes(result.evidence.type) ||
      retracted.test(result.text) ||
      receipt.test(result.text)
    )
      continue;
    const failed = adverse.test(result.text);
    const checked = gate.test(result.text) && benefit.test(result.text);
    if (!failed && !accepted.test(result.text) && !checked) continue;
    const matches = decisions.flatMap((decision) => {
      if (decision.when > result.when || !independent(decision, result) || incompatible(decision, result))
        return [];
      const step = steps(decision, result);
      const anchor = anchorFor(decision, result, record) || step.split("，")[0];
      if (!anchor || (!step && !reason.test(result.text)) || superseded(facts, decision, result, anchor))
        return [];
      return [{ decision, step, anchor }];
    });
    const matching = matches.some((m) => m.step) ? matches.filter((m) => m.step) : matches;
    // A reused noun does not identify which of two conflicting decisions produced the result.
    if (!matching.length || new Set(matching.map((m) => m.decision.text)).size > 1) continue;
    const { decision, step, anchor } = matching[0];
    const id = key(decision.original.source, decision.original.object);
    const prior = byDecision.get(id);
    if (prior && (prior.failed || !failed)) continue;
    byDecision.set(id, {
      bundle,
      decision,
      result,
      anchor,
      step,
      failed,
      verified: checked && !failed && checkedEffect(result, step) && !alternate.test(result.text),
    });
  }
  return [...byDecision.values()];
}

function refs(...facts: Fact[]): LibraryReference[] {
  return [...new Map(facts.map((f) => [key(f.ref), f.ref])).values()];
}

function part(slot: string, kind: string, text: string, ...facts: Fact[]) {
  return { key: key(slot, kind), text, refs: refs(...facts) };
}

function caseDraft(lesson: Lesson): LibraryDraft {
  const {
    bundle: { family, record },
    decision,
    result,
    failed,
    step,
    anchor,
  } = lesson;
  const slot = key("case", family, record.id, decision.original.source, decision.original.object);
  const context = [record.group, record.period, record.topic].filter(Boolean).map(inline).join(" · ");
  const title = line([record.period, record.topic, "复盘"].filter(Boolean).join(" · ")).slice(0, 200);
  const lessonText = failed
    ? "本期出现了上述问题，类似情形可对照原始退回或复核意见，不能直接套用这次结论。"
    : alternate.test(result.text)
      ? "同期还有其他变化，现有记录无法分清各项改变对结果的影响。"
      : "结果来自本次记录，单凭先后顺序无法判断这项做法的独立效果。";
  return {
    role: "case",
    slot,
    title,
    priority: failed ? 83 : 75,
    parts: [
      part(
        slot,
        "decision",
        "**当时的决定** " + context + "。原文写道「" + inline(decision.evidence.quote) + "」",
        decision
      ),
      part(slot, "outcome", "**实际结果** 「" + inline(result.evidence.quote) + "」", result),
      part(slot, "scope", "**复盘要点** " + inline(step || anchor) + "。" + lessonText, decision, result),
    ],
  };
}

function cycle(s: string) {
  return clean(s)
    .replace(
      /年第?([一二三四1234])季(?:度)?/g,
      (_, q: string) => "q" + (Number(q) || "一二三四".indexOf(q) + 1)
    )
    .replace(/年0?(\d{1,2})月/g, "-$1");
}

function distinct(a: Lesson, b: Lesson) {
  const left = a.bundle.record,
    right = b.bundle.record;
  if (left.id === right.id || !left.period || !right.period || cycle(left.period) === cycle(right.period))
    return false;
  return (
    independent(a.decision, b.decision) &&
    independent(a.result, b.result) &&
    independent(a.decision, b.result) &&
    independent(a.result, b.decision)
  );
}

function stopRule(lesson: Lesson, peers: Bundle[]) {
  const { anchor, step, bundle } = lesson;
  return peers.some(
    (peer) =>
      peer.family === bundle.family &&
      peer.facts.some((f) => {
        const relevant = f.text.includes(anchor) || step.split("，").some((s) => f.text.includes(s));
        if (!relevant) return false;
        if (adverse.test(f.text) || alternate.test(f.text)) return true;
        return f.when >= lesson.decision.when && (retracted.test(f.text) || f.evidence.type === "correction");
      })
  );
}

interface Challenge {
  family: string;
  text: string;
  when: number;
  correction: boolean;
}

function previousChallenges(ctx: LibraryContext) {
  const result: Challenge[] = [];
  for (const {
    source: { scope, record },
    e,
    time,
  } of libraryClaims(ctx.history ?? [], ctx.now)) {
    const text = clean(e.quote);
    if (
      !["decision", "result", "fact", "change", "correction"].includes(e.type) ||
      /^(?:chat|capture|sent|calendar):/.test(e.source) ||
      uncertain.test(text) ||
      uncertainReport.test(text) ||
      tentativeNegation.test(text) ||
      generated.test(text + clean(e.title)) ||
      unsafe.test(text)
    )
      continue;
    const family = key(scope, record.domain, clean(record.group), clean(record.topic));
    result.push({ family, text, when: time, correction: e.type === "correction" });
  }
  return result;
}

function challengesStep(test: Challenge, step: string, anchor: string, since: number) {
  const related =
    (anchor && test.text.includes(anchor)) || step.split("，").some((s) => s && test.text.includes(s));
  return (
    related &&
    (adverse.test(test.text) ||
      alternate.test(test.text) ||
      (test.when >= since && (test.correction || retracted.test(test.text))))
  );
}

function methodDraft(examples: Lesson[], peers: Bundle[], history: Challenge[]): LibraryDraft | undefined {
  const first = examples[0];
  if (
    !first ||
    examples.some(
      (item) =>
        stopRule(item, peers) ||
        history.some(
          (h) =>
            h.family === item.bundle.family && challengesStep(h, item.step, item.anchor, item.decision.when)
        )
    )
  )
    return;
  const verified = examples.find((v) => v.verified);
  const second = examples.find((v) => distinct(first, v));
  if (!verified && !second) return;
  const samples = verified ? [verified] : [first, second!];
  const {
    bundle: { family, record },
    step,
  } = samples[0];
  const slot = key("playbook", family, step);
  const facts = samples.flatMap((v) => [v.decision, v.result]);
  const title = line(record.topic + " · " + step).slice(0, 200);
  const context = [record.group, record.topic].filter(Boolean).map(inline).join(" · ");
  return {
    role: "playbook",
    slot,
    title,
    priority: 84,
    parts: [
      part(
        slot,
        "when",
        "**适用范围** " + context + "。仅在处理对象和核验口径与下列记录一致时参考。",
        ...facts
      ),
      part(slot, "step", "**做法** " + inline(step) + "。", ...facts),
      ...samples.map((v) =>
        part(
          slot,
          "proof:" + v.bundle.record.id,
          "**核验记录** " +
            (v.bundle.record.period ? inline(v.bundle.record.period) + " · " : "") +
            "「" +
            inline(v.result.evidence.quote) +
            "」",
          v.decision,
          v.result
        )
      ),
      part(
        slot,
        "limits",
        "**使用边界** 制度、对象或口径变化后需要重新核实。历史结果不能保证本次成效。",
        ...facts
      ),
    ],
  };
}

/** Materialize lessons from current S1 groups only. Recomputing the set drops unsupported
 * methods when a source disappears, a correction arrives or a counterexample appears. */
export function lessonDrafts(sources: readonly LibrarySource[], context: LibraryContext): LibraryDraft[] {
  const all = reviewUnits(sources, context.now);
  const history = previousChallenges(context);
  const cases = all.flatMap(casesFor).sort((a, b) => byDate(a.result, b.result));
  const methods = new Map<string, Lesson[]>();
  const drafts = new Map<string, LibraryDraft>();
  for (const item of cases) {
    const draft = caseDraft(item);
    drafts.set(draft.slot, draft);
    if (item.failed || !item.step || alternate.test(item.result.text)) continue;
    const id = key(item.bundle.family, item.step);
    const group = methods.get(id) ?? [];
    group.push(item);
    methods.set(id, group);
  }
  for (const group of methods.values()) {
    const draft = methodDraft(group, all, history);
    if (draft) drafts.set(draft.slot, draft);
  }
  return [...drafts.values()].sort((a, b) => b.priority - a.priority || a.slot.localeCompare(b.slot));
}

/** A newer disproof can suspend a learned practice even when its source files
 * have left the reader window. Never infer a practice or a historical outcome
 * from the excerpt index alone. The underlying case stays available. */
export function lessonRetirements(sources: readonly LibrarySource[], ctx: LibraryContext) {
  const fresh = sources
    .flatMap((s) => bundle(s, ctx.now))
    .flatMap((b) =>
      b.facts.map((f) => ({
        family: b.family,
        when: f.when,
        text: f.text,
        correction: f.evidence.type === "correction",
      }))
    )
    .filter(
      (test) =>
        test.correction || adverse.test(test.text) || alternate.test(test.text) || retracted.test(test.text)
    );
  const retired = new Set<string>();
  if (!fresh.length) return retired;
  const families = new Set(fresh.map((f) => f.family));
  const records = new Map<
    string,
    { id: string; family: string; decisions: EvidenceView[]; results: EvidenceView[] }
  >();
  for (const {
    source: { scope, record },
    e,
  } of libraryClaims(ctx.history ?? [], ctx.now)) {
    const family = key(scope, record.domain, clean(record.group), clean(record.topic));
    if (!families.has(family)) continue;
    const id = key(family, cycle(record.period) || record.id);
    const entry = records.get(id) ?? { id, family, decisions: [], results: [] };
    if (e.type === "decision" && decided.test(e.quote)) entry.decisions.push(e);
    else if (e.type === "result" || (e.type === "fact" && gate.test(e.quote))) entry.results.push(e);
    records.set(id, entry);
  }
  const revoked = new Map<string, string>();
  for (const { family, decisions, results } of records.values()) {
    for (const d of decisions)
      for (const r of results) {
        const operation = steps({ text: clean(d.quote) }, { text: clean(r.quote) });
        if (!operation) continue;
        const term = clean(d.value);
        const anchor = term.length >= 3 && r.quote.includes(d.value) && !genericObject.test(term) ? term : "";
        if (
          !fresh.some((f) => f.family === family && challengesStep(f, operation, anchor, Date.parse(d.when)))
        )
          continue;
        const slot = key("playbook", family, operation);
        revoked.set(slot, family);
      }
  }
  for (const [slot, family] of revoked) {
    for (const type of ["when", "step", "limits"]) retired.add(key(slot, type));
    for (const record of records.values())
      if (record.family === family) retired.add(key(slot, "proof:" + record.id));
  }
  return retired;
}
