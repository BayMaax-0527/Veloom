/** Offsets address the exact UTF-16 string being edited, including its original line endings.
 * No excerpts, identifiers or reversible substitutions are kept in the location list. */
interface Location {
  kind: "邮箱" | "手机号" | "座机" | "身份证" | "银行卡";
  start: number;
  end: number;
  line: number;
}

function residentId(value: string) {
  if (!/^(?:1[1-5]|2[1-3]|3[1-7]|4[1-6]|5[0-4]|6[1-5]|71|8[12])/.test(value) ||
      value.slice(2, 6) === "0000" || value.slice(14, 17) === "000") return false;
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
const contact = /(?:手机(?:号码?)?|电话(?:号码?)?|联系方式|座机|拨打|致电|\b(?:tel|mobile)\b)[ \t]*(?:[：:为是][ \t]*)?((?:\+86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|0[1-9]\d{1,2}[- ]\d{7,8})/gi;
const identity = /(?:身份证|证件)(?:号码?)?[ \t]*(?:[：:为是][ \t]*)?(\d{6}(?:18|19|20)\d{9}[\dx])/gi;
const card = /(?:银行卡|信用卡|借记卡|储蓄卡|收款卡)(?:号码?)?[ \t]*(?:[：:为是][ \t]*)?([3-6](?:[ -]?\d){14,18})/g;
const continuation = /^(?:[a-z\d_@*]|[.,，-]\d|[ \t]+\d|[ \t]*(?:万|亿|元|美元|人民币|人次|件|份|台|%|％))/i;
// An opening Markdown emphasis marker is outside the address.
const email = /(?<![a-z\d.!#$%&'*+\/=?^_{|}~@-])\*{0,2}([a-z\d_%+-][a-z\d._%+-]{0,63}@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63})(?![a-z\d_@-]|\.[a-z\d])/gi;

export function findRedactions(body: string): Location[] {
  // Only fold single code units. NFKC can change the length of the original.
  const source = body.replace(/[０-９＋－＠．Ｘｘ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const locations: Location[] = [];
  const collect = (pattern: RegExp, classify: (value: string) => Location["kind"] | false) => {
    for (const match of source.matchAll(pattern)) {
      const value = match[1];
      const end = match.index + match[0].length;
      const kind = classify(value);
      if (!kind || kind !== "邮箱" && continuation.test(source.slice(end))) continue;
      locations.push({ kind, start: end - value.length, end, line: 1 });
    }
  };
  if (source.includes("@")) collect(email, value => value.length <= 254 && !value.includes("..") && !value.includes(".@") && "邮箱");
  collect(contact, value => value.startsWith("0") ? "座机" : "手机号");
  collect(identity, value => residentId(value) && "身份证");
  collect(card, value => bankCard(value) && "银行卡");

  let position = 0, line = 1;
  return locations.sort((a, b) => a.start - b.start || b.end - a.end).filter(item => {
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
