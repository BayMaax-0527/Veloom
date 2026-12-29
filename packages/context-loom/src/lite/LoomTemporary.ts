import { randomUUID } from "node:crypto";
import { z } from "zod";
import { key } from "../core/Contracts.js";
import type { LiteDomain, LoomLiteDb } from "./LoomLiteDb.js";
import type { LiteCitation } from "./LoomSearch.js";
import { type Original, original } from "./LoomWork.js";

const label = z.string().trim().min(1).max(512);
const keyword = z.string().trim().min(2).max(120);
const instant = z.iso.datetime({ offset: true });
export const temporarySetting = z.strictObject({
  op: z.literal("temporary"),
  action: z.enum(["grant", "revoke", "clear", "accept", "decline"]),
  kind: z.enum(["file", "chat", "sender", "thread", "plugin"]).optional(),
  account: label.optional(),
  tool: label.optional(),
  project: label.optional(),
  target: label.optional(),
  purpose: label.optional(),
  deadline: label.optional(),
  until: instant.optional(),
  retain: z.boolean().optional(),
  code: label.optional(),
});
export type TemporarySetting = z.infer<typeof temporarySetting>;

export const temporaryInstruction =
  "限期关注单个对象用 setting:{op:'temporary',action:'grant',kind:'file'|'chat',project:原话项目名,target:项目内相对路径或已开启脉络的本机对话名,purpose:逐字引用关注目的,deadline:逐字引用期限,until:换算为带时区的ISO截止时刻,retain:是否允许保留记忆}。仅当本轮本人明确授权，且项目、对象、目的及期限均唯一才可登记，有歧义先澄清。临时使用、不留记忆必须 retain:false，默认 true。文件和本机对话只读指定单文件或本机单对话中本人新输入。还可指定收件邮箱或已授权插件账号，用 account:本人原话账户 替代 project。kind:sender 时 target 为唯一发件地址，thread 时 target 为带尖括号的完整根 Message-ID，仅限新收件。kind:plugin 时另给 tool:已授权只读工具编号，target 为唯一对象编号。缺参数或只能整组枚举时先澄清，不得转为更宽的项目、插件或邮箱授权。停止处理或撤权用 {op:'temporary',action:'revoke',code:关注号}，明确清除用 clear。没有关注号可用原话中的 target 和 project，收件或插件用 account，必要时同时给出 kind 和 tool。明确同意或拒绝补充申请用 {op:'temporary',action:'accept'|'decline',code:本次原话申请号}。";

const exactProposal = z.strictObject({
  project: label,
  target: label,
  purpose: label,
  until: instant,
  originalId: label,
  quote: z.string().trim().min(1).max(1000),
});

const fuzzyProposal = z.strictObject({
  projectHint: label.optional(),
  fileKeywords: z.array(keyword).min(1).max(6),
  purpose: label,
  until: instant,
  originalId: label,
  quote: z.string().trim().min(1).max(1000),
});

export type ExactSupplementOffer = z.infer<typeof exactProposal> & {
  mode?: "exact";
  code: string;
  evidence: string;
  request: string;
};

export type FuzzySupplementOffer = z.infer<typeof fuzzyProposal> & {
  mode: "fuzzy";
  code: string;
  evidence: string;
  request: string;
};

export type SupplementOffer = ExactSupplementOffer | FuzzySupplementOffer;

export const supplementInstruction =
  "仅当授权原件有明确线索、补查可能实质改变重要判断时，可以随 alert 附 supplement：若原件已给出精确项目名与相对路径，用 {project:项目名称,target:单个项目内相对文件路径,purpose:需要核实什么及具体影响,until:最短必要截止时间(含时区ISO),originalId:'O1',quote:逐字包含项目名与文件路径的原话}；若原件仅提及项目线索与文档名关键词，用 {projectHint?:原话中的项目线索,fileKeywords:[原话逐字出现的1至4个文件名关键词],purpose:需要核实什么及具体影响,until:最短必要截止时间(含时区ISO),originalId:'O1',quote:逐字包含这些关键词的原话}，同一原件列入顶层 citations。仅申请一次只读，不得探查。不得在 alert 正文催促授权，不为申请创建工作或搁置其他工作。";

