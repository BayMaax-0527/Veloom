import { findGlobalPiiRedactions, findRedactions, redactGlobalPii } from "../privacy/Index.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { hasInternalSubdomainLabel, type ResearchTarget, targetHosts } from "./ResearchContract.js";

export interface ResearchFirewallOptions {
  /** Authoritative principal name / alias to protect from outbound leakage. */
  principalName?: string;
  /** Backward-compatible alias for `principalName`. */
  ownerName?: string;
  projectNames?: Iterable<string>;
  contactNames?: Iterable<string>;
  contactEmails?: Iterable<string>;
  extraBlockedTerms?: Iterable<string>;
}

export interface ResearchFirewallVerdict {
  allowed: boolean;
  reason?:
    | "pii_redaction"
    | "standalone_pii"
    | "high_entropy_token"
    | "private_host"
    | "local_private_lexicon";
  matchedTerm?: string;
}

export interface ResearchPrivateLexicon {
  asciiTokens: Set<string>;
  asciiPhrases: Set<string>;
  phrases: Set<string>;
  privateDomains: Set<string>;
}

const GENERIC_ASCII_BOILERPLATE = new Set([
  "readme",
  "license",
  "changelog",
  "index",
  "main",
  "package",
  "tsconfig",
  "dockerfile",
  "makefile",
  "notes",
  "summary",
  "report",
  "draft",
  "todo",
  "config",
  "info",
  "admin",
  "support",
  "service",
  "notice",
  "news",
  "noreply",
  "no-reply",
  "system",
  "http",
  "https",
  "form",
  "data",
  "file",
  "item",
  "list",
  "line",
  "page",
  "post",
  "site",
  "time",
  "date",
  "year",
  "week",
  "work",
  "home",
  "user",
  "name",
  "mail",
  "chat",
  "call",
  "help",
  "open",
  "save",
  "edit",
  "view",
  "show",
  "read",
  "send",
  "copy",
  "move",
  "test",
  "demo",
  "temp",
  "docs",
  "spec",
  "code",
  "repo",
  "base",
  "core",
  "util",
  "type",
  "text",
  "json",
  "yaml",
  "html",
  "project",
  "series",
  "phase",
  "group",
  "team",
  "plan",
  "meeting",
  "update",
  "review",
  "budget",
  "contract",
  "client",
  "vendor",
  "policy",
  "status",
  "final",
  "version",
  "public",
  "china",
  "global",
  "general",
  "office",
  "www",
  "smtp",
  "imap",
  "corp",
]);

const PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "yahoo.com",
  "yahoo.co.jp",
  "qq.com",
  "foxmail.com",
  "163.com",
  "126.com",
  "yeah.net",
  "sina.com",
  "sina.cn",
  "sohu.com",
  "aliyun.com",
  "139.com",
  "189.cn",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "zoho.com",
  "aol.com",
  "mail.com",
  "yandex.com",
  "gmx.com",
  "example.com",
  "example.org",
  "example.net",
]);

const COMMON_SLD_LABELS = new Set([
  "com",
  "net",
  "org",
  "edu",
  "gov",
  "mil",
  "int",
  "co",
  "ac",
  "ne",
  "or",
  "go",
]);

const PUBLIC_SAFE_STOPWORDS = new Set([
  "公告",
  "通知",
  "办法",
  "规定",
  "政策",
  "法规",
  "标准",
  "指南",
  "采购",
  "招标",
  "预算",
  "税务",
  "个税",
  "个人所得税",
  "海关",
  "央行",
  "财政",
  "国务院",
  "节假日",
  "放假",
  "调休",
  "台风",
  "暴雨",
  "预警",
  "航班",
  "高铁",
  "停航",
  "系统通知",
  "消息中心",
]);

const DOCUMENT_EXT_RE = /\.(?:md|mdx|txt|csv|tsv|rst|json|vmap|docx?|xlsx?|pptx?|pdf|eml)$/i;
const PURE_ASCII_RE = /^[a-z0-9._-]+$/;
const ASCII_PHRASE_RE = /^[a-z0-9._\-\s]+$/;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const STANDALONE_MOBILE_RE = /^(?:\+?86)?1[3-9]\d{9}$/;
const STANDALONE_ID_CARD_RE = /^\d{17}[\dxX]$/;
const HEX_SECRET_RE = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{10,}$/i;

