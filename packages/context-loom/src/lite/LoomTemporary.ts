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
