import type { Observation } from "./Evidence.js";

type Purpose = "催交" | "澄清";
type WorkScope = { group: string; period: string; topic: string };
type CorrectionScope = WorkScope & { focus: string; purpose?: string; proof: string };
const clean = (text: string) => text.normalize("NFKC").replace(/[\s*#]/gu, "");
const uncertain =
  /如果|假如|除非|是否|能否|还没|没有|并未|尚未|未必|未确认|未确定|未收到|未补|未交|未提交|未完成|未能|不(?:确定|清楚|是|一定|代表|排除|能|认为|会)|并非|否认|据说|听说|听闻|自称|声称|据称|据悉|想必|应已|我想|我看|大约|估摸|传言|猜想|据传|传闻|好像|似乎|估计|可能|大概|或许|怀疑|猜测|暂且|建议|认为|觉得|推测|应该|计划|预计|拟于|希望|打算|明天|明日|后天|等待|撤销|撤回|退回|作废|有误|错误|不实|尚缺|仍缺|部分|一半|模拟|假设|举例|例如|示例|请|要求|提醒|[?“”「」"]/;
const nonCurrent =
  /(?:去|明|后)年|(?:上|下)(?:一|个)?(?:期|轮|批|周|月|季度|年度)|往期|此前|以前|曾经|(?:19|20)\d\d年|(?:第?[一二三四1-4]季度)|\d{1,2}月|\d{4}[-/]\d{1,2}/;
const unit = /^([\p{L}\p{N}]{1,22}?(?:部门|部|中心|团队|分公司|小组|大区|区|研究院|事业部|办公室|处|科|组))/u;
const verb =
  /^(.*?)(?:(?:现已|已经|已|刚刚|刚)(?:按时|按期|重新|完成|全部|正式|补充)?(补交|补缴|补齐|提交|报送|上报|交齐|交付|填报|交|澄清|明确|确认)(?:了)?|(补交|提交|报送|上报|交齐|填报|澄清|明确|确认)(?:完成|完毕|成功|了))(.*)$/;
const clarification = /口径|统计范围|核算范围|适用范围|计算方式|统计周期/;
const doubtfulTail =
  /^(?:(?:但是|但|不过|然而|只是|实际|这|尚|仍|还|仅|需|有待|暂时|并|却|其实))*?(?:是否|存疑|不实|不确定|不属实|未收到|未提交|未交|未齐|未补|没交|没收到|不全|证据|有误|需核实|待确认|待核实|待核对|待核$|撤回|退回|没有收到)/;

function trimIntro(line: string) {
  return line
    .replace(/^(?:本人|我)?(?:更正|纠正|修正|更新|事实纠正|进度更新|经核实|已确认|已核实)[:]?/, "")
    .replace(/^(?:目前|刚才|今天|今日|刚刚|本轮|本批|本期|本次|这次|现在|最新进度:)/, "");
}

// A status belongs to the named actor in its own clause. A coordinated list
// in a different clause is never an implicit additional recipient.
function clauses(text: string) {
  const rows: string[] = [];
  for (const sentence of text.split(/\r?\n/).flatMap((row) => clean(row).split(/(?<=[。;!?])/))) {
    if (
      sentence.endsWith("?") ||
      /^(?:假如|如果|请|建议|我(?:想|看|觉得|认为|猜|估计)|听说|据说|假设|示例|例如|能否|是否)/.test(
        trimIntro(sentence)
      )
    )
      continue;
    const parts = sentence.replace(/[。;!]$/, "").split(",");
    for (const [i, part] of parts.entries()) {
      const line = trimIntro(part).replace(
        /(?:但|仍|尚)?(?:尚未|未|待|仍需|需)(?:通过)?(?:核验|验收|审核|复核)$/,
        ""
      );
      if (!line || uncertain.test(line) || doubtfulTail.test(parts[i + 1] ?? "")) continue;
      rows.push(line);
    }
  }
  return rows;
}

function parse(line: string, focus: string) {
  if (
    !line.startsWith(focus) ||
    /^(?:我|本人|自己|我们|本部门|各部门|所有部门|其他部门|部分部门|有关部门|某部门)/.test(focus)
  )
    return;
  const after = line
    .slice(focus.length)
    .replace(/^[:的]/, "")
    .replace(/^(?:今日|今天|目前|现已(?=已)|刚才)/, "");
  const match = verb.exec(after);
  if (!match) return;
  const action = match[2] ?? match[3];
  const object = (match[1] + match[4]).replace(/^的/, "").replace(/[了啦]$/, "");
  if (
    /与否|情况|记录|凭据|证明|回执|证据|状态|进度|消息|通知书|流程|了没|吗|么|或者|还是|并|但|还有|之后|以后|后再|仅供|再说|待定|待确认|待核实|待核对|存疑/.test(
      object
    )
  )
    return;
  const clarifying = /澄清|明确|确认/.test(action);
  if (clarifying && !clarification.test(object) && action !== "澄清") return;
  return {
    object,
    before: match[1],
    purpose: (clarifying ? "澄清" : "催交") as Purpose,
    status: clarifying ? "已澄清" : /^补/.test(action) ? "已补交" : "已提交",
  };
}

/** Eligibility for an owner's correction. No authority to issue a message,
 * close a duty or mark the submitted material as having passed inspection. */
export function confirmedProgress(text: string, scope?: CorrectionScope): boolean {
  return clauses(text).some((line) => {
    if (scope)
      return (["催交", "澄清"] as const).some(
        (purpose) =>
          ((scope.purpose !== "催交" && scope.purpose !== "澄清") || scope.purpose === purpose) &&
          !!belongs(line, scope, scope.focus, purpose, scope.proof)
      );
    const focus = unit.exec(line)?.[1];
    if (
      !focus ||
      nonCurrent.test(line) ||
      /(?:本人|我|发送|发出|转发|催过|催交|回复|签发|代发|替我|转交)/.test(line)
    )
      return false;
    const item = parse(line, focus);
    if (
      !item ||
      (item.before &&
        !/(?:材料|资料|文件|数据|报表|表格|表单|附件|报告|信息|清单|名单|口径|方式|范围|周期|统计表)$/.test(
          item.before
        ))
    )
      return false;
    return !/部门|部|组|中心|团队|公司|负责人|经理|主任|同事|提交|补交|确认|澄清|已|未|没|不|无|可以|需要|应该|按照|处理|以后|当作|算作|改成|改为|写成|显示/.test(
      item.object
    );
  });
}

// A partial quote must not drop a conditional, question mark, or longer name
// immediately outside its span. Do not read unrelated parts of the original.
function originalText(f: Observation) {
  const { start, end, quote } = f.claim;
  const text = f.original.text;
  if (
    !quote ||
    text.slice(start, end) !== quote ||
    (start > 0 && !/[。；;!?！？\n]/.test(text[start - 1])) ||
    (end < text.length && !/[。；;!?！？\n]$/.test(quote) && !/^[。；;!！\n]/.test(text.slice(end)))
  )
    return "";
  return quote;
}

function belongs(line: string, scope: WorkScope, focus: string, purpose: Purpose, proof: string) {
  const { period, group, topic } = scope;
  // Only drop the exact period and organization of this reading.
  let statement = line;
  for (const field of [group, period, topic])
    if (field && !statement.startsWith(focus) && statement.startsWith(clean(field))) {
      statement = statement.slice(clean(field).length).replace(/^:/, "");
    }
  const value = parse(trimIntro(statement), focus);
  if (!value || purpose !== value.purpose) return;
  let object = value.object;
  if (period) object = object.replace(clean(period), "");
  if (nonCurrent.test(object)) return;
  if (topic) {
    if (object.length > 2 && !object.includes(clean(topic)) && !clean(proof).includes(object)) return;
    object = object.replace(clean(topic), "");
  }
  object = object.replace(/^(?:本期|本轮|这次|本批|本次|的)/, "").replace(/^的/, "");
  if (purpose === "催交") {
    if (object && !/^(?:材料|资料|文件|数据|报表|表格|表单|附件|报告)$/.test(object)) return;
  } else if (object && !clean(proof).includes(object)) return;
  return value.status;
}

// A new, unresolved report of delivery pauses a reminder. It is never
// promoted to an affirmative receipt. Plain "still missing" is a gap.
function possible(text: string) {
  const items: string[] = [];
  for (const clause of clean(text).split(/[。,;!]/)) {
    if (!/可能|好像|据说|似乎|听说|是否|也许|不确定|待确认|待核实|传闻|据传|[?]/.test(clause)) continue;
    const line = trimIntro(
      clause.replace(/(?:可能|好像|据说|似乎|听说|是否|也许|不确定|待确认|待核实|传闻|据传|吗|[?])/g, "")
    );
    if (line && !uncertain.test(line)) items.push(line);
  }
  return items;
}
