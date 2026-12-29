/** Offsets address the exact UTF-16 string being edited, including its original line endings.
 * No excerpts, identifiers or reversible substitutions are kept in the location list. */
interface Location {
  kind: "邮箱" | "手机号" | "座机" | "身份证" | "银行卡" | "个人薪酬";
  start: number;
  end: number;
  line: number;
}

function residentId(value: string) {
  if (
    !/^(?:1[1-5]|2[1-3]|3[1-7]|4[1-6]|5[0-4]|6[1-5]|71|8[12])/.test(value) ||
    value.slice(2, 6) === "0000" ||
    value.slice(14, 17) === "000"
  )
    return false;
  const birth = value.slice(6, 14);
  const date = new Date(Date.UTC(+birth.slice(0, 4), +birth.slice(4, 6) - 1, +birth.slice(6, 8)));
  if (date.toISOString().slice(0, 10).replaceAll("-", "") !== birth) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = weights.reduce((total, weight, i) => total + weight * Number(value[i]), 0);
  return "10X98765432"[sum % 11] === value[17].toUpperCase();
}

function bankCard(value: string) {
  const digits = value.replace(/[ -]/g, "");
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
    const n = Number(digits[i]) * (double ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

// A bare run of digits could be an order number or an amount. Require an explicit
// context, keep numbers on a single line and reject partial matches in longer tokens.
const contact =
  /(?:手机(?:号码?)?|电话(?:号码?)?|联系方式|座机|拨打|致电|\b(?:tel|mobile)\b)[ \t]*(?:[：:为是][ \t]*)?((?:\+86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|0[1-9]\d{1,2}[- ]\d{7,8})/gi;
const identity = /(?:身份证|证件)(?:号码?)?[ \t]*(?:[：:为是][ \t]*)?(\d{6}(?:18|19|20)\d{9}[\dx])/gi;
const card =
  /(?:银行卡|信用卡|借记卡|储蓄卡|收款卡)(?:号码?)?[ \t]*(?:[：:为是][ \t]*)?([3-6](?:[ -]?\d){14,18})/g;
const continuation = /^(?:[a-z\d_@*]|[.,，-]\d|[ \t]+\d|[ \t]*(?:万|亿|元|美元|人民币|人次|件|份|台|%|％))/i;
// An opening Markdown emphasis marker is outside the address.
const email =
  /(?<![a-z\d.!#$%&'*+/=?^_{|}~@-])\*{0,2}([a-z\d_%+-][a-z\d._%+-]{0,63}@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63})(?![a-z\d_@-]|\.[a-z\d])/gi;

const PAY_KEYWORDS = ["薪酬", "工资", "月薪", "年薪", "底薪", "薪资"] as const;
const PAY_AGGREGATE_KEYWORDS = [
  "总额",
  "合计",
  "预算",
  "总计",
  "平均",
  "人均",
  "中位数",
  "区间",
  "上限",
  "下限",
  "薪级",
  "薪酬标准",
  "招聘",
  "薪酬包",
] as const;
const PAY_ROLE_KEYWORDS = [
  "岗位",
  "职位",
  "职务",
  "负责人",
  "主管",
  "总监",
  "经理",
  "主任",
  "总裁",
  "专员",
  "组长",
  "部长",
  "工程师",
  "会计",
  "出纳",
  "设计师",
  "助理",
  "分析师",
] as const;

// A salary can identify an employee in a small team without a name. Keep the
// amount's exact span only when the same record supplies both team and role.
// Never join employees across rows or treat a departmental aggregate as pay.
function linkedPay(text: string): Location[] {
  if (!PAY_KEYWORDS.some((kw) => text.includes(kw))) return [];
  const found: Location[] = [];
  for (const m of text.matchAll(/[^。！？!?\r\n]+/g)) {
    const row = m[0];
    if (
      row.length > 400 ||
      PAY_AGGREGATE_KEYWORDS.some((kw) => row.includes(kw)) ||
      !/(?:部门|团队|事业群|[\u3400-\u9fff]{2,12}(?:部|组|中心|处|科))/.test(row) ||
      !PAY_ROLE_KEYWORDS.some((kw) => row.includes(kw))
    )
      continue;
    const pay =
      /(?:月薪|年薪|底薪|工资|薪酬|薪资)(?:为|是|[：:])?[ \t]*(?:人民币|[¥￥])?[ \t]*([1-9]\d{0,7}(?:[,，]\d{3})*(?:\.\d{1,2})?[ \t]*(?:万(?:元)?|元|[kKwW])?)(?![\d.%％~～-]|至|到)/g;
    for (const match of row.matchAll(pay)) {
      const value = match[1].trimEnd();
      if (!/[万元kKwW]/.test(value) && value.length < 4) continue;
      const start = m.index + match.index + match[0].length - match[1].length;
      found.push({ kind: "个人薪酬", start, end: start + value.length, line: 1 });
    }
  }
  return found;
}

export function redactionSummary(locations: ReturnType<typeof findRedactions>) {
  const rows = [...new Set(locations.map((item) => "第 " + item.line + " 行" + item.kind))];
  const linked = locations.some((i) => i.kind === "个人薪酬");
  const shown = rows.slice(0, 3);
  if (linked && !shown.some((r) => r.includes("个人薪酬")))
    shown[2] = rows.find((row) => row.includes("个人薪酬"))!;
  return (
    shown.join("、") +
    (locations.length > shown.length ? "等 " + locations.length + " 处" : "") +
    (linked ? "。部门、岗位和薪酬组合后，即使没有姓名也可能识别个人" : "")
  );
}

export function findRedactions(body: string): Location[] {
  // Only fold single code units. NFKC can change the length of the original.
  const source = body.replace(/[０-９＋－＠．Ｘｘ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const locations = linkedPay(source);
  const collect = (pattern: RegExp, classify: (value: string) => Location["kind"] | false) => {
    for (const match of source.matchAll(pattern)) {
      const value = match[1];
      const end = match.index + match[0].length;
      const kind = classify(value);
      if (!kind || (kind !== "邮箱" && continuation.test(source.slice(end)))) continue;
      locations.push({ kind, start: end - value.length, end, line: 1 });
    }
  };
  if (source.includes("@"))
    collect(
      email,
      (value) => value.length <= 254 && !value.includes("..") && !value.includes(".@") && "邮箱"
    );
  collect(contact, (value) => (value.startsWith("0") ? "座机" : "手机号"));
  collect(identity, (value) => residentId(value) && "身份证");
  collect(card, (value) => bankCard(value) && "银行卡");

  let position = 0,
    line = 1;
  return locations
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((item) => {
      if (item.start < position) return false;
      line += body.slice(position, item.start).match(/\r\n?|\n/g)?.length ?? 0;
      item.line = line;
      position = item.end;
      return true;
    });
}

export function redactionPreview(body: string) {
  const locations = findRedactions(body);
  if (!locations.length) return;
  let position = 0;
  const parts: string[] = [];
  for (const { kind, start, end } of locations) {
    parts.push(body.slice(position, start), "〔" + kind + "遮盖〕");
    position = end;
  }
  parts.push(body.slice(position));
  return { locations, masked: parts.join("") };
}
