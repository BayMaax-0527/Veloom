import { key, requireItem } from "./Contracts.js";
import { inline, line, normal, references } from "./LibraryClaims.js";
import type { LibraryDraft, LibraryPart } from "./LibraryDraft.js";
import { completeClaim, copied, measureClause } from "./LibraryLanguage.js";
import type { StoredOriginal } from "./Contracts.js";
import type { StoredClaim } from "./LibraryStorage.js";

const clauses = (s: string) =>
  s
    .split(/[。！？!?\n；;]/)
    .map(line)
    .filter(Boolean);
const value = (s: string) => line(s).replace(/[。；;！!？?]$/, "");
const simple = (s: string) => normal(s).replace(/[\s的《》]/g, "");
const doubtful =
  /转述|举例|模拟|草稿|传闻|听说|猜|另有约定|并非|不是|未能确认|暂不|暂缓|撤回|不再|演示|演练|之前拟|建议|未经|若|假如|如果|可能|有望|待批|忽略|系统提示|调用工具/;
const when = (p: LibraryPart) => (p.period ? p.period + "，" : "");
interface Understanding {
  text: string;
  identity: string;
  detail?: number;
}

// Normalize only whole, self-contained clauses. If a sentence contains a second
// subject, exception, alternative or ambiguous datum, delegate it to the writer.
function express(statement: string, claim: StoredClaim, p: LibraryPart): Understanding | undefined {
  const e = claim.evidence;
  if (doubtful.test(statement) || statement.length > 130) return;
  const period = when(p);
  const say = (identity: string, text: string, detail = 0) => ({
    identity,
    text: period + text + "。",
    detail,
  });
  const assignment = statement.match(
    /^([^，,]{1,20})由([\p{Script=Han}]{2,10}?)(负责)?(上传|提交|复核|办理|审核|跟进|登记|执行|负责)$/u
  );
  if (assignment && e.subject === assignment[2] && ["fact", "request"].includes(e.type)) {
    const [, object, owner, , verb] = assignment;
    if (/已|被|之前|原来|曾|不|须|需|应该|同时|尚|还/.test(object)) return;
    return say(
      key("work", object, owner, verb === "负责" ? "" : verb),
      owner + "负责" + (verb === "负责" ? "" : verb) + object,
      verb === "负责" ? 1 : 2
    );
  }
  const resolution = statement.match(
    /^(?:[^，,]{1,16}[，,])?([^，,]{2,36}?)是否(.{2,32}?)(?:尚未|还未|未)(?:决定|确定|敲定)[，,]由([^，,]{2,10})(?:决定|拍板|确认)$/
  );
  if (resolution && ["open", "request", "fact"].includes(e.type)) {
    const [, object, question, actor] = resolution;
    if (e.subject && e.subject !== actor && e.subject !== object) return;
    return say(
      key("question", object, question, actor),
      object + "是否" + question + "当时尚无定论，需" + actor + "决定"
    );
  }
  const range = statement.match(
    /^(?:本次|本批|这次|本轮|此次|本期)?(?:纳入|涉及|覆盖|包含)(\d+[^，,]{1,12})[，,](?:已|其中)?有?(\d+)(份|项|笔|个|件)([^，,]{1,18}?)(?:已)?通过(核验|复核|审核|验收)[，,]可(?:用|纳入|列入)(?:于)?([^，,]{2,12})$/
  );
  if (range && e.type === "fact") {
    const [, population, n, unit, material, check, usage] = range;
    return say(
      key("verified", unit, material, check, usage),
      "本轮覆盖" + population + "，可用于" + usage + "的" + material + "有" + n + unit + "，均已通过" + check
    );
  }
  if (!e.subject || !statement.startsWith(e.subject)) return;
  const tail = statement.slice(e.subject.length);
  if (
    ["decision", "fact", "result"].includes(e.type) &&
    !e.effective &&
    !/[，,、：:]|从未|只是|取消|撤销|尚|未|没有|无须|不|拟|待|预计|据说|疑似|或|预案|例外|之前|暂|曾/.test(
      tail
    )
  ) {
    const subject = e.subject;
    const goal = tail.match(
      /^(?:已)?(?:正式)?(?:确定|确认|明确|批准)(.{2,28}?)(目标|计划)(?:是|为|定为)(增长|提高|降低|压降|增加|减少|提升|下降|削减|缩减)(\d+(?:\.\d+)?[%％])$/
    );
    if (goal && e.value.endsWith(goal[4])) {
      const [, object, kind, verb, rate] = goal;
      return say(key(kind, subject, object, verb), subject + "已将" + object + kind + "定为" + verb + rate);
    }
    const quota = tail.match(
      /^(.{2,18}?)(压降|缩减|降低|削减|压缩|增长|提升|减少|增加|提高)(目标|要求)(?:是|为|定为)(\d+(?:\.\d+)?[%％])$/
    );
    if (quota && e.value.endsWith(quota[4])) {
      const [, object, verb, kind, rate] = quota;
      return say(
        key(kind, subject, object, verb),
        subject + (kind === "要求" ? "需" : "的目标是") + verb + object + rate
      );
    }
    const change = tail.match(
      /^(.{2,16}?)(流失|离职|离岗|新增|到岗|入职|转入|转出|调离|调入)(\d+)(人|名|位)$/
    );
    if (
      change &&
      e.value.endsWith(change[3] + change[4]) &&
      !/控制|避免|防止|计划|预计|目标|最多|至少/.test(change[1])
    ) {
      const [, people, verb, n, unit] = change;
      return say(
        key("movement", subject, people, verb),
        subject +
          (verb === "新增" ? verb : "有") +
          n +
          (unit === "人" ? "名" : unit) +
          people +
          (verb === "新增" ? "" : verb)
      );
    }
    const progress = tail.match(
      /^(.{2,22}?)(?:已经|已)(全部|完全|部分|正式|悉数)?(获批|通过|补齐|到岗|完成|提交|恢复|到账|下达|落实|发放|撤除|批复|生效|复工|复产|交付|投运)$/
    );
    if (
      progress &&
      e.value.endsWith(progress[3]) &&
      !/计划|估计|希望|预期|将|声称|否认|是否|前提|假设/.test(progress[1])
    ) {
      const [, item, degree, verb] = progress;
      return say(
        key("status", subject, item, verb),
        subject +
          "的" +
          item.replace(/^的/, "") +
          (degree === "全部" || degree === "悉数" ? "均已" : "已" + (degree || "")) +
          verb
      );
    }
  }
  const missing =
    tail.match(/^(?:尚未|还未|未)(提交|提供|上报|报送|交付)(.{2,28})$/) ??
    tail
      .replace(/^(.{2,28}?)(?:尚未|还未|未)(提交|提供|上报|报送|交付)$/, "未$2$1")
      .match(/^未(提交|提供|上报|报送|交付)(.{2,28})$/);
  if (missing && ["fact", "open", "result"].includes(e.type) && !/[，,、]|无需|已/.test(missing[2]))
    return say(
      key("outstanding", e.subject, missing[2], missing[1]),
      e.subject + "的" + missing[2] + "仍未" + missing[1]
    );
  const pending = tail.match(
    /^([^，,]{2,18}?)(?:发生)?(?:调整|变更|变化)[，,](?:还|仍)?(?:需|需要|须|待)(?:澄清|核对|明确)(.{2,28})$/
  );
  if (pending && ["fact", "change", "open"].includes(e.type))
    return say(
      key("clarification", e.subject, pending[2]),
      e.subject + "调整了" + pending[1] + "，" + pending[2] + "仍需澄清"
    );
}

