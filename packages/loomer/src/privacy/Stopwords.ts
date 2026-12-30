/**
 * Multi-language conversational & function stopwords (zero CJK regexes).
 * Ensures high-signal retrieval slots are never consumed by email/chat boilerplate
 * such as "the", "meeting", "update", "re", "fwd", "please", or generic greetings.
 */

export type StopwordLocale = "en" | "zh-CN";

export const ENGLISH_FUNCTION_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "above",
  "after",
  "again",
  "against",
  "all",
  "also",
  "am",
  "among",
  "an",
  "and",
  "any",
  "are",
  "around",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "down",
  "during",
  "each",
  "else",
  "few",
  "for",
  "from",
  "further",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "hers",
  "herself",
  "him",
  "himself",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "itself",
  "just",
  "may",
  "me",
  "might",
  "more",
  "most",
  "must",
  "my",
  "myself",
  "no",
  "nor",
  "not",
  "now",
  "of",
  "off",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "ours",
  "ourselves",
  "out",
  "over",
  "own",
  "same",
  "shall",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "themselves",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "without",
  "would",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
]);

export const ENGLISH_CONVERSATIONAL_STOPWORDS: ReadonlySet<string> = new Set([
  "agenda",
  "afternoon",
  "android",
  "asap",
  "attach",
  "attached",
  "attachment",
  "attachments",
  "bcc",
  "best",
  "btw",
  "call",
  "cc",
  "chat",
  "check",
  "cheers",
  "cn",
  "co",
  "com",
  "confirm",
  "dear",
  "detail",
  "details",
  "discussion",
  "email",
  "evening",
  "everyone",
  "folks",
  "follow",
  "following",
  "followup",
  "friday",
  "fw",
  "fwd",
  "fyi",
  "got",
  "group",
  "guys",
  "hello",
  "help",
  "hey",
  "hi",
  "http",
  "https",
  "imo",
  "info",
  "io",
  "iphone",
  "kind",
  "kindly",
  "let",
  "mail",
  "mailto",
  "meeting",
  "meetings",
  "message",
  "messages",
  "minutes",
  "monday",
  "morning",
  "net",
  "note",
  "noted",
  "notes",
  "ok",
  "okay",
  "org",
  "please",
  "pls",
  "plz",
  "quick",
  "re",
  "regard",
  "regards",
  "reminder",
  "reply",
  "review",
  "see",
  "send",
  "sent",
  "share",
  "sincerely",
  "status",
  "subject",
  "sure",
  "sync",
  "team",
  "thank",
  "thanks",
  "thread",
  "thursday",
  "thx",
  "today",
  "tomorrow",
  "tuesday",
  "update",
  "updates",
  "wednesday",
  "week",
  "www",
  "yes",
  "yesterday",
]);

export const ZH_CONVERSATIONAL_STOPWORDS: ReadonlySet<string> = new Set([
  "回复",
  "转发",
  "通知",
  "消息",
  "普通消息",
  "系统通知",
  "工作群",
  "项目群",
  "讨论群",
  "沟通群",
  "内部群",
  "全员群",
  "部门群",
  "部门",
  "讨论",
  "沟通",
  "交流",
  "协作",
  "群聊",
  "邮件",
  "主题",
  "您好",
  "你好",
  "大家",
  "各位",
  "同事",
  "老师",
  "谢谢",
  "感谢",
  "收到",
  "好的",
  "明白",
  "麻烦",
  "请问",
  "一下",
  "关于",
  "相关",
  "同步",
  "更新",
  "确认",
  "今天",
  "明天",
  "昨天",
  "本周",
  "下周",
  "上周",
  "上午",
  "下午",
  "晚上",
  "附件",
  "查收",
  "查看",
  "进行",
  "需要",
  "可以",
  "已经",
  "目前",
  "我们",
  "你们",
  "他们",
  "本人",
  "用户",
  "情况",
  "问题",
  "内容",
  "资料",
  "工作",
  "事项",
  "处理",
  "安排",
  "跟进",
  "刚才",
  "之前",
  "之后",
  "现在",
]);

export const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  ...ENGLISH_FUNCTION_STOPWORDS,
  ...ENGLISH_CONVERSATIONAL_STOPWORDS,
]);

export const UNIVERSAL_STOPWORDS: ReadonlySet<string> = new Set([
  ...ENGLISH_STOPWORDS,
  ...ZH_CONVERSATIONAL_STOPWORDS,
]);

const PURE_DIGITS_RE = /^\d+$/;

export interface StopwordOptions {
  locales?: readonly StopwordLocale[];
  extraStopwords?: ReadonlySet<string>;
}

export interface FilterHighSignalTermsOptions extends StopwordOptions {
  minLength?: number;
  maxLength?: number;
  maxTerms?: number;
}

/**
 * Determine whether a candidate search term is a low-signal stopword in the active locale set.
 */
export function isStopword(term: string, options?: StopwordOptions): boolean {
  const normalized = term.trim().toLowerCase();
  if (!normalized) return true;
  if (options?.extraStopwords?.has(normalized)) return true;
  const locales = options?.locales;
  if (!locales || locales.length === 0) {
    return UNIVERSAL_STOPWORDS.has(normalized);
  }
  for (const locale of locales) {
    if (locale === "en" && ENGLISH_STOPWORDS.has(normalized)) return true;
    if (locale === "zh-CN" && ZH_CONVERSATIONAL_STOPWORDS.has(normalized)) return true;
  }
  return false;
}

/**
 * Filter, normalize, and deduplicate candidate terms into high-signal search tokens,
 * preserving first-seen casing and order while stripping conversational/function stopwords
 * and pure numeric noise.
 */
export function filterHighSignalTerms(
  terms: readonly string[],
  options?: FilterHighSignalTermsOptions
): string[] {
  const minLength = options?.minLength ?? 2;
  const maxLength = options?.maxLength ?? 64;
  const maxTerms = options?.maxTerms;
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of terms) {
    if (maxTerms !== undefined && out.length >= maxTerms) break;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const charLen = [...trimmed].length;
    if (charLen < minLength || charLen > maxLength) continue;
    if (PURE_DIGITS_RE.test(trimmed)) continue;
    const low = trimmed.toLowerCase();
    if (seen.has(low)) continue;
    if (isStopword(low, options)) continue;
    seen.add(low);
    out.push(trimmed);
  }

  return out;
}
