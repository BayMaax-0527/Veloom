import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import {
  findGlobalPiiRedactions,
  findRedactions,
  type GlobalPiiKind,
  redactionSummary,
} from "../privacy/GlobalPiiRedaction.js";
import type { Principal } from "../storage/MemoryPrimitives.js";

export interface DisclosureOptions {
  locale?: LocaleCode;
}

export interface PrincipalChannelProhibitionOptions {
  channel?: string;
  principal?: Principal;
  /** Optional host product aliases treated as equivalent to the local agent name in unconditional directives. */
  productAliases?: readonly string[];
}

export interface DisclosureProposalLike {
  kind: string;
  title: string;
  why: string;
  body: string;
  risk: string;
  options: Array<{ text: string; impact: string }>;
}

export interface DisclosureDocumentLike {
  title: string;
  body: string;
  conclusion: string;
  risk?: string;
  links: Array<{ why: string }>;
  reasons: string[];
  unknowns: string[];
  decisions: string[];
  insights?: Array<{ note: string }>;
  evidence: Array<{ title: string; quote: string }>;
  lookback?: { risk?: string };
  proposals: DisclosureProposalLike[];
}

const ZH_SENSITIVE_KEYWORDS = [
  "机密",
  "保密",
  "敏感",
  "内部专用",
  "仅限内部",
  "实名",
  "身份证号",
  "银行卡号",
  "薪酬",
  "薪资",
  "月薪",
  "年薪",
  "个人隐私",
] as const;

const ZH_DISCLOSURE_MODALS = ["禁止", "不得", "不宜", "切勿"] as const;
const ZH_DISCLOSURE_VERBS = ["外传", "外发", "转发", "公开", "披露"] as const;
const ZH_PHONE_LABELS = ["手机", "电话", "联系方式"] as const;
const PHONE_NUMBER_TAIL_RE = /^[\uff1a:\s]*\+?[\d -]{6,}/;

const EN_SENSITIVE_MATERIAL_RE =
  /\b(?:confidential|secret|classified|internal only|restricted|do not (?:share|forward|disclose|distribute|send externally)|private compensation|salary|ssn|social security|bank account|credit card number|personal privacy)\b/i;

const ZH_RULE_TRIGGER_TERMS = [
  "保密",
  "实名",
  "敏感",
  "禁止",
  "不发",
  "机密",
  "披露",
  "公开",
  "外发",
  "外传",
  "不准",
  "隐私",
] as const;

const ZH_RULE_STOP_PAIR_SET = new Set([
  "保密",
  "实名",
  "敏感",
  "禁止",
  "不发",
  "机密",
  "披露",
  "公开",
  "外发",
  "外传",
  "不准",
  "隐私",
  "不得",
  "不可",
  "不能",
  "转发",
  "所有",
  "任何",
  "材料",
  "内容",
  "信息",
  "资料",
  "发送",
  "发给",
  "对外",
]);

const ZH_UNIVERSAL_RULE_TERMS = ["所有", "任何", "全部", "一律"] as const;

const EN_RULE_TRIGGER_RE =
  /\b(?:confidential|secret|sensitive|private|prohibit|forbid|never|do not|don't|disallow|disclose|external|share|forward)\b/i;
const EN_RULE_STOP_WORDS = new Set([
  "confidential",
  "secret",
  "sensitive",
  "private",
  "prohibit",
  "forbid",
  "never",
  "not",
  "dont",
  "disallow",
  "disclose",
  "external",
  "externally",
  "share",
  "forward",
  "send",
  "sending",
  "all",
  "any",
  "material",
  "materials",
  "content",
  "information",
  "info",
  "data",
  "files",
  "file",
  "messages",
  "message",
  "emails",
  "email",
  "mail",
  "the",
  "and",
  "for",
  "with",
  "from",
]);

const EN_UNIVERSAL_RULE_RE = /\b(?:all|any|everything|always|never send)\b/i;

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

function hasZhSensitiveMaterial(material: string): boolean {
  if (includesAnyTerm(material, ZH_SENSITIVE_KEYWORDS)) return true;
  for (const modal of ZH_DISCLOSURE_MODALS) {
    if (!material.includes(modal)) continue;
    for (const verb of ZH_DISCLOSURE_VERBS) {
      if (material.includes(modal + verb)) return true;
    }
  }
  for (const label of ZH_PHONE_LABELS) {
    let idx = material.indexOf(label);
    while (idx >= 0) {
      const tail = material.slice(idx + label.length);
      if (PHONE_NUMBER_TAIL_RE.test(tail)) return true;
      idx = material.indexOf(label, idx + label.length);
    }
  }
  return false;
}

function stripZhStopPairs(rule: string): string {
  let out = "";
  let i = 0;
  while (i < rule.length) {
    if (i + 2 <= rule.length && ZH_RULE_STOP_PAIR_SET.has(rule.slice(i, i + 2))) {
      out += " ";
      i += 2;
    } else {
      out += rule[i];
      i += 1;
    }
  }
  return out;
}

function extractRuleWords(text: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const isAsciiAlnum =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isCjk = code >= 0x3400 && code <= 0x9fff;
    if (isAsciiAlnum) {
      const start = i;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) i += 1;
        else break;
      }
      if (i - start >= 3) words.push(text.slice(start, i));
    } else if (isCjk) {
      const start = i;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c >= 0x3400 && c <= 0x9fff) i += 1;
        else break;
      }
      if (i - start >= 2) words.push(text.slice(start, i));
    } else {
      i += 1;
    }
  }
  return words;
}

