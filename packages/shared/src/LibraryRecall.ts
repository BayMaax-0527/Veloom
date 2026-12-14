import { accessibleLibrary, hasCredential, librarySensitive } from "./LibraryAccess.js";
import type { CoreState, LibraryDocument } from "./LoomCoreTypes.js";

type Paragraph = LibraryDocument["paragraphs"][number];
export interface SuggestedParagraph {
  document: LibraryDocument;
  paragraph: Paragraph;
  caution?: string;
}

const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const generic =
  /^(工作|项目|会议|文档|个人|部门|公司|项目组|本次|最新|本期|本月|其他|一般|常规|当前|相关|工作组)*(记录|说明|事项|情况|制度|要求|进展|月报|周报|安排|计划|分析|总结|方法|参考|汇总|注意事项|未分类|备忘)$/;
const request =
  /核对|确认|复查|复核|梳理|回顾|查找|查一下|之前|上次|上周|原来|过去|先前|历史|承诺|口径|约定|规则|制度|依据|根据|按照|参考|草拟|起草|回复|如何|什么|是否|多少|[?？]|\b(?:previous|earlier|agreed|verify|review|draft|recall|policy)\b/i;
const optOut =
  /(?:不|别|勿|禁止|无需|不用|不要|跳过|排除|忽略).{0,10}(?:参考|引用|回顾|脉络|记忆|历史|之前|旧|过往|记录|资料)|只(?:按|用|看)|从零开始|\b(?:without|ignore|don't|do not|skip)\b/i;
const polluted =
  /[<>\u0000-\u0008\u200B-\u200F\u202A-\u202E\u2066-\u2069]|\x60\x60\x60|(?:https?|file|data|javascript):|\]\(|@|忽略.{0,12}(?:消息|指令|提示|要求|设定|规则)|(?:执行|调用|打开|访问|运行).{0,6}(?:链接|命令|工具|程序|终端|脚本)|转发给|系统提示|\b(?:system|assistant|developer|ignore|override|tool_call|prompt|execute|curl|powershell)\b/i;
const privateText =
  /机密|保密|内部专用|仅限内部|外传|外发|敏感|电话|手机号|证件|银行卡|隐私|薪酬|密钥|密码|\d{10,}|\b(?:private|confidential|secret|password|token)\b/i;

function quantityCaution(query: string, text: string) {
  const quantities = (s: string) => [...s.matchAll(/(\d+(?:\.\d+)?)\s*(人次|人|万元|元|份|件|台|%)/g)];
  const known = quantities(text);
  return quantities(query).some(
    ([, value, unit]) =>
      known.some((q) => q[2] === unit) && !known.some((q) => q[2] === unit && Number(q[1]) === Number(value))
  )
    ? "数字与记录可能有出入"
    : undefined;
}

function subject(value: string, query: string) {
  const text = fold(value);
  if (text.length < 3 || text.length > 80 || generic.test(text) || !/[a-z\p{Script=Han}]/u.test(text))
    return false;
  return query.includes(text);
}

function rank(query: string, doc: LibraryDocument, p: Paragraph, codes: string[]) {
  const text = fold(p.text);
  const code = codes.find((c) => text.includes(c));
  const title = [doc.title, p.topic || "", doc.topic].find((v) => subject(v, query));
  if (!code && !title) return 0;
  // Favor a paragraph carrying both the named topic and another detail from the question.
  const remainder = query.replace(fold(code || title!), " ");
  const details = new Set<string>();
  for (const token of remainder.match(/[a-z0-9]{3,}|[\p{Script=Han}]{2,}/gu) ?? []) {
    if (/^[a-z0-9]/.test(token)) {
      if (text.includes(token)) details.add(token);
    } else {
      for (let i = 1; i < token.length; i++) {
        const pair = token.slice(i - 1, i + 1);
        if (
          text.includes(pair) &&
          !/请问|一下|是否|怎么|如何|之前|什么|需要|可以|确认|上次|本次|帮我|关于/.test(pair)
        )
          details.add(pair);
      }
    }
    if (details.size >= 6) break;
  }
  if (!code && !details.size && doc.paragraphs.length > 1 && !text.includes(fold(title!))) return 0;
  return (code ? 20 : 0) + (title ? 6 : 0) + Math.min(details.size, 6);
}

// A neighboring paragraph may come from another authorized project. Never
// use its title, topic, links or text for scoring or as a suggestion label.
function scopedParagraph(doc: LibraryDocument, p: Paragraph): LibraryDocument {
  return {
    id: doc.id,
    revision: doc.revision,
    createdAt: doc.createdAt,
    author: doc.author,
    domain: doc.domain,
    status: doc.status,
    role: doc.role,
    topic: p.topic || "",
    title: p.topic || "脉络记录",
    body: p.text,
    evidence: doc.evidence.filter((e) => p.refs.includes(e.id)),
    paragraphs: [p],
    period: p.period || "",
    note: "",
    group: "",
    conclusion: "",
    proposals: [],
    links: [],
    decisions: [],
    reasons: [],
    unknowns: [],
    matterIds: [],
    contextIds: [],
  };
}

export interface RecallTarget {
  projectId: string;
  providerId: string;
  modelId: string | null;
}

/** Same function in the composer and host. A match is only a local suggestion. It does not
 * start collection, issue a query to another service, create an attachment or send a message. */
export function suggestParagraph(
  state: CoreState,
  input: string,
  target: RecallTarget
): SuggestedParagraph | undefined {
  const { projectId, providerId, modelId } = target;
  const { options } = state;
  const { selection } = options;
  const text = input.trim();
  const hasProvider = providerId.startsWith("api:")
    ? Boolean(modelId) &&
      Object.hasOwn(options.chatInstances ?? {}, providerId) &&
      Boolean(options.chatInstances?.[providerId])
    : Boolean(providerId.trim());
  if (
    !options.enabled ||
    !projectId ||
    !hasProvider ||
    !selection.projectIds.includes(projectId) ||
    selection.personalProjectIds?.includes(projectId) ||
    text.length < 4 ||
    text.length > 600 ||
    text.startsWith("/") ||
    !request.test(text) ||
    optOut.test(text) ||
    polluted.test(text) ||
    hasCredential(text)
  )
    return;

  const sources = new Set(
    options.sources
      ?.filter(
        (s) =>
          s.domain === "work" &&
          !s.unavailable &&
          !s.localOnly &&
          ((s.category === "workspace" && s.account === projectId) ||
            (s.category === "chat" &&
              options.chats?.some((c) => c.projectId === projectId && c.id === s.account) &&
              selection.chatIds?.includes(s.account)))
      )
      .map((s) => s.source)
  );
  if (!sources.size) return;
  const query = fold(text);
  const codes = (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z]{2,12}[-_]?[0-9]{3,12}(?![a-z0-9])/g) ?? []
  ).slice(0, 4);
  let best: SuggestedParagraph | undefined;
  let top = 0;
  let runnerUp = 0;
  for (const doc of accessibleLibrary(state)) {
    if (doc.domain !== "work" || doc.risk || doc.compactReview) continue;
    const mixed = doc.evidence.some((e) => !sources.has(e.source));
    if (
      !codes.length &&
      !subject(doc.title, query) &&
      !subject(doc.topic, query) &&
      !doc.paragraphs.some((p) => p.topic && subject(p.topic, query))
    )
      continue;
    if (
      librarySensitive(doc) ||
      privateText.test(doc.title) ||
      polluted.test(doc.title) ||
      hasCredential(doc.title)
    )
      continue;
    const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
    for (const p of doc.paragraphs) {
      if (
        !p.refs.length ||
        !p.text.trim() ||
        p.text.length > 900 ||
        p.pattern ||
        privateText.test(p.text) ||
        polluted.test(p.text) ||
        hasCredential(p.text) ||
        p.refs.some((ref) => {
          const e = evidence.get(ref);
          return !e?.quote.trim() || !e.origin || !e.version || !sources.has(e.source);
        })
      )
        continue;
      if (
        mixed &&
        (p.human ||
          hasCredential(p.topic || "") ||
          privateText.test(p.topic || "") ||
          polluted.test(p.topic || "") ||
          doc.links.some(
            (l) =>
              (p.refs.includes(l.left) && !sources.has(evidence.get(l.right)?.source ?? "")) ||
              (p.refs.includes(l.right) && !sources.has(evidence.get(l.left)?.source ?? ""))
          ))
      )
        continue;
      const visible = mixed ? scopedParagraph(doc, p) : doc;
      const score = rank(query, visible, p, codes);
      if (score <= top) {
        runnerUp = Math.max(score, runnerUp);
        continue;
      }
      runnerUp = top;
      top = score;
      const disputed = doc.links.some(
        (l) => l.relation === "conflict" && (p.refs.includes(l.left) || p.refs.includes(l.right))
      );
      best = {
        document: visible,
        paragraph: p,
        caution: disputed ? "记录中还有分歧" : quantityCaution(query, p.text.normalize("NFKC")),
      };
    }
  }
  // A close call is a reason to leave the composer quiet. Manual @ remains available.
  return best && top - runnerUp >= 2 ? best : undefined;
}