const CJK_GENERIC_BIGRAMS = new Set([
  "我们",
  "他们",
  "项目",
  "方案",
  "会议",
  "公司",
  "合同",
  "报告",
  "时间",
  "工作",
  "系统",
  "文件",
  "客户",
  "产品",
  "问题",
  "进行",
  "需要",
  "可以",
  "关于",
  "今天",
  "明天",
  "邮件",
  "消息",
  "通知",
  "公告",
  "数据",
  "信息",
  "内容",
  "记录",
  "确认",
]);

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

function norm(raw: string | null | undefined): string {
  return (raw ?? "").normalize("NFKC").trim().toLowerCase();
}

function luhnLikeCard(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^[3-6]\d+$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1, dbl = false; i >= 0; i -= 1, dbl = !dbl) {
    const n = Number(digits[i]) * (dbl ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

export function shannonEntropy(token: string): number {
  if (!token.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHighEntropySingleSpan(token: string, allowLongPureAlpha = false): boolean {
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return false;
  if (!allowLongPureAlpha && token.length >= 21) return true;
  if (/\d{5}/.test(token)) return true;
  if (HEX_SECRET_RE.test(token)) return true;
  if (token.length < 10) return false;

  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /\d/.test(token);
  if (allowLongPureAlpha && token.length >= 21 && (hasDigit || (hasLower && hasUpper))) return true;
  const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit);

  let transitions = 0;
  const kindOf = (c: string) => (/\d/.test(c) ? 0 : /[A-Z]/.test(c) ? 1 : 2);
  for (let i = 1; i < token.length; i += 1) {
    if (kindOf(token[i]!) !== kindOf(token[i - 1]!)) transitions += 1;
  }
  if (hasDigit && (classCount >= 3 || transitions >= 3) && shannonEntropy(token) >= 3.15) {
    return true;
  }
  return classCount >= 3 && transitions >= 4 && shannonEntropy(token) >= 3.35;
}

export function isHighEntropySecretToken(rawToken: string): boolean {
  const token = rawToken.trim();
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) return false;
  if (!token.includes("-") && !token.includes("_")) {
    return isHighEntropySingleSpan(token, false);
  }
  const stripped = token.replace(/[-_]+/g, "");
  if (!stripped) return false;
  if (isHighEntropySingleSpan(stripped, true)) return true;
  const hasDigit = /\d/.test(stripped);
  if (token.length >= 21 && hasDigit && /[A-Za-z]/.test(stripped)) return true;
  return false;
}

function addLexiconTerm(lexicon: ResearchPrivateLexicon, raw: string | null | undefined): void {
  const cleaned = norm(raw).replace(/\s+/g, " ");
  if (!cleaned || cleaned === "*" || PUBLIC_SAFE_STOPWORDS.has(cleaned)) return;
  if (PURE_ASCII_RE.test(cleaned)) {
    if (cleaned.length >= 4 && !/^\d+$/.test(cleaned) && !GENERIC_ASCII_BOILERPLATE.has(cleaned)) {
      lexicon.asciiTokens.add(cleaned);
    }
    for (const part of cleaned.split(/[._-]+/)) {
      if (part.length >= 4 && !/^\d+$/.test(part) && !GENERIC_ASCII_BOILERPLATE.has(part)) {
        lexicon.asciiTokens.add(part);
      }
    }
    return;
  }
  if (ASCII_PHRASE_RE.test(cleaned)) {
    if (cleaned.length >= 4 && cleaned.length <= 64 && !GENERIC_ASCII_BOILERPLATE.has(cleaned)) {
      lexicon.asciiPhrases.add(cleaned);
    }
    for (const part of cleaned.split(/[\s._-]+/)) {
      if (part.length >= 4 && !/^\d+$/.test(part) && !GENERIC_ASCII_BOILERPLATE.has(part)) {
        lexicon.asciiTokens.add(part);
      }
    }
    return;
  }
  if (HAN_CHAR_RE.test(cleaned) && cleaned.length >= 2 && cleaned.length <= 48) {
    lexicon.phrases.add(cleaned);
    if (wordSegmenter) {
      for (const seg of wordSegmenter.segment(cleaned)) {
        if (!seg.isWordLike) continue;
        const word = seg.segment.trim();
        if (
          HAN_CHAR_RE.test(word) &&
          [...word].length >= 2 &&
          !PUBLIC_SAFE_STOPWORDS.has(word) &&
          !CJK_GENERIC_BIGRAMS.has(word)
        ) {
          lexicon.phrases.add(word);
        }
      }
      // Also capture adjacent 2-word CJK compounds (e.g. "星河"+"科技" -> "星河科技").
      const cjkWords = [...wordSegmenter.segment(cleaned)]
        .filter((s) => s.isWordLike && HAN_CHAR_RE.test(s.segment))
        .map((s) => s.segment.trim());
      for (let i = 0; i + 1 < cjkWords.length; i += 1) {
        const pair = cjkWords[i]! + cjkWords[i + 1]!;
        if ([...pair].length >= 3 && [...pair].length <= 16 && !PUBLIC_SAFE_STOPWORDS.has(pair)) {
          lexicon.phrases.add(pair);
        }
      }
    }
    for (const part of cleaned.split(/[\s._-]+/)) {
      if (
        PURE_ASCII_RE.test(part) &&
        part.length >= 5 &&
        !/^\d+$/.test(part) &&
        !GENERIC_ASCII_BOILERPLATE.has(part)
      ) {
        lexicon.asciiTokens.add(part);
      }
    }
  }
}

function addEmailIdentity(lexicon: ResearchPrivateLexicon, raw: string | null | undefined): void {
  const value = norm(raw);
  const atIdx = value.indexOf("@");
  if (atIdx <= 0) return;
  const local = value.slice(0, atIdx).replace(/^\*+|\*+$/g, "");
  if (local.length >= 3 && !GENERIC_ASCII_BOILERPLATE.has(local)) {
    lexicon.asciiTokens.add(local);
    for (const part of local.split(/[._+-]+/)) {
      if (part.length >= 4 && !/^\d+$/.test(part) && !GENERIC_ASCII_BOILERPLATE.has(part)) {
        lexicon.asciiTokens.add(part);
      }
    }
  }
  const domain = value.slice(atIdx + 1).replace(/^[*.]+|[*.]+$/g, "");
  if (domain && domain.includes(".") && !PUBLIC_EMAIL_DOMAINS.has(domain)) {
    lexicon.privateDomains.add(domain);
    const labels = domain.split(".").filter(Boolean);
    for (let i = 0; i < labels.length - 1; i += 1) {
      const lbl = labels[i]!;
      if (
        lbl.length >= 4 &&
        !/^\d+$/.test(lbl) &&
        !COMMON_SLD_LABELS.has(lbl) &&
        !GENERIC_ASCII_BOILERPLATE.has(lbl)
      ) {
        lexicon.asciiTokens.add(lbl);
      }
    }
  }
}

function addFilenameStem(lexicon: ResearchPrivateLexicon, rawPathOrTitle: string | null | undefined): void {
  const raw = (rawPathOrTitle ?? "").trim();
  if (!raw) return;
  const normalizedPath = raw.replaceAll("\\", "/");
  const base = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1);
  const stem = norm(base.replace(DOCUMENT_EXT_RE, ""));
  if (!stem || GENERIC_ASCII_BOILERPLATE.has(stem) || PUBLIC_SAFE_STOPWORDS.has(stem)) return;
  addLexiconTerm(lexicon, stem);
  for (const part of stem.split(/[\s_.-]+/)) {
    if (!part || GENERIC_ASCII_BOILERPLATE.has(part) || PUBLIC_SAFE_STOPWORDS.has(part)) continue;
    if (HAN_CHAR_RE.test(part) && part.length >= 3) lexicon.phrases.add(part);
    else if (PURE_ASCII_RE.test(part) && part.length >= 5 && !/^\d+$/.test(part)) {
      lexicon.asciiTokens.add(part);
    }
  }
}

function hasTable(driver: SyncSqliteDriver, tableName: string): boolean {
  return Boolean(
    driver.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(tableName)
  );
}

/**
 * Build a private-lexicon blocklist from `sources_cursor`, `originals`, `narrative_facts`,
 * and (when mounted) `work_items`, prioritizing `local_only` records so private terms
 * can never be evicted by ordinary workspace records.
 */
export function buildResearchPrivateLexicon(
  driver: SyncSqliteDriver | undefined,
  options: ResearchFirewallOptions = {}
): ResearchPrivateLexicon {
  const lexicon: ResearchPrivateLexicon = {
    asciiTokens: new Set<string>(),
    asciiPhrases: new Set<string>(),
    phrases: new Set<string>(),
    privateDomains: new Set<string>(),
  };

  addLexiconTerm(lexicon, options.principalName ?? options.ownerName);
  for (const p of options.projectNames ?? []) addLexiconTerm(lexicon, p);
  for (const c of options.contactNames ?? []) {
    if (c.includes("@")) addEmailIdentity(lexicon, c);
    else addLexiconTerm(lexicon, c);
  }
  for (const e of options.contactEmails ?? []) addEmailIdentity(lexicon, e);
  for (const extra of options.extraBlockedTerms ?? []) {
    if (extra.includes("@")) addEmailIdentity(lexicon, extra);
    addLexiconTerm(lexicon, extra);
  }

  if (!driver?.isOpen) return lexicon;

  if (hasTable(driver, "sources_cursor")) {
    for (const row of driver
      .prepare(
        "SELECT plan_cache_json FROM sources_cursor WHERE category IN ('workspace','temporary') AND plan_cache_json IS NOT NULL LIMIT 200"
      )
      .all<{ plan_cache_json?: string }>()) {
      try {
        const parsed = JSON.parse(String(row.plan_cache_json)) as { project?: unknown };
        if (typeof parsed.project === "string") addLexiconTerm(lexicon, parsed.project);
      } catch {
        // Ignore malformed cache JSON
      }
    }
  }

  if (hasTable(driver, "originals") && hasTable(driver, "sources_cursor")) {
    for (const row of driver
      .prepare(
        "SELECT o.title, o.locator FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.active=1 AND s.category IN ('workspace','temporary') AND s.access_tier!='local_only' ORDER BY o.observed_at DESC LIMIT 400"
      )
      .all<{ title?: string; locator?: string }>()) {
      addFilenameStem(lexicon, String(row.locator ?? ""));
      addFilenameStem(lexicon, String(row.title ?? ""));
    }

    for (const row of driver
      .prepare(
        "SELECT o.title, o.locator, o.actor_id, o.actor_name, o.recipient_scope, o.raw_text FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.active=1 AND s.access_tier='local_only' ORDER BY o.observed_at DESC LIMIT 500"
      )
      .all<{
        title?: string;
        locator?: string;
        actor_id?: string;
        actor_name?: string;
        recipient_scope?: string;
        raw_text?: string;
      }>()) {
      addLexiconTerm(lexicon, String(row.title ?? ""));
      addFilenameStem(lexicon, String(row.locator ?? ""));
      for (const field of [row.actor_id, row.actor_name]) {
        if (typeof field !== "string" || !field) continue;
        if (field.includes("@")) addEmailIdentity(lexicon, field);
        else if (field.length <= 32) addLexiconTerm(lexicon, field);
      }
      if (typeof row.recipient_scope === "string" && row.recipient_scope) {
        for (const recip of row.recipient_scope.split(/[,;]/)) {
          const cleanRecip = recip.trim();
          if (!cleanRecip) continue;
          if (cleanRecip.includes("@")) addEmailIdentity(lexicon, cleanRecip);
          else if (cleanRecip.length <= 32) addLexiconTerm(lexicon, cleanRecip);
        }
      }
      if (typeof row.raw_text === "string" && row.raw_text) {
        for (const m of row.raw_text.slice(0, 1000).matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) {
          addEmailIdentity(lexicon, m[0]);
        }
      }
    }

    for (const row of driver
      .prepare(
        "SELECT actor_id, actor_name, json_extract(metadata_json,'$.mail.senderName') AS sender_name, json_extract(metadata_json,'$.audience.email') AS audience_email FROM originals WHERE active=1 AND (actor_name<>'' OR actor_id<>'' OR metadata_json LIKE '%senderName%' OR metadata_json LIKE '%audience%') ORDER BY observed_at DESC LIMIT 400"
      )
      .all<{
        actor_id?: string;
        actor_name?: string;
        sender_name?: string;
        audience_email?: string;
      }>()) {
      for (const field of [row.actor_id, row.actor_name, row.sender_name, row.audience_email]) {
        if (typeof field !== "string" || !field) continue;
        if (field.includes("@")) addEmailIdentity(lexicon, field);
        else if (field.length <= 24) addLexiconTerm(lexicon, field);
      }
    }
  }

  if (hasTable(driver, "narrative_facts")) {
    for (const row of driver
      .prepare(
        `SELECT f.topic_key, f.scope_target FROM narrative_facts f
         WHERE f.recorded_until IS NULL AND EXISTS (
           SELECT 1 FROM json_each(f.citations_json) c
           LEFT JOIN originals o ON o.original_id = json_extract(c.value,'$.originalId')
           LEFT JOIN sources_cursor s ON s.source_id = COALESCE(json_extract(c.value,'$.sourceId'), o.source_id)
           WHERE s.access_tier = 'local_only'
         ) LIMIT 300`
      )
      .all<{ topic_key?: string; scope_target?: string }>()) {
      addLexiconTerm(lexicon, String(row.topic_key ?? ""));
      if (typeof row.scope_target === "string" && row.scope_target !== "*") {
        addLexiconTerm(lexicon, row.scope_target);
      }
    }
  }

  if (hasTable(driver, "work_items")) {
    for (const row of driver
      .prepare(
        "SELECT counterparty_id, counterparty_name FROM work_items WHERE counterparty_name<>'' OR counterparty_id<>'' ORDER BY updated_at DESC LIMIT 200"
      )
      .all<{ counterparty_id?: string; counterparty_name?: string }>()) {
      for (const field of [row.counterparty_id, row.counterparty_name]) {
        if (typeof field !== "string" || !field) continue;
        if (field.includes("@")) addEmailIdentity(lexicon, field);
        else if (field.length <= 24) addLexiconTerm(lexicon, field);
      }
    }

    for (const row of driver
      .prepare(
        `SELECT w.topic_key, w.title FROM work_items w
         WHERE EXISTS (
           SELECT 1 FROM json_each(w.citations_json) c
           LEFT JOIN originals o ON o.original_id = json_extract(c.value,'$.originalId')
           LEFT JOIN sources_cursor s ON s.source_id = COALESCE(json_extract(c.value,'$.sourceId'), o.source_id)
           WHERE s.access_tier = 'local_only'
         ) LIMIT 200`
      )
      .all<{ topic_key?: string; title?: string }>()) {
      addLexiconTerm(lexicon, String(row.topic_key ?? ""));
      addLexiconTerm(lexicon, String(row.title ?? ""));
    }
  }

  return lexicon;
}

function tokenizeQuery(terms: string): string[] {
  const out = new Set<string>();
  for (const raw of terms.split(/\s+/)) {
    const clean = norm(raw);
    if (!clean) continue;
    out.add(clean);
    for (const sub of clean.split("-")) {
      if (sub) out.add(sub);
    }
  }
  if (wordSegmenter) {
    for (const seg of wordSegmenter.segment(norm(terms))) {
      if (seg.isWordLike && seg.segment.trim()) out.add(seg.segment.trim());
    }
  }
  return [...out];
}

/**
 * Layer-1 deterministic outbound privacy firewall blocking PII (via `@loomer/core/privacy`),
 * internal/private hosts, high-entropy secrets, and any term derived from `local_only` or
 * private workspace/contact records.
 */
export function inspectOutboundResearchTarget(
  driver: SyncSqliteDriver | undefined,
  target: ResearchTarget,
  options: ResearchFirewallOptions = {}
): ResearchFirewallVerdict {
  const hosts = targetHosts(target);
  const rawTerms = target.terms.trim();
  const combined = [rawTerms, ...hosts].join(" ");

  if (
    findRedactions(rawTerms).length > 0 ||
    findRedactions(combined).length > 0 ||
    findGlobalPiiRedactions(rawTerms).length > 0 ||
    findGlobalPiiRedactions(combined).length > 0
  ) {
    return { allowed: false, reason: "pii_redaction" };
  }

  if (rawTerms.includes("@")) {
    return { allowed: false, reason: "standalone_pii" };
  }

  for (const h of hosts) {
    if (hasInternalSubdomainLabel(h)) {
      return { allowed: false, reason: "private_host", matchedTerm: h };
    }
  }

  const whitespaceTokens = rawTerms.split(/\s+/).filter(Boolean);
  const rawTokens = rawTerms.split(/[\s-]+/).filter(Boolean);
  const strippedDigits = rawTerms.replace(/[ -]/g, "");
  if (
    STANDALONE_MOBILE_RE.test(strippedDigits) ||
    STANDALONE_ID_CARD_RE.test(strippedDigits) ||
    luhnLikeCard(strippedDigits)
  ) {
    return { allowed: false, reason: "standalone_pii" };
  }

  for (const wsTok of whitespaceTokens) {
    if (isHighEntropySecretToken(wsTok)) {
      return { allowed: false, reason: "high_entropy_token", matchedTerm: wsTok };
    }
  }

  for (const tok of rawTokens) {
    if (
      STANDALONE_MOBILE_RE.test(tok) ||
      STANDALONE_ID_CARD_RE.test(tok) ||
      luhnLikeCard(tok) ||
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(tok)
    ) {
      return { allowed: false, reason: "standalone_pii", matchedTerm: tok };
    }
    if (isHighEntropySecretToken(tok)) {
      return { allowed: false, reason: "high_entropy_token", matchedTerm: tok };
    }
  }

  const lexicon = buildResearchPrivateLexicon(driver, options);

  for (const h of hosts) {
    const lowerHost = norm(h).replace(/\.$/, "");
    for (const privDom of lexicon.privateDomains) {
      if (lowerHost === privDom || lowerHost.endsWith(`.${privDom}`)) {
        return { allowed: false, reason: "private_host", matchedTerm: h };
      }
    }
    const labels = lowerHost.split(".").filter(Boolean);
    const nonTldLabels = labels.slice(0, -1);
    for (const lbl of nonTldLabels) {
      if (COMMON_SLD_LABELS.has(lbl)) continue;
      if (lexicon.asciiTokens.has(lbl)) {
        return { allowed: false, reason: "private_host", matchedTerm: h };
      }
      for (const sub of lbl.split("-")) {
        if (sub && lexicon.asciiTokens.has(sub)) {
          return { allowed: false, reason: "private_host", matchedTerm: h };
        }
      }
    }
    const compactHostPrefix = nonTldLabels.join("").replace(/-/g, "");
    for (const ap of lexicon.asciiPhrases) {
      const compactAp = ap.replace(/[\s._-]+/g, "");
      if (compactAp.length >= 5 && compactHostPrefix.includes(compactAp)) {
        return { allowed: false, reason: "private_host", matchedTerm: h };
      }
    }
  }

  const tokens = tokenizeQuery(rawTerms);
  const normalizedTerms = norm(rawTerms).replace(/\s+/g, " ");
  const compactTerms = normalizedTerms.replace(/[\s-]+/g, "");

  for (const tok of tokens) {
    if (lexicon.asciiTokens.has(tok) || lexicon.phrases.has(tok)) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: tok };
    }
  }

  for (const asciiTok of lexicon.asciiTokens) {
    if (asciiTok.length >= 5 && compactTerms.includes(asciiTok.replace(/[._-]+/g, ""))) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: asciiTok };
    }
    if (
      asciiTok.length === 4 &&
      tokens.some((t) => PURE_ASCII_RE.test(t) && (t.startsWith(asciiTok) || t.endsWith(asciiTok)))
    ) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: asciiTok };
    }
  }

  for (const asciiPhrase of lexicon.asciiPhrases) {
    const compactPhrase = asciiPhrase.replace(/[\s._-]+/g, "");
    if (
      normalizedTerms.includes(asciiPhrase) ||
      (compactPhrase.length >= 5 && compactTerms.includes(compactPhrase))
    ) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: asciiPhrase };
    }
  }

  for (const phrase of lexicon.phrases) {
    const compactPhrase = phrase.replace(/[\s-]+/g, "");
    if (
      normalizedTerms.includes(phrase) ||
      (compactPhrase.length >= 2 && compactTerms.includes(compactPhrase))
    ) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: phrase };
    }
  }

  return { allowed: true };
}

/**
 * Redact PII from candidate outbound search text using `@loomer/core/privacy`
 * and report whether any redactions were applied.
 */
export function scrubOutboundQueryText(text: string): {
  scrubbed: string;
  hadPii: boolean;
  redactionCount: number;
} {
  const res = redactGlobalPii(text, { regionalPacks: ["zh-CN", "en-US"] });
  if (!res) {
    return { scrubbed: text, hadPii: false, redactionCount: 0 };
  }
  return {
    scrubbed: res.masked,
    hadPii: res.locations.length > 0,
    redactionCount: res.locations.length,
  };
}