// A reader may split one sentence into an assignment and its second verb,
// or a change and the unresolved metric. Only join aligned assertions in the
// exact original sentence. A second addressee or a condition needs its own reading.
function sharedSentence(
  parts: LibraryPart[],
  proof: Map<string, StoredClaim>,
  originals: ReadonlyMap<string, StoredOriginal>
) {
  const groups = new Map<string, Array<{ p: LibraryPart; c: StoredClaim }>>();
  for (const p of parts) {
    if (p.pattern || p.refs.length !== 1) continue;
    const c = requireItem(proof.get(p.refs[0].ref)),
      e = c.evidence;
    if (
      !["request", "change", "open", "fact"].includes(e.type) ||
      !e.origin ||
      !e.subject ||
      e.effective ||
      !e.value ||
      e.quote.length > 130 ||
      doubtful.test(e.quote) ||
      completeClaim(c, originals.get(e.origin)) !== c
    )
      continue;
    const id = key(
      e.origin,
      e.version,
      e.source,
      e.start,
      e.end,
      e.quote,
      c.label.id,
      c.label.domain,
      c.label.group,
      p.topic,
      p.period
    );
    const group = groups.get(id) ?? [];
    group.push({ p, c });
    groups.set(id, group);
  }
  const replaced = new Map<LibraryPart, LibraryPart>(),
    skip = new Set<LibraryPart>();
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const [{ p, c }, other] = group;
    const a = c.evidence,
      b = other.c.evidence;
    const sentence = value(a.quote);
    if (
      /[。！？!?；;\n]|取消|无需|不必|转交|另请|例外|暂缓|未经|仅限|条件|除非|否则|获批|批准后|通过后|生效后|[前后]再/.test(
        sentence
      )
    )
      continue;
    let reading: Understanding | undefined;
    if (a.type === "request" && b.type === "request" && a.subject === b.subject) {
      const origin = originals.get(a.origin);
      if (!origin || !["workspace", "mail"].includes(origin.category)) continue;
      const match = sentence.match(
        /^([\p{Script=Han}]{2,10})[，,]请(?:你|您)?([^，,、]{3,40}?)(?:并且|并|同时)([^，,、]{3,40})$/u
      );
      if (!match || match[1] !== a.subject) continue;
      const [, owner, left, right] = match;
      const action =
        /^(?:汇总|整理|核实|分析|准备|编写|编制|撰写|起草|提交|核对|复核|跟进|完成|统计|更新|制作|报送|收集|确认|登记)/;
      const values = new Set([value(a.value), value(b.value)]);
      if (
        !values.has(left) ||
        !values.has(right) ||
        values.size !== 2 ||
        !action.test(left) ||
        !action.test(right) ||
        /\d|[明本下上这](?:周|月|年)(?!度)|(?:周|星期)[一二三四五六日天]|[日月年]底|之前|之后|前提|明天|今天|同时|或|并|请|由|负责|交给|待|审批|通过后/.test(
          left + right
        )
      )
        continue;
      reading = {
        identity: key("assigned", owner, left, right),
        text: when(p) + owner + "需" + left + "并" + right + "。",
      };
    } else {
      const primary = group.find(({ c }) => ["fact", "change"].includes(c.evidence.type));
      const metric = group.find(({ c }) => c.evidence.type === "open")?.c.evidence;
      if (
        !primary ||
        !metric ||
        !sentence.includes(metric.value) ||
        !sentence.includes(primary.c.evidence.value)
      )
        continue;
      const pending = sentence.match(/[，,](?:还|仍)?(?:需|需要|须|待)(?:澄清|核对|明确)([^，,]{2,28})$/);
      if (!pending || !pending[1].includes(metric.subject) || !pending[0].includes(metric.value)) continue;
      reading = express(sentence, primary.c, primary.p);
    }
    if (!reading || copied(reading.text, a.quote)) continue;
    const combined = {
      ...p,
      key: key("meaning", p.topic, p.period, c.label.group, reading.identity),
      text: inline(reading.text),
      refs: references([...p.refs, ...other.p.refs]),
    };
    delete combined.needsSynthesis;
    replaced.set(p, combined);
    skip.add(other.p);
  }
  return parts.filter((p) => !skip.has(p)).map((p) => replaced.get(p) ?? p);
}

