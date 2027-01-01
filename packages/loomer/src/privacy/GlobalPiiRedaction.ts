/**
 * Universal global + pluggable regional PII redaction engine.
 *
 * Uses strictly ASCII regular expressions, numeric checksum validators (Luhn,
 * ISO 7064 MOD 11-2, SSA area/group/serial rules, IPv4 octet bounds), and
 * Unicode code-point / keyword-set matching (0 CJK regexes).
 *
 * Offsets always address the exact UTF-16 string being inspected, including
 * original line endings. No excerpts, identifiers, or reversible substitutions
 * are stored in the returned location records.
 */

export type GlobalPiiKind =
  | "api_secret"
  | "email"
  | "phone"
  | "landline"
  | "payment_card"
  | "ipv4"
  | "ssn"
  | "national_id"
  | "linked_pay";

export type RegionalPiiPackId = "zh-CN" | "en-US";

export interface GlobalPiiLocation {
  kind: GlobalPiiKind;
  start: number;
  end: number;
  line: number;
}

export interface GlobalPiiRuleset {
  enableApiSecrets: boolean;
  enableEmails: boolean;
  enableInternationalPhones: boolean;
  enablePaymentCards: boolean;
  allowUnlabeledPaymentCards: boolean;
  enableIpv4: boolean;
  regionalPacks: readonly RegionalPiiPackId[];
  locale: "en" | "zh-CN";
}

export interface GlobalPiiRedactionResult {
  locations: GlobalPiiLocation[];
  masked: string;
}

/** Legacy zh-CN location kind preserved for 100% compatibility with existing callers. */
export type LegacyZhRedactionKind = "邮箱" | "手机号" | "座机" | "身份证" | "银行卡" | "个人薪酬";

export interface LegacyZhLocation {
  kind: LegacyZhRedactionKind;
  start: number;
  end: number;
  line: number;
}

export const DEFAULT_GLOBAL_PII_RULESET: Readonly<GlobalPiiRuleset> = {
  enableApiSecrets: true,
  enableEmails: true,
  enableInternationalPhones: true,
  enablePaymentCards: true,
  allowUnlabeledPaymentCards: true,
  enableIpv4: true,
  regionalPacks: ["en-US", "zh-CN"],
  locale: "en",
};

const ZH_CN_COMPAT_RULESET: Readonly<GlobalPiiRuleset> = {
  enableApiSecrets: false,
  enableEmails: true,
  enableInternationalPhones: false,
  enablePaymentCards: true,
  allowUnlabeledPaymentCards: false,
  enableIpv4: false,
  regionalPacks: ["zh-CN"],
  locale: "zh-CN",
};

const EN_MASK_LABELS: Record<GlobalPiiKind, string> = {
  api_secret: "[REDACTED:API_SECRET]",
  email: "[REDACTED:EMAIL]",
  phone: "[REDACTED:PHONE]",
  landline: "[REDACTED:LANDLINE]",
  payment_card: "[REDACTED:PAYMENT_CARD]",
  ipv4: "[REDACTED:IPV4]",
  ssn: "[REDACTED:SSN]",
  national_id: "[REDACTED:NATIONAL_ID]",
  linked_pay: "[REDACTED:COMPENSATION]",
};

const ZH_MASK_LABELS: Record<GlobalPiiKind, string> = {
  api_secret: "〔密钥遮盖〕",
  email: "〔邮箱遮盖〕",
  phone: "〔手机号遮盖〕",
  landline: "〔座机遮盖〕",
  payment_card: "〔银行卡遮盖〕",
  ipv4: "〔IP地址遮盖〕",
  ssn: "〔社保号遮盖〕",
  national_id: "〔身份证遮盖〕",
  linked_pay: "〔个人薪酬遮盖〕",
};

const KIND_TO_LEGACY_ZH: Partial<Record<GlobalPiiKind, LegacyZhRedactionKind>> = {
  email: "邮箱",
  phone: "手机号",
  landline: "座机",
  national_id: "身份证",
  payment_card: "银行卡",
  linked_pay: "个人薪酬",
};