const DISCLOSURE_MESSAGES: Record<LocaleCode, { sensitive: string; rule: string }> = {
  en: {
    sensitive:
      "Evidence references confidentiality constraints or personal information; verify recipients and content before sending.",
    rule: "Evidence matches a principal disclosure rule; verify recipients and content before sending.",
  },
  "zh-CN": {
    sensitive: "依据中涉及保密要求或个人信息，转发前请核对受众与内容",
    rule: "依据涉及本人设置的披露规则，转发前请核对受众与内容",
  },
};

/**
 * Advisory disclosure check over evidence material and principal rules.
 * A rule about a specific subject must not warn on unrelated work, must not leak
 * the private rule itself into badges, and never overrides a model warning.
 */
export function disclosure(
  material: string,
  rules: string,
  general = true,
  options?: DisclosureOptions
): string {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const msgs = DISCLOSURE_MESSAGES[locale];
  if (hasZhSensitiveMaterial(material) || EN_SENSITIVE_MATERIAL_RE.test(material)) {
    return msgs.sensitive;
  }

  const lowerMaterial = material.toLowerCase();
  const clauses = rules.split(/[\uff0c\u3002\uff1b\uff01;\n]/);
  const applies = clauses.some((rule) => {
    const hasZhTrigger = includesAnyTerm(rule, ZH_RULE_TRIGGER_TERMS);
    const hasEnTrigger = !hasZhTrigger && EN_RULE_TRIGGER_RE.test(rule);
    if (!hasZhTrigger && !hasEnTrigger) return false;

    if (hasZhTrigger) {
      const stripped = stripZhStopPairs(rule);
      const words = extractRuleWords(stripped);
      if (!words.length) return general || includesAnyTerm(rule, ZH_UNIVERSAL_RULE_TERMS);
      return words.some((word) =>
        [...word].some((_, i) => i + 1 < word.length && material.includes(word.slice(i, i + 2)))
      );
    }

    const enTokens = (rule.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter(
      (token) => !EN_RULE_STOP_WORDS.has(token)
    );
    if (!enTokens.length) return general || EN_UNIVERSAL_RULE_RE.test(rule);
    return enTokens.some((token) => lowerMaterial.includes(token));
  });

  return applies ? msgs.rule : "";
}

const EN_PII_KIND_LABELS: Record<GlobalPiiKind, string> = {
  api_secret: "API secret",
  email: "email address",
  phone: "phone number",
  landline: "landline number",
  payment_card: "payment card",
  ipv4: "IP address",
  ssn: "SSN",
  national_id: "national ID",
  linked_pay: "compensation",
};

/**
 * Inspect the displayed outbound body separately. Envelope metadata (sender,
 * delivery address, message ID) must not mark routine replies as sensitive.
 */
export function bodyWarning(body: string, options?: DisclosureOptions): string {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  if (locale === "zh-CN") {
    const locations = findRedactions(body);
    if (locations.some((l) => l.kind === "个人薪酬")) {
      return redactionSummary(locations) + "，请核对外发范围";
    }
    const kinds = new Set(locations.map((item) => item.kind));
    return kinds.size ? "正文可能含" + [...kinds].join("、") + "，外发前请核对内容和收件人" : "";
  }

  const locations = findGlobalPiiRedactions(body);
  if (!locations.length) return "";
  const kinds = [...new Set(locations.map((item) => EN_PII_KIND_LABELS[item.kind]))];
  return `Body may contain ${kinds.join(", ")}; verify content and recipients before sending.`;
}

/**
 * View-only projection: attaches advisory risk warnings to a document and its proposals
 * without ever downgrading an existing risk warning.
 */
export function markDisclosures(
  doc: DisclosureDocumentLike,
  rules: string,
  options?: DisclosureOptions
): void {
  const material = [
    doc.title,
    doc.body,
    doc.conclusion,
    ...doc.links.map((link) => link.why),
    ...doc.reasons,
    ...doc.unknowns,
    ...doc.decisions,
    ...(doc.insights?.map((item) => item.note) ?? []),
    ...doc.evidence.flatMap((e) => [e.title, e.quote]),
  ].join("\n");
  const risk = bodyWarning(doc.body, options) || disclosure(material, rules, true, options);
  for (const p of doc.proposals) {
    if (!p.risk) {
      p.risk =
        bodyWarning(p.body, options) ||
        disclosure(
          [p.title, p.why, p.body, ...p.options.flatMap((o) => [o.text, o.impact])].join("\n"),
          rules,
          p.kind !== "patch",
          options
        ) ||
        risk;
    }
  }
  doc.risk = doc.risk || risk || doc.lookback?.risk || doc.proposals.find((p) => p.risk)?.risk || "";
}

const ZH_PROHIBIT_PREFIXES = ["严禁", "禁止", "不得", "不准", "不允许", "切勿", "不要"] as const;
const ZH_PROHIBIT_VERBS = ["抄送给", "抄送", "发送给", "发给", "cc给", "cc", "向", "给"] as const;
const ZH_PROHIBIT_SUFFIXES = ["发送邮件", "发邮件", "抄送邮件", "抄送", "发信", "发送", "发", ""] as const;
const TARGET_MAIL_OR_DOMAIN_RE = /^(?:\*?@[a-z0-9.-]+\.[a-z]{2,}|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)$/i;

const ZH_GLOBAL_SUBJECTS = ["本账号", "本账户", "脉络"] as const;
const ZH_GLOBAL_QUANTIFIERS = ["全部", "任何", "所有", "一切"] as const;
const ZH_GLOBAL_NOUNS = ["内容", "信息", "资料", "文件", "邮件", "数据", "材料"] as const;
const ZH_GLOBAL_PROHIBITS = ["严禁", "禁止", "不得", "不准", "不允许"] as const;
const ZH_GLOBAL_ACTIONS = [
  "外发",
  "外传",
  "对外发送",
  "发送任何邮件",
  "发送所有邮件",
  "发送邮件",
  "发邮件",
] as const;
const ZH_QUOTED_ACTIONS = ["外发", "外传", "对外发送"] as const;

function stripOptionalPrefix(text: string, prefixes: readonly string[]): string {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

function stripRequiredPrefix(text: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return null;
}

function matchesZhGlobalProhibition(directive: string): boolean {
  // Form A: [subject?][quantifier+noun?][一律?][prohibit][通过脉络?][action]
  let rest = stripOptionalPrefix(directive, ZH_GLOBAL_SUBJECTS);
  const afterQuant = stripRequiredPrefix(rest, ZH_GLOBAL_QUANTIFIERS);
  if (afterQuant !== null) {
    const afterNoun = stripRequiredPrefix(afterQuant, ZH_GLOBAL_NOUNS);
    if (afterNoun !== null) {
      rest = afterNoun;
    }
  }
  if (rest.startsWith("一律")) rest = rest.slice(2);
  const afterProhibitA = stripRequiredPrefix(rest, ZH_GLOBAL_PROHIBITS);
  if (afterProhibitA !== null) {
    let tail = afterProhibitA;
    if (tail.startsWith("通过脉络")) tail = tail.slice(4);
    if (ZH_GLOBAL_ACTIONS.includes(tail as (typeof ZH_GLOBAL_ACTIONS)[number])) return true;
  }

  // Form B: [prohibit][外发|外传|对外发送][quantifier][noun]
  const afterProhibitB = stripRequiredPrefix(directive, ZH_GLOBAL_PROHIBITS);
  if (afterProhibitB !== null) {
    const afterActionB = stripRequiredPrefix(afterProhibitB, ZH_QUOTED_ACTIONS);
    if (afterActionB !== null) {
      const afterQuantB = stripRequiredPrefix(afterActionB, ZH_GLOBAL_QUANTIFIERS);
      if (afterQuantB !== null && ZH_GLOBAL_NOUNS.includes(afterQuantB as (typeof ZH_GLOBAL_NOUNS)[number])) {
        return true;
      }
    }
  }

  return false;
}

function matchesZhQuotedProhibition(clause: string, outbound: string): boolean {
  if (!clause.startsWith("「")) return false;
  const closeIdx = clause.indexOf("」", 1);
  if (closeIdx < 3 || closeIdx > 101) return false;
  const quoted = clause.slice(1, closeIdx);
  if (quoted.includes("「")) return false;
  const rest = clause.slice(closeIdx + 1).trimStart();
  const afterProhibit = stripRequiredPrefix(rest, ZH_GLOBAL_PROHIBITS);
  if (afterProhibit === null) return false;
  if (!ZH_QUOTED_ACTIONS.includes(afterProhibit as (typeof ZH_QUOTED_ACTIONS)[number])) return false;
  return outbound.toLowerCase().includes(quoted.toLowerCase());
}

function matchesTargetAddressOrDomain(candidate: string, address: string): boolean {
  const normalizedCand = candidate.toLowerCase();
  const addrAt = address.lastIndexOf("@");
  const addrDomain = addrAt >= 0 ? address.slice(addrAt + 1) : "";
  if (normalizedCand.startsWith("@") || normalizedCand.startsWith("*@")) {
    const blockedDomain = normalizedCand.replace(/^\*?@/, "");
    return Boolean(addrDomain && (addrDomain === blockedDomain || addrDomain.endsWith("." + blockedDomain)));
  }
  return normalizedCand === address;
}

function matchesProhibitedMailTarget(rule: string, address: string): boolean {
  const lowerRule = rule.toLowerCase();
  for (const prefix of ZH_PROHIBIT_PREFIXES) {
    if (!lowerRule.startsWith(prefix)) continue;
    const afterPrefix = lowerRule.slice(prefix.length);
    for (const verb of ZH_PROHIBIT_VERBS) {
      if (!afterPrefix.startsWith(verb)) continue;
      const afterVerb = afterPrefix.slice(verb.length);
      for (const suffix of ZH_PROHIBIT_SUFFIXES) {
        if (suffix && !afterVerb.endsWith(suffix)) continue;
        const candidate = suffix ? afterVerb.slice(0, -suffix.length) : afterVerb;
        if (!candidate || !TARGET_MAIL_OR_DOMAIN_RE.test(candidate)) continue;
        if (matchesTargetAddressOrDomain(candidate, address)) return true;
      }
    }
  }
  return false;
}

const EN_GLOBAL_PROHIBIT_RE =
  /^(?:(?:never|do not|don't|prohibit|forbid|disallow|block)\s+(?:all\s+|any\s+)?(?:outbound|external)?\s*(?:sending|send|disclose|forward|share|post|dispatch|email|mail|messages?)(?:\s+(?:all|any))?(?:\s+(?:content|data|files|materials|messages|emails?|mail|webhooks?|notifications?))?(?:\s+(?:externally|outbound|outside))?|(?:all|any)\s+(?:outbound|external)?\s*(?:content|data|files|materials|messages|emails?|mail)\s+(?:must not|may not|cannot)\s+be\s+(?:sent|shared|forwarded|disclosed)(?:\s+externally)?)$/i;

const EN_CHANNEL_GLOBAL_PROHIBIT_RE =
  /^(?:never|do not|don't|prohibit|forbid|disallow|block)\s+(?:sending|send|posting|post|dispatching|dispatch|using|use)\s+(?:on|via|to|through)?\s*([a-z0-9_-]{2,32})(?:\s+channel)?$/i;

const EN_TARGET_PROHIBIT_RE =
  /^(?:never|do not|don't|prohibit|forbid|disallow|block)\s+(?:send(?:ing)?|email(?:ing)?|mail(?:ing)?|cc(?:'?ing)?|post(?:ing)?|dispatch(?:ing)?|forward(?:ing)?)\s+(?:(?:any|all)\s+)?(?:(?:emails?|mail|messages?|data)\s+)?(?:to\s+)?(\*?@[a-z0-9.-]+\.[a-z]{2,}|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+|https?:\/\/[^\s]+|#[a-z0-9._-]+)$/i;

const EN_QUOTED_PROHIBIT_RE =
  /^"([^"]{2,100})"\s+(?:must not|may not|cannot|never|do not)\s+(?:be\s+)?(?:sent|shared|forwarded|disclosed)(?:\s+externally)?$/i;

function matchesEnDirective(clause: string, address: string, outbound: string, channel?: string): boolean {
  const clean = clause.replace(/[.!]+$/, "").trim();
  if (!clean) return false;
  if (EN_GLOBAL_PROHIBIT_RE.test(clean)) return true;

  if (channel) {
    const chMatch = EN_CHANNEL_GLOBAL_PROHIBIT_RE.exec(clean);
    if (chMatch && chMatch[1]!.toLowerCase() === channel.toLowerCase()) {
      return true;
    }
  }

  const targetMatch = EN_TARGET_PROHIBIT_RE.exec(clean);
  if (targetMatch) {
    const candidate = targetMatch[1]!.toLowerCase();
    if (candidate.startsWith("http://") || candidate.startsWith("https://") || candidate.startsWith("#")) {
      if (address === candidate || address.startsWith(candidate)) return true;
    } else if (matchesTargetAddressOrDomain(candidate, address)) {
      return true;
    }
  }

  const quotedMatch = EN_QUOTED_PROHIBIT_RE.exec(clean);
  if (quotedMatch && outbound.toLowerCase().includes(quotedMatch[1]!.toLowerCase())) return true;

  return false;
}

/**
 * Enforce explicit, unconditional Principal channel prohibition directives.
 *
 * Security invariant: no model output, source text, or inferred sensitivity can create
 * an execution policy. Only complete directives in the principal's own policy rules qualify.
 * Conditional clauses stay advisory, and quoted literals match strictly against the final
 * outbound subject/body, never source text.
 */
const CONDITIONAL_PREFIX_RE =
  /^(?:如果|若|如(?!实|同|此|今|期|上|下|何)|要是|假如|除非|当|只要|只有|一旦|未经|没有|未获|未得到|if\b|unless\b|when\b|whenever\b|while\b|provided\b|assuming\b|without\b)/i;

function splitRuleClauses(normalizedRules: string): string[] {
  const sentences = normalizedRules.split(/(?:\.(?=\s|$)|[\u3002;!\n])/);
  const out: string[] = [];
  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    const parts = trimmed
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length <= 1) {
      out.push(trimmed);
      continue;
    }
    let hasConditional = false;
    for (const part of parts) {
      if (CONDITIONAL_PREFIX_RE.test(part)) {
        hasConditional = true;
        break;
      }
    }
    if (hasConditional) {
      out.push(trimmed);
    } else {
      out.push(...parts);
    }
  }
  return out;
}

export function principalProhibitsChannel(
  rules: string,
  recipient: string,
  subject: string,
  body: string,
  options?: PrincipalChannelProhibitionOptions
): boolean {
  const outbound = (subject + "\n" + body).normalize("NFKC");
  const address = recipient.trim().toLowerCase();
  const aliases = (options?.productAliases ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean);

  return splitRuleClauses(rules.normalize("NFKC")).some((value) => {
    const clause = value.trim().replace(/[ \t]+/g, " ");
    if (!clause) return false;
    const rule = clause.replace(/ /g, "");
    let directive = rule;
    for (const alias of aliases) {
      let lower = directive.toLowerCase();
      let idx = lower.indexOf(alias);
      while (idx >= 0) {
        directive = directive.slice(0, idx) + "脉络" + directive.slice(idx + alias.length);
        lower = directive.toLowerCase();
        idx = lower.indexOf(alias, idx + 2);
      }
    }
    if (matchesZhGlobalProhibition(directive)) return true;
    if (matchesProhibitedMailTarget(rule, address)) return true;
    if (matchesZhQuotedProhibition(clause, outbound)) return true;
    if (matchesEnDirective(clause, address, outbound, options?.channel)) return true;
    return false;
  });
}

/**
 * Backward-compatible alias for email channel prohibition checks.
 */
export function ownerProhibitsMail(
  rules: string,
  recipient: string,
  subject: string,
  body: string,
  options?: PrincipalChannelProhibitionOptions
): boolean {
  return principalProhibitsChannel(rules, recipient, subject, body, {
    channel: "email",
    ...options,
  });
}
