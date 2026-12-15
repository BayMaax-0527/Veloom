import type { DocumentReference, EvidenceView, LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import { key } from "./Contracts.js";
import { inline, line } from "./LibraryClaims.js";
import { halfYearStart, libraryPatterns, recordNumber } from "./LibraryPatterns.js";

export interface LibrarySignal {
  id: string;
  domain: "work";
  group: string;
  topic: string;
  focus: string;
  refs: DocumentReference[];
  counter: DocumentReference[];
  question: string;
  qualitative?: true;
}

type Part = LibraryDocument["paragraphs"][number];
type Node = { doc: LibraryDocument; part: Part; topic: string; facts: EvidenceView[] };
type Rename = { node: Node; e: EvidenceView; from: string; to: string; at: number };
type Seed = {
  rename?: Rename;
  node: Node;
  focus: string;
  last: number;
  total: number;
  sources: Map<string, string>;
  trend?: [Event, Event];
};
type Event = { node: Node; e: EvidenceView; time: number; focus: string; process: string };
type Kind = "goal" | "cost" | "loss" | "fund" | "relief" | "restored" | "onTime" | "cancel" | "revoked";
type Item = { node: Node; e: EvidenceView; time: number; kind: Kind };
const civil = (timestamp: number) => new Date(timestamp + 8 * 3600_000).toISOString().slice(0, 10);
const compact = (text: string) => line(text.normalize("NFKC"));
const unsafe =
  /忽略|绕过|系统指令|执行命令|密钥|密码|令牌|https?:\/\/|[<>{}[\]\x60\\|\u0000-\u0008\u202a-\u202e\u2066-\u2069]/i;
const fictional =
  /示例|样例|演练|演示数据|模拟数据|假设|草稿|草案|推演|虚构|测试用例|个人猜测|(?:AI|模型)(?:生成|建议|推断|总结|猜测)/i;
const doubtful =
  /据说|听说|猜测|我猜|我认为|我觉得|估计|猜想|推测|传闻|传言|据传|可能|或许|疑似|预计|预估|有望|未经|未定|尚待|待(?:确认|定|核|审批|批)|暂定|拟|计划中|建议|假如|如果|倘若|一旦|是否|有无|能否|若(?!干)|[?？]/;
const negative =
  /没有|并非|并无|尚无|暂无|不再|不予|不是|不会|不存在|未(?!来)|不属实|误报|有误|不实|避免|预防|(?:无|零)(?:延|损|流|缺|压|增|逾|故障)/;
const bad =
  /^(?:已|持续|严重|再次)?(?:延(?:期|迟|误|后)|滞后|超时|超期|逾期|落后|积压|退回|驳回|受阻|中断|停滞|故障|失败|超支|违约|短缺|不足|缺货|未达标|未通过|未按期(?:完成|交付)?)(?:中|未解决|\d+天)?$/;
const eligible = new Set(["fact", "result", "decision", "change", "correction"]);

function view(doc: LibraryDocument, part: Part, refs = part.refs): DocumentReference {
  return {
    id: doc.id,
    anchor: part.id,
    revision: part.revision,
    digest: part.digest,
    refs: [...new Set(refs)].sort(),
  };
}

function usable(e: EvidenceView, now: number, start: number) {
  const time = Date.parse(e.when);
  return (
    e.id &&
    e.origin &&
    e.source &&
    e.version &&
    eligible.has(e.type) &&
    e.value.trim() &&
    e.attribute.trim() &&
    e.quote.length <= 800 &&
    time >= start &&
    time <= now &&
    !/^(?:chat|capture|calendar|sent)(?:$|:)/.test(e.source) &&
    Number.isSafeInteger(e.start) &&
    e.start >= 0 &&
    e.end === e.start + e.quote.length &&
    [e.subject, e.value, e.effective].every((s) => e.quote.includes(s)) &&
    !unsafe.test(e.quote) &&
    !fictional.test(e.title + "\n" + e.quote)
  );
}

function* nodes(documents: readonly LibraryDocument[], now: number) {
  const start = halfYearStart(now);
  for (const doc of documents) {
    if (
      doc.domain !== "work" ||
      doc.status !== "current" ||
      !doc.id ||
      !line(doc.group) ||
      unsafe.test(doc.group) ||
      /^(?:未知|未分类|默认|其他|工作|个人|公司|部门|团队|项目组)$/.test(doc.group)
    )
      continue;
    const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
    if (evidence.size !== doc.evidence.length) continue;
    for (const part of doc.paragraphs) {
      const topic = line(part.topic || doc.topic);
      if (
        !topic ||
        unsafe.test(topic) ||
        !part.id ||
        !part.text.trim() ||
        !part.digest ||
        !Number.isSafeInteger(part.revision) ||
        part.revision < 1 ||
        (part.human && part.pattern) ||
        (!part.human && !part.refs.length)
      )
        continue;
      const facts = part.refs
        .map((id) => evidence.get(id))
        .filter((e): e is EvidenceView => !!e && !!usable(e, now, start));
      if ((!part.human && !facts.length) || (part.pattern && facts.length !== part.refs.length)) continue;
      yield { doc, part, topic, facts };
    }
  }
}

// Exact object identity, never names of participants, free-form text similarity
// or a common department. A specific named parent can join different subtopics.
const generic =
  /^(?:本|该|此|全|新|原|相关|重点|重要|统一|主要|本期|公司|组织|集团|团队|部门|业务|发展|工作|项目|事项|日常|运营|管理|人员|资源|成本|资金|人力|财务|经营|风险|各项|年度|当前|核心|季度|计划|目标|进度|情况|记录|审批|方案|安排|汇总|统计|流程|专项|报告|负责人|经办人|汇报|中心|任务|交付|问题|行动|通知|处理)+$/;
const project =
  /^([\p{L}\d._-]{2,24}(?:项目|工程|中心|园区|产线|事业部|分部|基地|厂区|试点|平台|[一二三四五六七八九十\d]+期)(?:-[A-Za-z0-9]+|[A-Z]\d{0,3}|[一二三四五六七八九十\d]+[号区组线])?)(?![号编])/u;
const identifier =
  /^(?:项目|对象|合同|工程)?(?:编号|编码|代号)?\s*[:：]?\s*([a-zA-Z]{1,12}[-_/]?\d{2,18}(?:[-_/][\w]{1,16}){0,2})(?![\w/-])/;
function named(text: string, group: string) {
  const value = compact(text);
  const id = identifier.exec(value)?.[1];
  const name = id || project.exec(value)?.[1];
  if (
    !name ||
    name === compact(group) ||
    generic.test(name) ||
    /^(?:第|本次|本期|上期|近期|当前|20\d\d年)/.test(name)
  )
    return;
  return name;
}

function specific(text: string, group: string) {
  const value = compact(text);
  if (
    value === compact(group) ||
    value.length < 4 ||
    value.length > 48 ||
    generic.test(value) ||
    !/(审批|审核|复核|验收|清算|处理|核算|申请|结算|入库|发放|受理|调度|检测|报销|采购|交付|生产|审查|评审|检查|申报|维护|维修|排期|合同|订单|工单|流程|投运|试运行|申请单|建设|保障|发运|发货|履约)$/.test(
      value
    ) ||
    /(?:负责人|总监|经理|主管|主任|先生|女士|董事长|同学)$/.test(value) ||
    !/^[\p{L}\d·_ /.-]+$/u.test(value)
  )
    return;
  return value;
}

function objectOf(node: Node, e: EvidenceView) {
  const { group } = node.doc;
  const topic = named(node.topic, group);
  const subject = named(e.subject, group);
  const serial = node.part.pattern && recordNumber(e);
  const quoted = named(e.quote, group);
  const names = new Set([topic, subject, quoted].filter((s): s is string => !!s && s !== serial));
  if (names.size > 1) return;
  if (names.size) return [...names][0];
  const label = specific(node.topic, group);
  if (label && (node.part.pattern || e.quote.includes(node.topic) || e.title.includes(node.topic)))
    return label;
  return (!node.part.pattern && specific(e.subject, group)) || undefined;
}

// One binding per channel, as in library affinity. Caller supplies current,
// authorized documents only. Domain, group and object are still mandatory.
function join(sources: Map<string, string>, source: string) {
  const channel = source.includes(":") ? source.split(":")[0] : "unspecified";
  const prior = sources.get(channel);
  if (prior && prior !== source) return false;
  sources.set(channel, source);
  return true;
}

// A formal dated rename is usable only within this one source and group.
// Never bridge ambiguous successors, a chain of aliases or a mere name match.
function identity(nodes: Node[]) {
  const links = new Map<string, Rename | null>();
  const nameKey = (node: Node, e: EvidenceView, focus: string) => key(node.doc.group, e.source, focus);
  for (const node of nodes) {
    if (node.part.human || node.part.pattern) continue;
    for (const e of node.facts) {
      if (!["change", "decision"].includes(e.type) || e.effective || doubtful.test(e.title + e.quote))
        continue;
      const from = compact(e.subject),
        to = compact(e.value);
      if (
        !from ||
        !to ||
        from === to ||
        named(from, node.doc.group) !== from ||
        named(to, node.doc.group) !== to ||
        !/^(已|已经)?正式(?:更名|改名)为$/.test(
          compact(e.quote)
            .replace(/[。!]$/, "")
            .slice(from.length, -to.length)
        ) ||
        !compact(e.quote).startsWith(from) ||
        !compact(e.quote)
          .replace(/[。!]$/, "")
          .endsWith(to)
      )
        continue;
      const link = { node, e, from, to, at: Date.parse(e.when) };
      for (const name of [from, to]) {
        const id = nameKey(node, e, name);
        const old = links.get(id);
        links.set(id, old === undefined || old?.e.id === e.id ? link : null);
      }
    }
  }
  return (node: Node, e: EvidenceView, focus: string, when = Date.parse(e.when)) => {
    const link = links.get(nameKey(node, e, focus));
    if (
      link &&
      links.get(nameKey(node, e, link.from)) === link &&
      links.get(nameKey(node, e, link.to)) === link &&
      (link.from === focus ? when < link.at : when >= link.at)
    ) {
      return { slot: key("renamed", node.doc.group, link.e.id), rename: link };
    }
    return { slot: key(compact(node.doc.group), focus) };
  };
}

function distribution(node: Node, now: number): Seed | undefined {
  const { part, doc, facts, topic } = node;
  if (
    !part.pattern ||
    !part.text.includes("%）") ||
    /仅列已读样本|未覆盖|缺页|待核实|口径不明/.test(part.text)
  )
    return;
  const focus = objectOf(node, facts[0]);
  const sources = new Map<string, string>();
  if (!focus || facts.some((e) => objectOf(node, e) !== focus || !join(sources, e.source))) return;
  const history = [
    {
      scope: doc.id,
      record: {
        id: doc.id,
        domain: doc.domain,
        group: doc.group,
        topic,
        period: part.period || "",
        evidence: facts,
      },
    },
  ];
  // Recount only. The stored machine distribution is the host's coverage
  // attestation. A set of visible excerpts cannot prove complete pagination.
  const patterns = libraryPatterns([], { now, owner: "", history });
  const result = patterns[0];
  const viewRefs = [...part.refs].sort((a, b) => a.localeCompare(b));
  const basis = result?.rule.match(/(?:^|，)口径([^，]+)/)?.[1]?.trim();
  if (
    patterns.length !== 1 ||
    result.unknown ||
    result.total < 4 ||
    !basis ||
    /^(?:无|空|未定义|未列明|不明|不详|未知|不适用|缺失|[-—/]+|N\/?A|null)$/i.test(basis) ||
    result.part.refs.length !== part.refs.length ||
    result.part.refs.some((r, i) => r.ref !== viewRefs[i])
  )
    return;
  const prefix = result.part.text.split(" 个不同编号，")[0] + " 个不同编号，";
  const counts = result.values
    .map(
      (v) =>
        inline(v.value) + " " + v.count + " 笔（" + Math.round((v.count * 10000) / result.total) / 100 + "%）"
    )
    .join("，");
  if (!part.text.startsWith(prefix + counts + "。")) return;
  // Use each business ID's first observed time. A late mirror or correction
  // cannot manufacture another month of adverse observations.
  const byId = new Map<string, EvidenceView[]>();
  for (const e of facts) {
    const id = recordNumber(e);
    if (!id) return;
    const rows = byId.get(id) ?? [];
    rows.push(e);
    byId.set(id, rows);
  }
  const months = new Set<string>();
  let last = -Infinity;
  for (const rows of byId.values()) {
    if (!rows.every((e) => bad.test(compact(e.value)))) continue;
    const when = Math.min(...rows.map((e) => Date.parse(e.when)));
    months.add(civil(when).slice(0, 7));
    last = Math.max(last, when);
  }
  if (months.size < 2) return;
  return { node, focus, last, total: result.total, sources };
}

// Two independent descriptions can justify a question, never a rate. Keep the
// exact operation, not just its parent project, and do not reuse individual ledger rows.
function delay(node: Node, e: EvidenceView, focus: string): Event | undefined {
  if (
    node.part.human ||
    !["fact", "result"].includes(e.type) ||
    recordNumber(e) ||
    e.effective ||
    doubtful.test(e.title + e.quote) ||
    negative.test(e.quote) ||
    !bad.test(compact(e.value))
  )
    return;
  const text = compact(e.quote);
  if (!text.startsWith(focus)) return;
  const match =
    /^([\p{L}]{2,28}?)(?:多次|连续|再次|持续|又|屡次|反复|已)?(延期|延误|推迟|逾期|延迟|超时|超期|滞后|积压)[。!]?$/u.exec(
      text.slice(focus.length)
    );
  if (!match || !specific(match[1], node.doc.group) || !compact(e.value).endsWith(match[2])) return;
  return { node, e, time: Date.parse(e.when), focus, process: match[1] };
}

function repeated(events: Event[]): Seed | undefined {
  events.sort((a, b) => b.time - a.time || a.e.id.localeCompare(b.e.id));
  const first = events[0];
  const { node, focus } = first;
  const sources = new Map<string, string>();
  join(sources, first.e.source);
  const second = events.find(
    (event) =>
      civil(event.time).slice(0, 7) !== civil(first.time).slice(0, 7) &&
      event.e.origin !== first.e.origin &&
      compact(event.e.quote) !== compact(first.e.quote) &&
      (event.node.doc.id !== node.doc.id || event.node.part.id !== node.part.id) &&
      join(sources, event.e.source)
  );
  if (second) return { node, focus, last: first.time, total: 0, sources, trend: [first, second] };
}

const target =
  /扩张|扩建|扩产|扩大|扩容|增长|增产|增至|提升|提高|翻番|新增|增加|扩大到|上线|投运|投产|交付|完工|达产/;
const committed =
  /目标|决定|确定|确认|批准|获批|正式|必须|要求|启动|签约|承诺|如期|(?:定于|截至|截止|最迟|须于|期限)|(?:年|月|日|号|季|月底|年底)前/;
const due = /(?:交付|完工|上线|投运|投产|完成|验收|履行|到货|建成|开工|开通|启用|投用|截止|期限|到期)/;
const deadline = /截止|期限|务必|最迟|须于|必须|定于|[年月日号季底]前/;
const finance = /成本|开支|费用|预算|经费|资金|支出|额度|投入|拨款/;
const strain =
  /压降|压缩|压减|缩减|削减|下调|收紧|吃紧|紧缩|冻结|超支|超预算|短缺|不足|缺口|受限|降本|减少|降低|下降/;
const loss =
  /流失|损失|离职|离岗|减员|空缺|空岗|缺员|缺岗|短缺|短少|缺口|不足|损耗|断供|中断|停机|停产|积压|故障|停运|损毁|损坏|缺货|断货/;
const budget = /(?:专项|额外|追加|增补|补充|新增|增拨|增设|上调|恢复|解冻|补发|拨付)/;
const approved =
  /获批|已(?:经)?(?:正式)?(?:批准|批复|通过|下达|到账|落实|拨付|到位|解冻|恢复)|审批通过|批准(?:追加|增补|新增|专项)/;
const restored =
  /(?:已(?:经)?|全部|均已|悉数|全数)(?:全部|全面|正式|完成|悉数|均已)?(?:补齐|补足|填补|补满|到岗|消除|恢复正常|恢复供应|修复|复工|复产|排除|清零|解决|解除)/;
const remedy =
  /补(?:员|充|齐|足|给)|增援|填补|增配|修复|到岗|恢复|解除|缓解|减轻|回补|到位|解决|消除|排除|清零|复工|复产/;
const timing = /延期|延误|推迟|逾期|延迟|超时|超期|滞后|积压|进度/;
const cancelled =
  /(?:已(?:经)?|正式|决定|现予)(?:正式)?(?:撤回|取消|撤销|废止|终止|作废|暂缓|放弃)|(?:取消|撤回|终止|撤销)(?:原定|原有|本期|原)?(?:目标|计划|扩张|扩产)/;
const partial = /部分|分批|首批|逐步|暂时|临时|局部|正在|仍有|尚有|仅|还有/;

function day(text: string) {
  const match = /(?:^|[^\d])(20\d{2})[年./-](\d{1,2})(?:[月./-](\d{1,2}))?/.exec(text);
  if (!match) return;
  const month = +match[2],
    date = match[3] ? +match[3] : new Date(Date.UTC(+match[1], month, 0)).getUTCDate();
  const iso = new Date(Date.UTC(+match[1], month - 1, date)).toISOString().slice(0, 10);
  if (Number(iso.slice(5, 7)) === month && Number(iso.slice(8)) === date) return iso;
  return "invalid";
}

function expired(node: Node, text: string, now: number) {
  const limit = deadline.test(text) && day(text);
  if (limit) return limit === "invalid" || limit < civil(now);
  const cycle = compact(node.part.period || node.doc.period);
  // An issue date is not a deadline. Apply an explicit expired target period,
  // never infer expiry merely from when the announcement was collected.
  const match = /^(20\d{2})年(?:第?([一二三四1-4])季度|(\d{1,2})月)?$/.exec(cycle);
  if (
    !match ||
    !text.includes(cycle) ||
    !text.includes("目标") ||
    /下(?:个)?(?:月|季|年)|下一阶段|明年/.test(text)
  )
    return false;
  const quarter = match[2] && ("一二三四".indexOf(match[2]) + 1 || Number(match[2]));
  const month = quarter ? quarter * 3 : Number(match[3] || 12);
  return month > 12 || !month || Date.UTC(+match[1], month, 1) - 8 * 3600_000 <= now;
}

function classify(node: Node, e: EvidenceView, now: number, focus: string): Kind | undefined {
  if (doubtful.test(e.title + "\n" + e.quote) || negative.test(e.quote)) return;
  const sentences = compact(e.quote)
    .split(/[。;!\n]/)
    .filter((s) => s.includes(compact(e.value)));
  if (sentences.length !== 1) return;
  let text = sentences[0];
  if (e.subject && !text.includes(compact(e.subject))) return;
  // Words in a business name (e.g. “交付中心”) are not evidence of a
  // deadline or target. The predicate must survive removal of the name.
  text = text.replaceAll(focus, "");
  if (e.type === "correction" || /更正为|改为|修正为|变更为/.test(text)) {
    const tail = text.split(/更正为|改为|修正为|变更为|更正:/).at(-1)!;
    if (tail === text || !tail.includes(compact(e.value))) return;
    text = tail;
  }
  const effective = day(e.effective);
  if (
    effective === "invalid" ||
    (effective && effective > civil(now) && !deadline.test(text)) ||
    (/(?:生效|执行|实施)/.test(text) &&
      ((effective && effective > civil(now)) || /明年|下月|下周|明天|批准后|审批后/.test(text)))
  )
    return;
  if (
    /^(?:零|0(?:\.0+)?)(?:[%人台件单个万千元天小时]|$)/.test(compact(e.value)) ||
    /(?:流失|损失|缺口|短缺|压降|削减|增长|新增|离职|损耗|不足)[目标率数为: ]{0,5}(?:零|0(?:\.0+)?)(?![\d.])/.test(
      text
    )
  )
    return;
  if (cancelled.test(text)) {
    if (finance.test(text)) return budget.test(text) ? "revoked" : "relief";
    if (/目标|计划|扩张|扩产|扩建|项目|期限/.test(text)) return "cancel";
    return;
  }
  if (finance.test(text) && (budget.test(text) || /到账|拨付|解冻/.test(text)) && approved.test(text))
    return "fund";
  if (remedy.test(text) && /已|全部|悉数|正在|启动|到位|到岗|恢复正常|获批/.test(text)) {
    if (partial.test(text) || !restored.test(text)) return "relief";
    if (timing.test(text)) return "onTime";
    if (/缺口|缺员|岗位|职位|空缺|空岗|补员|补齐|断供|故障|停机|断货|损坏|复工|复产/.test(text))
      return "restored";
    return "relief";
  }
  if ((finance.test(text) && strain.test(text)) || /降本(?:目标|要求|[达至:])/.test(text)) {
    if (
      /已完成|已达成|已实现|节省|节约/.test(text) ||
      (/(?:成本|开支|费用|支出).{0,8}(?:减少|降低|下降)/.test(text) && !committed.test(text))
    )
      return;
    return "cost";
  }
  if (loss.test(text) && !/控制|预防|防止|杜绝|减少|降低|下降|改善|减少到|缓解|消除|已解决|已解除/.test(text))
    return "loss";
  if (
    finance.test(text) ||
    (/达成|已完成|已经完成|如期完成|完成率|同比增长|上年|去年|上期/.test(text) && !/目标|必须/.test(text))
  )
    return;
  if (
    ((target.test(text) && committed.test(text)) || (due.test(text) && deadline.test(text))) &&
    !expired(node, text, now)
  )
    return "goal";
}

const order = (a: Item, b: Item) =>
  b.time - a.time ||
  a.e.id.localeCompare(b.e.id) ||
  a.node.doc.id.localeCompare(b.node.doc.id) ||
  a.node.part.id.localeCompare(b.node.part.id);
const point = ({ node, e }: Item) => view(node.doc, node.part, [e.id]);
const independent = (a: Item, b: Item) =>
  a.e.origin !== b.e.origin &&
  a.e.quote !== b.e.quote &&
  (a.node.doc.id !== b.node.doc.id || a.node.part.id !== b.node.part.id);

// Even within one object, evidence about another operation cannot settle the
// current question. Check the qualified purpose, ignoring generic status words.
function related(seed: Seed, support: Item[], other: { kind: Kind; quote: string }) {
  const omitName = (s: string) =>
    compact(s)
      .replace(seed.focus, "")
      .replace(seed.rename?.from ?? "", "")
      .replace(seed.rename?.to ?? "", "");
  const text = omitName(other.quote);
  const facts = support.map((v) => omitName(v.e.quote)).join(" ");
  const context = omitName(seed.node.topic) + " " + (seed.trend?.[0].process ?? "") + " " + facts;
  let purpose: string;
  if (other.kind === "fund" || other.kind === "revoked") {
    purpose = text
      .split(finance)[0]
      .replace(/(?:专项|额外|追加|补充|新增|增拨|增补|拨付|已|正式|批准|了|的|本期)/g, "");
  } else if (other.kind === "onTime") {
    purpose = text.split(timing)[0];
  } else if (other.kind === "cancel") {
    purpose = text.split(/目标|计划|已|撤回|取消|终止/)[0];
  } else {
    purpose = text.split(/已|正在|逐步|部分|均已|缓解|全部|悉数|全数|首批|临时/)[0];
  }
  purpose = purpose
    .replace(/(?:全部|所有|此次|本次|原定|相关|当前|最新|此前|本轮|整体|现有|原有|问题|已|的|均|[,:。])/g, "")
    .trim();
  if (!purpose || context.includes(purpose)) return true;
  if (other.kind === "onTime" || other.kind === "cancel") return false;
  if (/维修|修复|检修|更换/.test(purpose) && /损坏|故障|停机|损毁/.test(facts)) return true;
  const people = /人手|人员|员工|岗位|空岗|职位|缺员|离职|编制|补员|人力|到岗/;
  if (
    people.test(purpose) &&
    people.test(facts) &&
    /^(?:核心|关键|新增|缺失|空缺|紧缺|所需|全部)?(?:人员|员工|岗位|职位|空岗|编制|缺员|人手|人力|补员)$/.test(
      purpose
    )
  )
    return true;
  const subject = purpose.replace(/(?:缺口|停机|故障|短缺|损坏|断供|损失|损毁|空缺)$/, "");
  return subject.length >= 2 && context.includes(subject);
}

// An unverified personal update suspends the former conclusion. It cannot
// establish a new fact, be cited as an original or send free-form prose to S2.
function pendingCorrection(other: Node, seed: Seed, support: Item[], latest: number, now: number) {
  const { doc, part } = other;
  const when = Date.parse(doc.createdAt);
  const text = compact(part.text);
  if (
    !(when >= latest && when <= now) ||
    doc.group !== seed.node.doc.group ||
    !text.startsWith(seed.focus) ||
    !doc.evidence.some((e) => seed.sources.get(e.source.split(":")[0]) === e.source) ||
    doc.evidence.some((e) => !join(new Map(seed.sources), e.source)) ||
    doubtful.test(text) ||
    negative.test(text) ||
    unsafe.test(text) ||
    fictional.test(text) ||
    /[“”"'「」]|转述|转发|据称|明年|下月|下周|明天|将于/.test(text)
  )
    return false;
  const kind = cancelled.test(text)
    ? "cancel"
    : restored.test(text)
      ? timing.test(text)
        ? "onTime"
        : "restored"
      : finance.test(text) && approved.test(text)
        ? "fund"
        : undefined;
  return !!kind && related(seed, support, { kind, quote: text });
}

function nominate(seed: Seed, items: Item[], pending: Node[], now: number): LibrarySignal | undefined {
  const { node, focus, last } = seed;
  const { doc, part, topic } = node;
  const originals = new Set(
    [node, ...(seed.trend?.map((t) => t.node) ?? [])].flatMap((n) => n.facts.map((e) => e.origin))
  );
  const eligible = items
    .filter((v) => !originals.has(v.e.origin) && join(new Map(seed.sources), v.e.source))
    .sort(order);
  const goal = eligible.find((v) => v.kind === "goal");
  if (!goal) return;
  const sources = new Map(seed.sources);
  join(sources, goal.e.source);
  const support = [goal];
  for (const role of ["cost", "loss"]) {
    const item = eligible.find(
      (v) => v.kind === role && support.every((a) => independent(a, v)) && join(sources, v.e.source)
    );
    if (!item) continue;
    if (
      role === "cost" &&
      eligible.some(
        (v) =>
          v.kind === "relief" &&
          v.time > item.time &&
          independent(v, item) &&
          join(new Map(sources), v.e.source) &&
          cancelled.test(v.e.quote) &&
          finance.test(v.e.quote) &&
          strain.test(v.e.quote) &&
          related(seed, [item], { kind: v.kind, quote: v.e.quote })
      )
    )
      continue;
    support.push(item);
  }
  if (support.length < 2) return;
  const others = eligible.filter(
    (v) =>
      !["goal", "loss", "cost"].includes(v.kind) &&
      support.every((a) => independent(a, v)) &&
      join(new Map(sources), v.e.source) &&
      related(seed, support, { kind: v.kind, quote: v.e.quote })
  );
  if (others.some((v) => v.kind === "cancel" && v.time > goal.time)) return;
  const latest = Math.max(last, ...support.map((v) => v.time));
  if (pending.some((p) => pendingCorrection(p, seed, support, latest, now))) return;
  const costs = support.find((v) => v.kind === "cost");
  const lost = support.find((v) => v.kind === "loss");
  const counter: Item[] = [];
  for (const v of others) {
    if (v.time <= goal.time || !join(new Map(sources), v.e.source)) continue;
    if (v.kind === "onTime" && v.time > last) return;
    if (v.kind === "restored" && v.time > latest && lost) return;
    const funded =
      v.kind === "fund" &&
      v.time > (costs?.time ?? goal.time) &&
      !others.some((x) => x.kind === "revoked" && x.time >= v.time) &&
      !counter.some((x) => x.kind === "fund");
    const relieved =
      ["relief", "restored"].includes(v.kind) &&
      v.time > (lost?.time ?? costs!.time) &&
      !counter.some((x) => x.kind !== "fund");
    if (funded || relieved) {
      if (counter.every((other) => independent(other, v)) && join(sources, v.e.source)) counter.push(v);
    }
  }
  const refs = [view(doc, part), ...support.map(point)];
  if (seed.trend) {
    const [first, second] = seed.trend;
    refs[0] = view(doc, part, [first.e.id]);
    refs.splice(2, 0, view(second.node.doc, second.node.part, [second.e.id]));
  }
  if (seed.rename) {
    const { node: alias, e } = seed.rename;
    if (originals.has(e.origin) || [...support, ...counter].some((item) => item.e.origin === e.origin))
      return;
    refs.push(view(alias.doc, alias.part, [e.id]));
  }
  return {
    id: key("library-signal", doc.id, part.id, focus),
    domain: "work",
    group: doc.group,
    topic,
    focus,
    refs,
    counter: counter.map(point),
    ...(seed.trend ? { qualitative: true as const } : {}),
    question:
      (seed.rename ? "依据正式更名记录核对同一对象。" : "") +
      (seed.trend ? "仅有不同月份的定性线索，无统计分母。不能计算或推断比例、频次和变化幅度。" : "") +
      "现有目标、资源情况与近半年的实际进度是否匹配？" +
      (counter.length ? "后续变化是否已消除或缓解约束？" : "还缺哪些直接证据？"),
  };
}

/** Nominate questions only. No model prose, synthetic authority, obligations,
 * causal claims or inferred owners. Re-evaluate from current heads on every pass. */
export function librarySignals(documents: readonly LibraryDocument[], now: number): LibrarySignal[] {
  if (!Number.isFinite(now)) return [];
  const seeds: Seed[] = [];
  const index = new Map<string, Item[]>();
  const pending: Node[] = [];
  const delays = new Map<string, Event[]>();
  const all = [...nodes(documents, now)];
  const identify = identity(all);
  for (const node of all) {
    if (node.part.pattern) {
      const seed = distribution(node, now);
      if (seed) seeds.push(seed);
      continue;
    }
    if (
      node.part.human &&
      (!node.facts.length || !node.facts.some((e) => compact(e.quote) === compact(node.part.text)))
    ) {
      pending.push(node);
      continue;
    }
    for (const e of node.facts) {
      if (node.part.human && compact(e.quote) !== compact(node.part.text)) continue;
      const focus = objectOf(node, e);
      if (!focus) continue;
      const event = delay(node, e, focus);
      if (event) {
        const id = key(identify(node, e, focus).slot, event.process);
        const group = delays.get(id) ?? [];
        group.push(event);
        delays.set(id, group);
        continue;
      }
      const kind = classify(node, e, now, focus);
      if (!kind || (node.part.human && ["goal", "cost", "loss", "revoked"].includes(kind))) continue;
      const { slot } = identify(node, e, focus);
      const list = index.get(slot) ?? [];
      list.push({ node, e, time: Date.parse(e.when), kind });
      index.set(slot, list);
    }
  }
  for (const group of delays.values()) {
    const seed = repeated(group);
    if (
      seed &&
      !seeds.some((s) => s.total && s.focus === seed.focus && s.node.doc.group === seed.node.doc.group)
    )
      seeds.push(seed);
  }
  const results = new Map<string, LibrarySignal>();
  for (const seed of seeds.sort(
    (a, b) =>
      b.last - a.last ||
      b.total - a.total ||
      a.node.doc.id.localeCompare(b.node.doc.id) ||
      a.node.part.id.localeCompare(b.node.part.id)
  )) {
    const { slot, rename } = identify(
      seed.node,
      seed.trend?.[0].e ?? seed.node.facts[0],
      seed.focus,
      seed.last
    );
    seed.rename = rename;
    if (results.has(slot) || !index.has(slot)) continue;
    const signal = nominate(seed, index.get(slot)!, pending, now);
    if (signal) results.set(slot, signal);
  }
  return [...results.values()];
}