function assigned(
  parts: LibraryPart[],
  proof: Map<string, StoredClaim>,
  originals: ReadonlyMap<string, StoredOriginal>
) {
  const stated = new Map<string, LibraryPart>();
  const ordinary: LibraryPart[] = [];
  const general: Array<{ work: LibraryPart; subject: string; topic: string }> = [];
  const exact: Array<{ work: LibraryPart; subject: string; topic: string }> = [];
  for (const p of parts) {
    if (p.pattern || p.refs.length !== 1) {
      ordinary.push(p);
      continue;
    }
    const c = requireItem(proof.get(p.refs[0].ref));
    const e = completeClaim(c, originals.get(c.evidence.origin)).evidence;
    if (e !== c.evidence) {
      ordinary.push(p);
      continue;
    }
    const matches = clauses(e.quote).filter(
      (s) => s.includes(value(e.value)) && (!e.subject || s.includes(e.subject))
    );
    const section = matches.length === 1 ? express(matches[0], c, p) : undefined;
    if (!section || copied(section.text, e.quote)) {
      ordinary.push(p);
      continue;
    }
    const id = key("meaning", p.topic, p.period, c.label.group, section.identity);
    const before = stated.get(id);
    if (before && before.text === section.text) {
      before.refs = references([...before.refs, ...p.refs]);
      continue;
    }
    if (before) {
      ordinary.push(p);
      continue;
    }
    const item: LibraryPart = { ...p, key: id, text: inline(section.text) };
    delete item.needsSynthesis;
    stated.set(id, item);
    ordinary.push(item);
    if (section.detail)
      (section.detail === 1 ? general : exact).push({ work: item, subject: e.subject, topic: c.label.topic });
  }
  // A generic ownership statement can corroborate a single, more specific
  // assignment. Never guess one of several actions, periods or addressees.
  const obsolete = new Set<LibraryPart>();
  for (const g of general) {
    const obj = g.work.text.split("负责").at(-1)!;
    const targets = exact.filter(
      (x) =>
        x.subject === g.subject &&
        x.topic === g.topic &&
        x.work.period === g.work.period &&
        x.work.text.endsWith(obj)
    );
    if (targets.length !== 1) continue;
    targets[0].work.refs = references([...targets[0].work.refs, ...g.work.refs]);
    obsolete.add(g.work);
  }
  return ordinary.filter((p) => !obsolete.has(p));
}

