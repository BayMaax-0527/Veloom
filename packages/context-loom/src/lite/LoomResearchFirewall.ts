import { findRedactions } from "@veloom/shared/LoomRedaction.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { type ResearchTarget, targetHosts } from "./ResearchContract.js";

export interface ResearchFirewallOptions {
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
  phrases: Set<string>;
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
]);

// Plain string stopword set (zero CJK regexes) so common public policy/emergency nouns
// can never be accidentally poisoned into the private outbound blocklist.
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
const HAN_CHAR_RE = /\p{Script=Han}/u;
const STANDALONE_MOBILE_RE = /^(?:\+?86)?1[3-9]\d{9}$/;
const STANDALONE_ID_CARD_RE = /^\d{17}[\dxX]$/;
const HEX_SECRET_RE = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{10,}$/i;
const INTERNAL_SUBDOMAIN_PREFIXES = new Set([
  "oa",
  "intra",
  "intranet",
  "internal",
  "corp",
  "vpn",
  "jira",
  "confluence",
  "gitlab",
  "erp",
  "hr",
]);

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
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

export function isHighEntropySecretToken(rawToken: string): boolean {
  const token = rawToken.trim();
  if (token.length >= 21 && /^[A-Za-z0-9_-]+$/.test(token)) return true;
  if (/\d{5}/.test(token)) return true;
  if (HEX_SECRET_RE.test(token)) return true;
  if (token.length < 10 || !/^[A-Za-z0-9_-]+$/.test(token)) return false;

  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /\d/.test(token);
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

function addLexiconTerm(lexicon: ResearchPrivateLexicon, raw: string | null | undefined): void {
  const cleaned = norm(raw);
  if (!cleaned || cleaned === "*" || PUBLIC_SAFE_STOPWORDS.has(cleaned)) return;
  if (PURE_ASCII_RE.test(cleaned)) {
    if (cleaned.length >= 4 && !/^\d+$/.test(cleaned) && !GENERIC_ASCII_BOILERPLATE.has(cleaned)) {
      lexicon.asciiTokens.add(cleaned);
    }
    return;
  }
  if (HAN_CHAR_RE.test(cleaned) && cleaned.length >= 2 && cleaned.length <= 48) {
    lexicon.phrases.add(cleaned);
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

export function buildResearchPrivateLexicon(
  store: LoomLiteDb | undefined,
  options: ResearchFirewallOptions = {}
): ResearchPrivateLexicon {
  const lexicon: ResearchPrivateLexicon = {
    asciiTokens: new Set<string>(),
    phrases: new Set<string>(),
  };

  addLexiconTerm(lexicon, options.ownerName);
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

  if (!store?.db.isOpen) return lexicon;
  const { db } = store;

  // 1. Workspace & temporary project names from sources_cursor
  for (const row of db
    .prepare(
      "SELECT plan_cache_json FROM sources_cursor WHERE category IN ('workspace','temporary') AND plan_cache_json IS NOT NULL LIMIT 200"
    )
    .all()) {
    try {
      const parsed = JSON.parse(String(row.plan_cache_json)) as { project?: unknown };
      if (typeof parsed.project === "string") addLexiconTerm(lexicon, parsed.project);
    } catch {
      // Ignore malformed cache JSON
    }
  }

  // 2. Non-public workspace/temporary/local_only filename stems & local_only titles
  for (const row of db
    .prepare(
      "SELECT o.title, o.locator, s.category, s.access_tier FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.active=1 AND (s.category IN ('workspace','temporary') OR s.access_tier='local_only') ORDER BY o.observed_at DESC LIMIT 400"
    )
    .all()) {
    const title = String(row.title ?? "");
    const locator = String(row.locator ?? "");
    if (row.category === "workspace" || row.category === "temporary") {
      addFilenameStem(lexicon, locator);
      addFilenameStem(lexicon, title);
    }
    if (row.access_tier === "local_only") {
      addLexiconTerm(lexicon, title);
      addFilenameStem(lexicon, locator);
    }
  }

  // 3. Contact names & email prefixes from originals and work_items
  for (const row of db
    .prepare(
      "SELECT actor_id, actor_name, json_extract(metadata_json,'$.mail.senderName') AS sender_name, json_extract(metadata_json,'$.audience.email') AS audience_email FROM originals WHERE active=1 AND (actor_name<>'' OR actor_id<>'' OR metadata_json LIKE '%senderName%' OR metadata_json LIKE '%audience%') ORDER BY observed_at DESC LIMIT 400"
    )
    .all()) {
    for (const field of [row.actor_id, row.actor_name, row.sender_name, row.audience_email]) {
      if (typeof field !== "string" || !field) continue;
      if (field.includes("@")) addEmailIdentity(lexicon, field);
      else if (field.length <= 24) addLexiconTerm(lexicon, field);
    }
  }

  for (const row of db
    .prepare(
      "SELECT counterparty_id, counterparty_name FROM work_items WHERE counterparty_name<>'' OR counterparty_id<>'' ORDER BY updated_at DESC LIMIT 200"
    )
    .all()) {
    for (const field of [row.counterparty_id, row.counterparty_name]) {
      if (typeof field !== "string" || !field) continue;
      if (field.includes("@")) addEmailIdentity(lexicon, field);
      else if (field.length <= 24) addLexiconTerm(lexicon, field);
    }
  }

  // 4. local_only topic_keys and scope_targets from narrative_facts & work_items
  for (const row of db
    .prepare(
      `SELECT f.topic_key, f.scope_target FROM narrative_facts f
       WHERE f.recorded_until IS NULL AND EXISTS (
         SELECT 1 FROM json_each(f.citations_json) c
         LEFT JOIN originals o ON o.original_id = json_extract(c.value,'$.originalId')
         LEFT JOIN sources_cursor s ON s.source_id = COALESCE(json_extract(c.value,'$.sourceId'), o.source_id)
         WHERE s.access_tier = 'local_only'
       ) LIMIT 300`
    )
    .all()) {
    addLexiconTerm(lexicon, String(row.topic_key ?? ""));
    if (typeof row.scope_target === "string" && row.scope_target !== "*") {
      addLexiconTerm(lexicon, row.scope_target);
    }
  }

  for (const row of db
    .prepare(
      `SELECT w.topic_key, w.title FROM work_items w
       WHERE EXISTS (
         SELECT 1 FROM json_each(w.citations_json) c
         LEFT JOIN originals o ON o.original_id = json_extract(c.value,'$.originalId')
         LEFT JOIN sources_cursor s ON s.source_id = COALESCE(json_extract(c.value,'$.sourceId'), o.source_id)
         WHERE s.access_tier = 'local_only'
       ) LIMIT 200`
    )
    .all()) {
    addLexiconTerm(lexicon, String(row.topic_key ?? ""));
    addLexiconTerm(lexicon, String(row.title ?? ""));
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

export function inspectOutboundResearchTarget(
  store: LoomLiteDb | undefined,
  target: ResearchTarget,
  options: ResearchFirewallOptions = {}
): ResearchFirewallVerdict {
  const hosts = targetHosts(target);
  const rawTerms = target.terms.trim();
  const combined = [rawTerms, ...hosts].join(" ");

  if (findRedactions(rawTerms).length > 0 || findRedactions(combined).length > 0) {
    return { allowed: false, reason: "pii_redaction" };
  }

  if (rawTerms.includes("@")) {
    return { allowed: false, reason: "standalone_pii" };
  }

  for (const h of hosts) {
    const labels = h.split(".");
    if (labels[0] && INTERNAL_SUBDOMAIN_PREFIXES.has(labels[0])) {
      return { allowed: false, reason: "private_host", matchedTerm: h };
    }
  }

  const rawTokens = rawTerms.split(/[\s-]+/).filter(Boolean);
  const strippedDigits = rawTerms.replace(/[ -]/g, "");
  if (
    STANDALONE_MOBILE_RE.test(strippedDigits) ||
    STANDALONE_ID_CARD_RE.test(strippedDigits) ||
    luhnLikeCard(strippedDigits)
  ) {
    return { allowed: false, reason: "standalone_pii" };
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

  const lexicon = buildResearchPrivateLexicon(store, options);
  const tokens = tokenizeQuery(rawTerms);
  const normalizedTerms = norm(rawTerms);
  const compactTerms = normalizedTerms.replace(/\s+/g, "");

  for (const tok of tokens) {
    if (lexicon.asciiTokens.has(tok) || lexicon.phrases.has(tok)) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: tok };
    }
  }

  for (const phrase of lexicon.phrases) {
    if (normalizedTerms.includes(phrase) || (phrase.length >= 3 && compactTerms.includes(phrase))) {
      return { allowed: false, reason: "local_private_lexicon", matchedTerm: phrase };
    }
  }

  return { allowed: true };
}