export function safeTemporaryPath(target: string) {
  return !/[\\:*?"<>|\x00-\x1f]/.test(target) && target.split("/").every((s) => s && !s.startsWith("."));
}

export function safeSupplementKeyword(kw: string) {
  const clean = kw.trim();
  return (
    clean.length >= 2 &&
    !/[/\\:*?"<>|\x00-\x1f]/.test(clean) &&
    !clean.startsWith(".") &&
    !clean.includes("..")
  );
}

function normHint(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim();
}

export function isFuzzySupplementOffer(offer: SupplementOffer): offer is FuzzySupplementOffer {
  return "fileKeywords" in offer && Array.isArray(offer.fileKeywords);
}

// Proposals have no read capability. No path lookup, account discovery or file metadata check
// runs here. A stable per-target marker also suppresses reminders for ignored/declined requests.
export function withSupplement(
  store: LoomLiteDb,
  ctx: { domain: LiteDomain; os: Original[]; now: number },
  alert: string,
  refs: LiteCitation[],
  raw: unknown
): string {
  const exact = exactProposal.safeParse(raw);
  if (exact.success) {
    const p = exact.data;
    const clue = ctx.os.find((_, i) => p.originalId === "O" + (i + 1));
    if (
      !clue ||
      !refs.some((r) => r.originalId === clue.original_id) ||
      !clue.raw_text.includes(p.quote) ||
      !p.quote.includes(p.project) ||
      !p.quote.includes(p.target) ||
      !safeTemporaryPath(p.target) ||
      Date.parse(p.until) <= ctx.now ||
      !original(store.db, clue.original_id, ctx.domain)?.active
    )
      return alert;
    const request = "supplement:" + key(ctx.domain, p.project, p.target);
    const code = randomUUID().slice(0, 8);
    const entry: ExactSupplementOffer = { ...p, mode: "exact", code, evidence: clue.original_id, request };
    const added = store.db
      .prepare(
        "INSERT OR IGNORE INTO sources_cursor(source_id,category,domain,collection_state,plan_cache_json) VALUES (?,'supplement',?,'paused',?)"
      )
      .run(request, ctx.domain, JSON.stringify(entry));
    if (!added.changes) return alert;
    return (
      alert +
      "\n\n" +
      p.purpose +
      "。申请在 " +
      p.until +
      " 前仅本次读取「" +
      p.project +
      "」中的 " +
      p.target +
      "，不留记忆。可回复“允许 " +
      code +
      "”或“拒绝 " +
      code +
      "”，也可忽略。"
    );
  }

  const fuzzy = fuzzyProposal.safeParse(raw);
  if (!fuzzy.success) return alert;
  const p = fuzzy.data;
  const clue = ctx.os.find((_, i) => p.originalId === "O" + (i + 1));
  const normQuote = normHint(p.quote);
  if (
    !clue ||
    !refs.some((r) => r.originalId === clue.original_id) ||
    !clue.raw_text.includes(p.quote) ||
    (p.projectHint && !normQuote.includes(normHint(p.projectHint))) ||
    !p.fileKeywords.every((kw) => safeSupplementKeyword(kw) && normQuote.includes(normHint(kw))) ||
    Date.parse(p.until) <= ctx.now ||
    !original(store.db, clue.original_id, ctx.domain)?.active
  )
    return alert;

  const normalizedKeywords = [...new Set(p.fileKeywords.map(normHint))].sort();
  const request = "supplement:" + key(ctx.domain, "fuzzy", normHint(p.projectHint ?? ""), normalizedKeywords);
  const code = randomUUID().slice(0, 8);
  const entry: FuzzySupplementOffer = { ...p, mode: "fuzzy", code, evidence: clue.original_id, request };
  const added = store.db
    .prepare(
      "INSERT OR IGNORE INTO sources_cursor(source_id,category,domain,collection_state,plan_cache_json) VALUES (?,'supplement',?,'paused',?)"
    )
    .run(request, ctx.domain, JSON.stringify(entry));
  if (!added.changes) return alert;
  const hintLabel = (p.projectHint ? `「${p.projectHint}」` : "") + p.fileKeywords.join(" / ");
  return (
    alert +
    "\n\n" +
    p.purpose +
    "。申请在 " +
    p.until +
    " 前按线索 " +
    hintLabel +
    " 仅本次单次只读核实本机候选文件（申请号 " +
    code +
    "），不留记忆。可在工作卡中一键确认读取，也可忽略。"
  );
}

function isSupplementDelivered(store: LoomLiteDb, domain: LiteDomain, offer: SupplementOffer): boolean {
  const marker = isFuzzySupplementOffer(offer) ? "申请号 " + offer.code : "允许 " + offer.code;
  return Boolean(
    store.db
      .prepare(
        "SELECT 1 FROM work_cards WHERE domain=? AND card_state='open' AND turn_id IS NOT NULL AND instr(prepared_summary,?)>0 AND EXISTS (SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?)"
      )
      .get(domain, marker, offer.evidence)
  );
}

export function offeredSupplementByCode(
  store: LoomLiteDb,
  domain: LiteDomain,
  code: string,
  now: number
): SupplementOffer | undefined {
  const rows = store.db
    .prepare(
      "SELECT plan_cache_json FROM sources_cursor WHERE domain=? AND category='supplement' AND plan_cache_json IS NOT NULL AND json_extract(plan_cache_json,'$.code')=?"
    )
    .all(domain, code);
  if (rows.length !== 1) return;
  const offer = JSON.parse(String(rows[0].plan_cache_json)) as SupplementOffer;
  const clue = original(store.db, offer.evidence, domain);
  if (!clue?.active || !clue.raw_text.includes(offer.quote) || Date.parse(offer.until) <= now) return;
  if (isSupplementDelivered(store, domain, offer)) return offer;
}

export function offeredSupplement(
  store: LoomLiteDb,
  domain: LiteDomain,
  code: string,
  now: number
): ExactSupplementOffer | undefined {
  const offer = offeredSupplementByCode(store, domain, code, now);
  return offer && !isFuzzySupplementOffer(offer) ? offer : undefined;
}

export function listActiveSupplementOffers(
  store: LoomLiteDb,
  domain: LiteDomain,
  now: number
): SupplementOffer[] {
  const rows = store.db
    .prepare(
      "SELECT plan_cache_json FROM sources_cursor WHERE domain=? AND category='supplement' AND plan_cache_json IS NOT NULL"
    )
    .all(domain);
  const active: SupplementOffer[] = [];
  for (const row of rows) {
    try {
      const offer = JSON.parse(String(row.plan_cache_json)) as SupplementOffer;
      const clue = original(store.db, offer.evidence, domain);
      if (!clue?.active || !clue.raw_text.includes(offer.quote) || Date.parse(offer.until) <= now) continue;
      if (isSupplementDelivered(store, domain, offer)) active.push(offer);
    } catch {
      // Skip malformed entry
    }
  }
  return active;
}

export function dismissSupplement(store: LoomLiteDb, request: string) {
  store.db
    .prepare("UPDATE sources_cursor SET plan_cache_json=NULL WHERE category='supplement' AND source_id=?")
    .run(request);
}