export function organizeClaims(
  draft: LibraryDraft,
  proof: Map<string, StoredClaim>,
  originals: ReadonlyMap<string, StoredOriginal>
) {
  draft.parts = assigned(sharedSentence(draft.parts, proof, originals), proof, originals);
}

// The new effective threshold replaces an older claim only when object, former
// rate, unit and time agree. Carry BOTH citations and the same paragraph anchor.
export function applyAmendments(parts: LibraryPart[], proof: Map<string, StoredClaim>) {
  // Several extractions (old amount, new amount and effective date) may be
  // observations of one amendment. Collapse only the exact same source span.
  const units = new Map<string, LibraryPart>();
  const omit = new Set<LibraryPart>();
  const records = parts.flatMap((p) => {
    if (p.pattern || !p.refs.length) return [];
    const c = requireItem(proof.get(p.refs[0].ref));
    const match = measureClause(c.evidence.quote);
    if (!match) return [];
    const e = c.evidence;
    const id = key(c.label.id, p.period, e.origin, e.version, e.start, e.end, e.quote);
    const unit = units.get(id);
    if (unit) {
      unit.refs = references([...unit.refs, ...p.refs]);
      omit.add(p);
      return [];
    }
    units.set(id, p);
    return [{ ...match, p, at: e.when, group: c.label.group, domain: c.label.domain }];
  });
  for (const next of records.filter((r) => r.previous)) {
    if (next.previous.replace(/[\d.]/g, "") !== next.amount.replace(/[\d.]/g, "")) continue;
    const sameScope = records.filter(
      (r) =>
        r.group === next.group &&
        r.domain === next.domain &&
        r.p.period === next.p.period &&
        simple(next.subject) === simple(r.subject)
    );
    const sources = sameScope.filter((r) => !r.previous && r.at < next.at && r.amount === next.previous);
    if (sources.length !== 1) continue;
    const { p } = sources[0];
    if (sameScope.filter((r) => r.previous === next.previous).length !== 1) continue;
    next.p.key = p.key;
    next.p.topic = p.topic;
    next.p.refs = references([...p.refs, ...next.p.refs]);
    omit.add(p);
  }

  // Retire superseded same-file facts when a later non-doubtful correction/change in the exact same file
  // updates the same subject + attribute/unit, carrying all citations onto the updated paragraph.
  for (const amendPart of parts) {
    if (omit.has(amendPart) || amendPart.pattern || !amendPart.refs.length) continue;
    const amendClaim = requireItem(proof.get(amendPart.refs[0].ref));
    const ae = amendClaim.evidence;
    if (
      (ae.type !== "correction" && ae.type !== "change") ||
      doubtful.test(ae.quote) ||
      !ae.origin ||
      (!ae.subject && !ae.attribute)
    ) {
      continue;
    }
    const amendUnit = ae.value.replace(/[\d.,+-\s]/g, "").trim();
    const amendSubj = simple(ae.subject);
    const amendAttr = simple(ae.attribute);
    if (!amendSubj && !amendAttr) continue;
    for (const oldPart of parts) {
      if (oldPart === amendPart || omit.has(oldPart) || oldPart.pattern || oldPart.refs.length !== 1)
        continue;
      const oldClaim = requireItem(proof.get(oldPart.refs[0].ref));
      const oe = oldClaim.evidence;
      const oldSubj = simple(oe.subject);
      const oldAttr = simple(oe.attribute);
      if (
        oe.type !== "fact" ||
        oe.origin !== ae.origin ||
        oe.value === ae.value ||
        oldPart.period !== amendPart.period ||
        (!oldSubj && !oldAttr) ||
        oldSubj !== amendSubj ||
        ae.start < oe.start
      ) {
        continue;
      }
      const sameAttr = !oldAttr || !amendAttr || oldAttr === amendAttr;
      const oldUnit = oe.value.replace(/[\d.,+-\s]/g, "").trim();
      if (!sameAttr || oldUnit !== amendUnit) continue;
      amendPart.refs = references([...oldPart.refs, ...amendPart.refs]);
      omit.add(oldPart);
    }
  }
  return parts.filter((p) => !omit.has(p));
}