// Pure ASCII regexes only (zero CJK regexes).
const ASCII_CONTINUATION_RE = /^(?:[a-z\d_@]|[.,*-]\d|[ \t]+\d|[ \t]*%)/i;
const EMAIL_RE =
  /(?<![a-z\d.!#$%&'*+/=?^_{|}~@-])\*{0,2}([a-z\d_%+-][a-z\d._%+-]{0,63}@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63})(?![a-z\d_@-]|\.[a-z\d])/gi;
const E164_PHONE_RE =
  /(?<![A-Za-z0-9_+])(\+[1-9]\d{0,2}(?:[ -]\d{1,5}){2,5}|\+[1-9]\d{9,14})(?![A-Za-z0-9_])/g;
const PAYMENT_CARD_RE = /(?<![A-Za-z0-9_-])([3-6](?:[ -]?\d){12,18})(?![A-Za-z0-9_]|-\d)/g;
const IPV4_RE =
  /(?<![A-Za-z0-9_.-])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const US_SSN_RE = /(?<![A-Za-z0-9_-])(\d{3})-(\d{2})-(\d{4})(?![A-Za-z0-9_-])/g;
const ZH_CONTACT_RE =
  /(?<![A-Za-z0-9_+])((?:\+86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|0[1-9]\d{1,2}[- ]\d{7,8})/g;
const ZH_RESIDENT_ID_RE = /(?<![A-Za-z0-9])(\d{6}(?:18|19|20)\d{9}[\dxX])/g;
const PAY_AMOUNT_PREFIX_RE = /^([1-9]\d{0,7}(?:,\d{3})*(?:\.\d{1,2})?)/;

const API_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])(sk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(xox[baprs]-[A-Za-z0-9-]{10,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])Bearer[ \t]+(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?![A-Za-z0-9_.-])/g,
];

const CONTINUATION_UNITS = ["万", "亿", "元", "美元", "人民币", "人次", "件", "份", "台", "％"] as const;

const EN_CURRENCY_UNITS = ["usd", "eur", "gbp", "cny", "rmb", "jpy"] as const;

const ZH_CONTACT_LABELS = [
  "手机号码",
  "手机号",
  "手机",
  "电话号码",
  "电话号",
  "电话",
  "联系方式",
  "座机",
  "拨打",
  "致电",
] as const;

const EN_CONTACT_LABELS = ["tel", "mobile", "phone", "cell"] as const;

const ZH_ID_LABELS = ["身份证号码", "身份证号", "身份证", "证件号码", "证件号", "证件"] as const;

const EN_ID_LABELS = ["resident id", "national id", "id number", "id card"] as const;

const ZH_SSN_LABELS = ["社保号", "社会保障号", "美国社保号"] as const;

const EN_SSN_LABELS = [
  "social security number",
  "social security no",
  "social security",
  "ssn",
  "tax id",
  "tin",
] as const;

const ZH_CARD_LABELS = [
  "银行卡号码",
  "银行卡号",
  "银行卡",
  "信用卡号码",
  "信用卡号",
  "信用卡",
  "借记卡号码",
  "借记卡号",
  "借记卡",
  "储蓄卡号码",
  "储蓄卡号",
  "储蓄卡",
  "收款卡号码",
  "收款卡号",
  "收款卡",
] as const;

const EN_CARD_LABELS = [
  "credit card",
  "debit card",
  "card number",
  "payment card",
  "card",
  "visa",
  "mastercard",
  "amex",
] as const;

const ZH_NEGATIVE_ORDER_LABELS = [
  "采购单号",
  "订单号",
  "订单",
  "单号",
  "申请编号",
  "编号",
  "批次",
  "货号",
  "流水号",
  "发票号",
  "运单号",
  "现金流",
] as const;

const EN_NEGATIVE_ORDER_LABELS = [
  "order",
  "invoice",
  "batch",
  "sku",
  "tracking",
  "reference",
  "ref",
  "ticket",
] as const;

const PAY_KEYWORDS = ["月薪", "年薪", "底薪", "工资", "薪酬", "薪资"] as const;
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
const ZH_DEPT_EXACT_KEYWORDS = ["部门", "团队", "事业群"] as const;
const ZH_DEPT_SUFFIXES = ["中心", "部", "组", "处", "科"] as const;
const PAY_UNIT_SUFFIXES = ["万元", "万", "元", "k", "K", "w", "W"] as const;

function isAsciiDigit(cp: number): boolean {
  return cp >= 48 && cp <= 57;
}

function isAsciiWordChar(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95;
}

function isCjkIdeograph(cp: number): boolean {
  return cp >= 0x3400 && cp <= 0x9fff;
}

/**
 * Fold only single-code-unit fullwidth ASCII digits and punctuation so every UTF-16 offset
 * maps 1:1 back to the untouched original string.
 */
function foldFullWidthSingleCodeUnits(body: string): string {
  let out = "";
  let changed = false;
  for (let i = 0; i < body.length; i++) {
    const cp = body.charCodeAt(i);
    if (
      (cp >= 0xff10 && cp <= 0xff19) ||
      cp === 0xff0b ||
      cp === 0xff0d ||
      cp === 0xff20 ||
      cp === 0xff0e ||
      cp === 0xff38 ||
      cp === 0xff58
    ) {
      if (!changed) {
        out = body.slice(0, i);
        changed = true;
      }
      out += String.fromCharCode(cp - 0xfee0);
    } else if (changed) {
      out += body[i];
    }
  }
  return changed ? out : body;
}

function hasDisqualifyingContinuation(tail: string, checkEnglishCurrency = false): boolean {
  if (!tail) return false;
  if (ASCII_CONTINUATION_RE.test(tail)) return true;
  if (tail.charCodeAt(0) === 0xff0c && tail.length > 1 && isAsciiDigit(tail.charCodeAt(1))) {
    return true;
  }
  let idx = 0;
  while (idx < tail.length && (tail[idx] === " " || tail[idx] === "\t")) idx++;
  const rest = tail.slice(idx);
  for (const unit of CONTINUATION_UNITS) {
    if (rest.startsWith(unit)) return true;
  }
  if (checkEnglishCurrency) {
    const lowerRest = rest.toLowerCase();
    for (const unit of EN_CURRENCY_UNITS) {
      if (
        lowerRest.startsWith(unit) &&
        (lowerRest.length === unit.length || !isAsciiWordChar(lowerRest.charCodeAt(unit.length)))
      ) {
        return true;
      }
    }
  }
  return false;
}

const TRAILING_LABEL_WRAPPER_CHARS = new Set([
  " ",
  "\t",
  '"',
  "'",
  "`",
  "*",
  "_",
  "|",
  ",",
  "(",
  "\uff08",
  "[",
  "\u3010",
]);

const LABEL_CONNECTOR_CHARS = new Set([":", "\uff1a", "\u4e3a", "\u662f", "=", "#"]);

function extractSameLineContextBefore(source: string, index: number, maxLookback = 42): string {
  const start = Math.max(0, index - maxLookback);
  let slice = source.slice(start, index);
  const lastCr = slice.lastIndexOf("\r");
  const lastLf = slice.lastIndexOf("\n");
  const nl = Math.max(lastCr, lastLf);
  if (nl >= 0) slice = slice.slice(nl + 1);
  // Strip trailing formatting/structural delimiters (quotes, Markdown bold/code/table, CSV, brackets),
  // optional label connector (:, ：, 为, 是, =, #), and trailing delimiters/whitespace again.
  let end = slice.length;
  while (end > 0 && TRAILING_LABEL_WRAPPER_CHARS.has(slice[end - 1]!)) end--;
  if (end > 0 && LABEL_CONNECTOR_CHARS.has(slice[end - 1]!)) {
    end--;
    while (end > 0 && TRAILING_LABEL_WRAPPER_CHARS.has(slice[end - 1]!)) end--;
  }
  return slice.slice(0, end);
}

function endsWithAnyLabel(
  prefix: string,
  zhLabels: readonly string[],
  enLabels: readonly string[] = []
): boolean {
  for (const label of zhLabels) {
    if (prefix.endsWith(label)) return true;
  }
  if (enLabels.length > 0) {
    const lower = prefix.toLowerCase();
    for (const label of enLabels) {
      if (lower.endsWith(label)) {
        const beforeIdx = lower.length - label.length - 1;
        if (beforeIdx < 0 || !isAsciiWordChar(lower.charCodeAt(beforeIdx))) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Validate an 18-digit Mainland China Resident ID (province, calendar birth date, ISO 7064 MOD 11-2).
 */
export function isValidZhResidentId(value: string): boolean {
  if (value.length !== 18) return false;
  if (
    !/^(?:1[1-5]|2[1-3]|3[1-7]|4[1-6]|5[0-4]|6[1-5]|71|8[12])/.test(value) ||
    value.slice(2, 6) === "0000" ||
    value.slice(14, 17) === "000"
  ) {
    return false;
  }
  const birth = value.slice(6, 14);
  if (!/^\d{8}$/.test(birth)) return false;
  const date = new Date(
    Date.UTC(Number(birth.slice(0, 4)), Number(birth.slice(4, 6)) - 1, Number(birth.slice(6, 8)))
  );
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10).replaceAll("-", "") !== birth) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += weights[i]! * Number(value[i]);
  }
  return "10X98765432"[sum % 11] === value[17]!.toUpperCase();
}

/**
 * Validate a 13-19 digit payment card number via the Luhn algorithm (rejecting uniform digits).
 */
export function isValidLuhnCard(value: string): boolean {
  const digits = value.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1, dbl = false; i >= 0; i--, dbl = !dbl) {
    const n = Number(digits[i]) * (dbl ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

function isValidIpv4Octet(octet: string): boolean {
  if (!octet || octet.length > 3) return false;
  if (octet.length > 1 && octet.startsWith("0")) return false;
  const n = Number(octet);
  return Number.isInteger(n) && n >= 0 && n <= 255;
}

function isValidUsSsnParts(area: string, group: string, serial: string): boolean {
  if (area === "000" || area === "666" || area.startsWith("9")) return false;
  if (group === "00" || serial === "0000") return false;
  return true;
}

function hasZhDepartmentMention(row: string): boolean {
  if (ZH_DEPT_EXACT_KEYWORDS.some((kw) => row.includes(kw))) return true;
  for (const suffix of ZH_DEPT_SUFFIXES) {
    let idx = row.indexOf(suffix);
    while (idx >= 0) {
      let cjkCount = 0;
      for (let pos = idx - 1; pos >= 0 && cjkCount < 12; pos--) {
        if (isCjkIdeograph(row.charCodeAt(pos))) {
          cjkCount++;
        } else {
          break;
        }
      }
      if (cjkCount >= 2) return true;
      idx = row.indexOf(suffix, idx + suffix.length);
    }
  }
  return false;
}

function splitSentenceSegments(text: string): Array<{ text: string; start: number }> {
  const segments: Array<{ text: string; start: number }> = [];
  let segStart = 0;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i]! : "\n";
    if (
      ch === "\r" ||
      ch === "\n" ||
      ch === "!" ||
      ch === "?" ||
      ch === "\u3002" ||
      ch === "\uff01" ||
      ch === "\uff1f"
    ) {
      if (i > segStart) {
        segments.push({ text: text.slice(segStart, i), start: segStart });
      }
      segStart = i + 1;
    }
  }
  return segments;
}

function findZhLinkedPay(source: string): GlobalPiiLocation[] {
  if (!PAY_KEYWORDS.some((kw) => source.includes(kw))) return [];
  const found: GlobalPiiLocation[] = [];
  for (const seg of splitSentenceSegments(source)) {
    const row = seg.text;
    if (
      row.length > 400 ||
      PAY_AGGREGATE_KEYWORDS.some((kw) => row.includes(kw)) ||
      !hasZhDepartmentMention(row) ||
      !PAY_ROLE_KEYWORDS.some((kw) => row.includes(kw))
    ) {
      continue;
    }
    const rowNormalizedComma = row.replaceAll("\uff0c", ",");
    for (const kw of PAY_KEYWORDS) {
      let pos = row.indexOf(kw);
      while (pos >= 0) {
        let cur = pos + kw.length;
        if (cur < row.length) {
          const connector = row[cur]!;
          if (
            connector === "\u4e3a" ||
            connector === "\u662f" ||
            connector === ":" ||
            connector === "\uff1a"
          ) {
            cur++;
          }
        }
        while (cur < row.length && (row[cur] === " " || row[cur] === "\t")) cur++;
        if (row.startsWith("人民币", cur)) {
          cur += 3;
        } else if (cur < row.length && (row[cur] === "\u00a5" || row[cur] === "\uffe5")) {
          cur++;
        }
        while (cur < row.length && (row[cur] === " " || row[cur] === "\t")) cur++;

        const numMatch = PAY_AMOUNT_PREFIX_RE.exec(rowNormalizedComma.slice(cur));
        if (numMatch) {
          const numStart = cur;
          let valueEnd = cur + numMatch[1]!.length;
          let unitCheckPos = valueEnd;
          while (unitCheckPos < row.length && (row[unitCheckPos] === " " || row[unitCheckPos] === "\t")) {
            unitCheckPos++;
          }
          let matchedUnit = "";
          for (const unit of PAY_UNIT_SUFFIXES) {
            if (row.startsWith(unit, unitCheckPos)) {
              matchedUnit = unit;
              valueEnd = unitCheckPos + unit.length;
              break;
            }
          }
          const nextChar = valueEnd < row.length ? row[valueEnd]! : "";
          const blockedNext =
            nextChar !== "" &&
            (isAsciiDigit(nextChar.charCodeAt(0)) ||
              nextChar === "." ||
              nextChar === "%" ||
              nextChar === "\uff05" ||
              nextChar === "~" ||
              nextChar === "\uff5e" ||
              nextChar === "-" ||
              nextChar === "\u81f3" ||
              nextChar === "\u5230");
          const rawValue = row.slice(numStart, valueEnd).trimEnd();
          if (!blockedNext && (matchedUnit !== "" || rawValue.length >= 4)) {
            found.push({
              kind: "linked_pay",
              start: seg.start + numStart,
              end: seg.start + numStart + rawValue.length,
              line: 1,
            });
          }
        }
        pos = row.indexOf(kw, pos + kw.length);
      }
    }
  }
  return found;
}

function finalizeLocations(body: string, rawLocations: GlobalPiiLocation[]): GlobalPiiLocation[] {
  let position = 0;
  let line = 1;
  return rawLocations
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter((item) => {
      if (item.start < position) return false;
      line += body.slice(position, item.start).match(/\r\n?|\n/g)?.length ?? 0;
      item.line = line;
      position = item.end;
      return true;
    });
}

function collectGlobalPii(
  body: string,
  ruleset: GlobalPiiRuleset,
  legacyCompat = false
): GlobalPiiLocation[] {
  const source = foldFullWidthSingleCodeUnits(body);
  const locations: GlobalPiiLocation[] = [];
  const hasZhPack = ruleset.regionalPacks.includes("zh-CN");
  const hasUsPack = ruleset.regionalPacks.includes("en-US");

  if (hasZhPack) {
    locations.push(...findZhLinkedPay(source));
  }

  if (ruleset.enableApiSecrets) {
    for (const pattern of API_SECRET_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        const value = match[1];
        if (!value) continue;
        const end = match.index + match[0].length;
        locations.push({ kind: "api_secret", start: end - value.length, end, line: 1 });
      }
    }
  }

  if (ruleset.enableEmails && source.includes("@")) {
    for (const match of source.matchAll(EMAIL_RE)) {
      const value = match[1];
      if (!value || value.length > 254 || value.includes("..") || value.includes(".@")) continue;
      const end = match.index + match[0].length;
      locations.push({ kind: "email", start: end - value.length, end, line: 1 });
    }
  }

  if (hasZhPack) {
    for (const match of source.matchAll(ZH_CONTACT_RE)) {
      const value = match[1];
      if (!value) continue;
      const end = match.index + match[0].length;
      if (hasDisqualifyingContinuation(source.slice(end))) continue;
      const prefix = extractSameLineContextBefore(source, match.index);
      if (!endsWithAnyLabel(prefix, ZH_CONTACT_LABELS, legacyCompat ? [] : EN_CONTACT_LABELS)) continue;
      locations.push({
        kind: value.startsWith("0") ? "landline" : "phone",
        start: match.index,
        end,
        line: 1,
      });
    }

    for (const match of source.matchAll(ZH_RESIDENT_ID_RE)) {
      const value = match[1];
      if (!value || !isValidZhResidentId(value)) continue;
      const end = match.index + match[0].length;
      if (hasDisqualifyingContinuation(source.slice(end))) continue;
      const prefix = extractSameLineContextBefore(source, match.index);
      if (!endsWithAnyLabel(prefix, ZH_ID_LABELS, legacyCompat ? [] : EN_ID_LABELS)) continue;
      locations.push({ kind: "national_id", start: match.index, end, line: 1 });
    }
  }

  if (ruleset.enableInternationalPhones && source.includes("+")) {
    for (const match of source.matchAll(E164_PHONE_RE)) {
      const value = match[1];
      if (!value || /--|\s\s|- | -/.test(value)) continue;
      const digits = value.slice(1).replace(/[ -]/g, "");
      if (digits.length < 8 || digits.length > 15) continue;
      const end = match.index + match[0].length;
      if (hasDisqualifyingContinuation(source.slice(end))) continue;
      locations.push({ kind: "phone", start: match.index, end, line: 1 });
    }
  }

  if (ruleset.enablePaymentCards) {
    for (const match of source.matchAll(PAYMENT_CARD_RE)) {
      const value = match[1];
      if (!value) continue;
      const digits = value.replace(/[ -]/g, "");
      if (legacyCompat && digits.length < 15) continue;
      if (!isValidLuhnCard(value)) continue;
      const end = match.index + match[0].length;
      if (hasDisqualifyingContinuation(source.slice(end), !legacyCompat)) continue;
      const prefix = extractSameLineContextBefore(source, match.index);
      const hasCardLabel = endsWithAnyLabel(prefix, ZH_CARD_LABELS, legacyCompat ? [] : EN_CARD_LABELS);
      if (hasCardLabel) {
        locations.push({ kind: "payment_card", start: match.index, end, line: 1 });
        continue;
      }
      if (
        ruleset.allowUnlabeledPaymentCards &&
        !endsWithAnyLabel(prefix, ZH_NEGATIVE_ORDER_LABELS, EN_NEGATIVE_ORDER_LABELS)
      ) {
        locations.push({ kind: "payment_card", start: match.index, end, line: 1 });
      }
    }
  }

  if (ruleset.enableIpv4 && source.includes(".")) {
    for (const match of source.matchAll(IPV4_RE)) {
      if (
        !isValidIpv4Octet(match[1]!) ||
        !isValidIpv4Octet(match[2]!) ||
        !isValidIpv4Octet(match[3]!) ||
        !isValidIpv4Octet(match[4]!)
      ) {
        continue;
      }
      const end = match.index + match[0].length;
      locations.push({ kind: "ipv4", start: match.index, end, line: 1 });
    }
  }

  if (hasUsPack && source.includes("-")) {
    for (const match of source.matchAll(US_SSN_RE)) {
      if (!isValidUsSsnParts(match[1]!, match[2]!, match[3]!)) continue;
      const end = match.index + match[0].length;
      if (hasDisqualifyingContinuation(source.slice(end))) continue;
      const prefix = extractSameLineContextBefore(source, match.index);
      if (!endsWithAnyLabel(prefix, ZH_SSN_LABELS, EN_SSN_LABELS)) continue;
      locations.push({ kind: "ssn", start: match.index, end, line: 1 });
    }
  }

  return finalizeLocations(body, locations);
}

/**
 * Scan text for global & regional PII locations without retaining any sensitive excerpts.
 */
export function findGlobalPiiRedactions(
  body: string,
  overrides?: Partial<GlobalPiiRuleset>
): GlobalPiiLocation[] {
  const ruleset: GlobalPiiRuleset = { ...DEFAULT_GLOBAL_PII_RULESET, ...overrides };
  return collectGlobalPii(body, ruleset, false);
}

/**
 * Produce a masked preview string and span metadata using the active global + regional ruleset.
 */
export function redactGlobalPii(
  body: string,
  overrides?: Partial<GlobalPiiRuleset>
): GlobalPiiRedactionResult | undefined {
  const ruleset: GlobalPiiRuleset = { ...DEFAULT_GLOBAL_PII_RULESET, ...overrides };
  const locations = collectGlobalPii(body, ruleset, false);
  if (!locations.length) return undefined;
  const labels = ruleset.locale === "zh-CN" ? ZH_MASK_LABELS : EN_MASK_LABELS;
  let position = 0;
  const parts: string[] = [];
  for (const { kind, start, end } of locations) {
    parts.push(body.slice(position, start), labels[kind]);
    position = end;
  }
  parts.push(body.slice(position));
  return { locations, masked: parts.join("") };
}

/**
 * Backward-compatible zh-CN redaction location scanner preserving exact span semantics.
 */
export function findRedactions(body: string): LegacyZhLocation[] {
  const locations = collectGlobalPii(body, ZH_CN_COMPAT_RULESET, true);
  const out: LegacyZhLocation[] = [];
  for (const loc of locations) {
    const legacyKind = KIND_TO_LEGACY_ZH[loc.kind];
    if (legacyKind) {
      out.push({ kind: legacyKind, start: loc.start, end: loc.end, line: loc.line });
    }
  }
  return out;
}

/**
 * Backward-compatible zh-CN redaction preview builder (`〔<kind>遮盖〕`).
 */
export function redactionPreview(
  body: string
): { locations: LegacyZhLocation[]; masked: string } | undefined {
  const locations = findRedactions(body);
  if (!locations.length) return undefined;
  let position = 0;
  const parts: string[] = [];
  for (const { kind, start, end } of locations) {
    parts.push(body.slice(position, start), "〔" + kind + "遮盖〕");
    position = end;
  }
  parts.push(body.slice(position));
  return { locations, masked: parts.join("") };
}

/**
 * Backward-compatible zh-CN redaction summary formatter.
 */
export function redactionSummary(locations: readonly LegacyZhLocation[]): string {
  const rows = [...new Set(locations.map((item) => "第 " + item.line + " 行" + item.kind))];
  const linked = locations.some((item) => item.kind === "个人薪酬");
  const shown = rows.slice(0, 3);
  if (linked && !shown.some((row) => row.includes("个人薪酬"))) {
    const linkedRow = rows.find((row) => row.includes("个人薪酬"));
    if (linkedRow) shown[2] = linkedRow;
  }
  return (
    shown.join("、") +
    (locations.length > shown.length ? "等 " + locations.length + " 处" : "") +
    (linked ? "。部门、岗位和薪酬组合后，即使没有姓名也可能识别个人" : "")
  );
}
