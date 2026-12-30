import { extractJsonFromModelText, parseWithCompiledSchema } from "@veloom/shared/JsonSchemaTargets.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { check, hash, key, requireItem, type Authorization } from "../core/Contracts.js";
import { checkDeliveryAccess, hiddenDeliveryChars, mailbox, safeLine } from "../core/DeliveryPrimitives.js";
import { ownerProhibitsMail } from "../core/Disclosure.js";
import { mailAddress } from "./ActionAddress.js";
import type { Grant } from "./ActionDelegation.js";
import { mailOccurrenceAction, type Mandate } from "./ActionMandates.js";
import { actionInputs, type ActionMaterial } from "./ActionMaterial.js";
import { sentBindings, standaloneRecipient } from "./ActionScope.js";
import {
  mandateAskDecisionSchema,
  mandateAuditAssessmentSchema,
  mandateMailAuditSignature,
  mandateMailDraftSignature,
  mandateMailSendSchema,
  type MandateStepContext,
  mandateWaitDecisionSchema,
} from "./LoomMandateSignatures.js";
import { originalEvent } from "./LoomOriginalVersions.js";
import { compileSignatureRequest, type LoomSignature } from "./LoomSignature.js";
import { inputOriginal, type LiteIO, type Original } from "./LoomWork.js";

const changed = "委托的发件账号、授权或有效依据已改变。请核对原委托。";
export const outside = "本期拟发送内容、条件或对象超出原委托。请核对后另行授权，本次没有发送。";

export function validateMandate(grant: Grant, text: string, now: number) {
  const start = Date.parse(grant.startsAt),
    end = Date.parse(grant.expiresAt);
  check(
    start < end && now < end && (grant.trigger === "event") === !grant.windows.length,
    "请明确有效期限和各期执行时间。"
  );
  let previous = start;
  for (const window of grant.windows) {
    const a = Date.parse(window.start),
      b = Date.parse(window.end);
    check(previous <= a && a < b && b <= end, "各期时段须互不重叠且在有效期限内。");
    previous = b;
  }
  check(!grant.windows.length || previous > now, "所有执行时段都已过期。");
  check(
    grant.operation === "compose_and_send_mail"
      ? [grant.from, grant.to].every((v) => mailbox(v) && standaloneRecipient(text, v)) &&
          grant.from.toLowerCase() !== grant.to.toLowerCase()
      : [grant.project, grant.path].every((v) => safeLine(v) && text.includes(v)) &&
          !isAbsolute(grant.path) &&
          !grant.path.split(/[\\/]/).some((part) => !part || part.startsWith(".")) &&
          /\.(?:md|txt|rst|docx|pptx)$/i.test(grant.path),
    "请明确授权的发件和收件邮箱，或项目和项目内文件路径。"
  );
  if (grant.standingEvidence)
    check(
      grant.trigger === "combined" &&
        text.includes(grant.standingEvidence) &&
        !hiddenDeliveryChars.test(grant.standingEvidence),
      "请明确允许跨期沿用的依据。"
    );
  if (grant.operation === "compose_and_send_mail") {
    for (const addresses of [grant.checkSenders, grant.checkRecipients]) {
      if (!addresses) continue;
      check(
        (grant.trigger === "time" || addresses.length) &&
          new Set(addresses.map(mailAddress)).size === addresses.length &&
          addresses.every((v) => mailbox(v) && standaloneRecipient(text, v)),
        "请明确需要核对的来信或已发送邮件对象。"
      );
    }
  }
  check(
    [grant.scope, grant.condition].every((v) => text.includes(v) && !hiddenDeliveryChars.test(v)),
    "请在同一条委托里写明内容范围、执行条件及期限。"
  );
}

export function mandateMail(db: DatabaseSync, auth: Authorization, domain: LiteDomain, from: string) {
  const candidates = auth.bindings.filter(
    (b) => b.category === "mail" && b.domain === domain && b.account === from.toLowerCase()
  );
  check(!auth.selection.blockOutbound && candidates.length === 1, changed);
  const sender = candidates[0];
  const sent = sentBindings(auth, sender);
  check(sent.length === 1, changed);
  checkDeliveryAccess(auth, [sender.source, sent[0].source]);
  for (const b of [sender, sent[0]]) {
    const row = db
      .prepare(`SELECT cursor_token FROM sources_cursor WHERE domain=? AND category=? AND source_id=?
      AND collection_state='active' AND access_tier='full'`)
      .get(domain, b.category, b.source);
    check(
      !b.localOnly && row && JSON.parse(String(row.cursor_token || "{}")).fingerprint === b.fingerprint,
      changed
    );
  }
  return { sender, sentSource: sent[0].source };
}

export function mandateRequest(db: DatabaseSync, m: Mandate) {
  const row = db
    .prepare(`SELECT content_md FROM agent_turns WHERE domain=? AND turn_id=? AND role='user'
    AND json_extract(execution_json,'$.status') IN ('completed','partial')`)
    .get(m.domain, m.userId);
  check(row && hash(row.content_md) === m.requestHash, changed);
  return String(row.content_md);
}

// Wake checks need only identity, never the body. Completed event IDs and
// retries survive restart even when more than one event landed in a batch.
export function mandateEvidence(db: DatabaseSync, m: Mandate, now: number) {
  const params = [m.domain, JSON.stringify(m.sources), now] as const;
  const base = `FROM originals o JOIN sources_cursor s USING(source_id)
    WHERE o.domain=? AND o.domain=s.domain AND s.collection_state='active' AND s.access_tier='full'
    AND o.source_id IN (SELECT value FROM json_each(?)) AND o.observed_at<=? AND o.active=1 AND o.ingest_status IN ('processed','pending') AND o.external_object<>''`;

  const recent = () =>
    db
      .prepare("SELECT o.*,s.category " + base + " ORDER BY o.observed_at DESC,o.rowid DESC LIMIT 24")
      .all(...params) as unknown as Original[];
  const eventIds = () =>
    db
      .prepare(
        "SELECT o.original_id " +
          base +
          " AND o.ingest_status='processed' AND o.observed_at>=? ORDER BY o.observed_at,o.rowid"
      )
      .iterate(...params, Math.max(Date.parse(m.grant.startsAt), m.registeredAt));
  const event = (id: string) =>
    requireItem(
      db.prepare("SELECT o.*,s.category " + base + " AND o.original_id=?").get(...params, id) as unknown as
        | Original
        | undefined,
      changed
    );
  const directory = (exclude: string[], offset: number) =>
    db
      .prepare(
        "SELECT o.original_id,o.title,o.actor_name,o.occurred_at,s.category " +
          base +
          " AND o.original_id NOT IN (SELECT value FROM json_each(?)) ORDER BY o.observed_at DESC,o.rowid DESC LIMIT 25 OFFSET ?"
      )
      .all(...params, JSON.stringify(exclude), offset);
  return {
    recent,
    // Wake waiting events on new or withdrawn material without reading bodies.
    revision: () => hash(db.prepare("SELECT COUNT(*) n,MAX(o.rowid) latest " + base).get(...params)),
    eventIds,
    event,
    directory,
    firstObserved: (id: string) => originalEvent(db, id).observedAt,
  };
}

export type MailCoverage = {
  from: string;
  through: string;
  account: string;
  senders: string[];
  sentTo: string[];
  count: number;
  lastChecked?: string;
  gaps: string[];
};
const readingRequestSchema = z.strictObject({
  readMore: z
    .array(z.strictObject({ id: z.string(), offset: z.number().int().nonnegative().default(0) }))
    .default([]),
  readingNote: z.string().max(2400).nullish(),
});

// Both authoring and independent verification can inspect a specific original.
// Only the windows of source text carry over to verification, never the author's notes.
export function mandateReader(
  io: LiteIO,
  source: ReturnType<typeof mandateEvidence>,
  rows: Original[],
  current: () => Promise<void>,
  coverage?: MailCoverage
) {
  const initial = rows.map((o) => o.original_id);
  let extra: { id: string; offset: number; text: string; next?: number }[] = [];
  const judge = async <TWire>(
    signature: LoomSignature<MandateStepContext, TWire, unknown>,
    context: object,
    fileRef?: string
  ) => {
    const ids = new Map<string, string>();
    const seen = new Set<string>();
    let readingNote: string | undefined;
    let hasMore = false;
    const page = () => {
      const entries = source.directory(initial, ids.size);
      hasMore = entries.length > 24;
      return entries.slice(0, 24).map((o) => {
        const id = "D" + (ids.size + 1);
        ids.set(id, String(o.original_id));
        return {
          id,
          title: o.title,
          actor: o.actor_name,
          at: new Date(Number(o.occurred_at)).toISOString(),
          kind: o.category,
        };
      });
    };
    await current();
    let directory = page();
    let file: unknown;
    const seenPages = new Set<number>();
    const load = async (offset: number) => {
      check(fileRef && io.readFile && !seenPages.has(offset), changed);
      seenPages.add(offset);
      file = await io.readFile(fileRef, offset);
      await current();
    };
    if (fileRef) await load(0);
    for (;;) {
      io.signal?.throwIfAborted();
      const limit = Math.min(3200, Math.floor(76800 / rows.length));
      const stepCtx: MandateStepContext = {
        hasDirectoryOrMore: directory.length > 0 || hasMore,
        hasFile: Boolean(fileRef),
      };
      const compiled = compileSignatureRequest(io, signature, stepCtx, {
        ...context,
        file,
        coverage,
        directory,
        hasMore,
        extra,
        readingNote,
        evidence: rows.map((o, i) => inputOriginal(o, "O" + (i + 1), limit)),
      });
      const rawText = await io.infer(compiled.request);
      io.signal?.throwIfAborted();
      const extracted = extractJsonFromModelText(rawText);
      if (
        !extracted.ok ||
        !extracted.value ||
        typeof extracted.value !== "object" ||
        Array.isArray(extracted.value)
      ) {
        throw new Error("模型未返回完整 JSON，已保留待处理输入");
      }
      const { rationale: _stripped, ...rawObj } = extracted.value as Record<string, unknown>;
      const normalized = (
        signature.normalizeInbound ? signature.normalizeInbound(rawObj, stepCtx) : rawObj
      ) as Record<string, unknown>;
      if (normalized.step === "read_file_offset") {
        const offset = z.number().int().nonnegative().parse(normalized.fileOffset);
        const note =
          normalized.readRequest &&
          typeof normalized.readRequest === "object" &&
          typeof (normalized.readRequest as Record<string, unknown>).readingNote === "string"
            ? String((normalized.readRequest as Record<string, unknown>).readingNote)
            : undefined;
        await current();
        await load(offset);
        readingNote = note ?? readingNote;
        continue;
      }
      if (normalized.step === "next_page") {
        const parsedReq = parseWithCompiledSchema(readingRequestSchema, normalized.readRequest ?? {});
        check(parsedReq.success && hasMore && !parsedReq.data.readMore.length, changed);
        await current();
        directory = page();
        readingNote = parsedReq.data.readingNote ?? readingNote;
        continue;
      }
      if (normalized.step === "continue_read") {
        const parsedReq = parseWithCompiledSchema(readingRequestSchema, normalized.readRequest ?? {});
        check(parsedReq.success && parsedReq.data.readMore.length > 0, changed);
        await current();
        readingNote = parsedReq.data.readingNote ?? readingNote;
        const size = Math.max(1, Math.floor(48000 / parsedReq.data.readMore.length));
        const available = new Map(rows.map((o, i) => ["O" + (i + 1), o]));
        extra = parsedReq.data.readMore.map(({ id, offset }) => {
          const row = available.get(id) ?? source.event(requireItem(ids.get(id), changed));
          const segment = hash(row.original_id, offset);
          check(!seen.has(segment) && (offset === 0 || offset < row.raw_text.length), changed);
          seen.add(segment);
          let index = rows.findIndex((o) => o.original_id === row.original_id);
          if (index < 0) index = rows.push(row) - 1;
          const text = row.raw_text.slice(offset, offset + size);
          return {
            id: "O" + (index + 1),
            offset,
            text,
            next: offset + text.length < row.raw_text.length ? offset + text.length : undefined,
          };
        });
        continue;
      }
      if (normalized.step === "decide") return normalized.decisionPayload;
      if (normalized.step === "audit") return normalized.audit;
      return normalized;
    }
  };
  return {
    rows,
    judge,
    triggered: (o: Original, occurrence: Occurrence) =>
      source.firstObserved(o.original_id) >= occurrence.since,
  };
}
export type MandateReader = ReturnType<typeof mandateReader>;

export const waitDecision = mandateWaitDecisionSchema;
const outcome = z.discriminatedUnion("decision", [
  mandateMailSendSchema,
  mandateWaitDecisionSchema,
  mandateAskDecisionSchema,
]);
export const assessment = mandateAuditAssessmentSchema;

export type Occurrence = { since: number; key: string; until: number; eventId?: string };
export async function reviewMandate(
  io: LiteIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader
) {
  check(m.grant.operation === "compose_and_send_mail", changed);
  const originals = reader.rows;
  const event = occurrence.eventId;
  const context = {
    text,
    grant: m.grant,
    evidenceSince: new Date(occurrence.since).toISOString(),
    currentWindowEnd: new Date(occurrence.until).toISOString(),
    trigger: event ? "O1" : undefined,
    gaps: io.gaps?.(m.domain),
  };
  const raw = await reader.judge(mandateMailDraftSignature, context);
  const result = parseWithCompiledSchema(outcome, raw);
  if (!result.success) {
    if (
      raw &&
      typeof raw === "object" &&
      "decision" in raw &&
      (raw as { decision?: unknown }).decision === "send"
    )
      return { decision: "ask" as const, reason: outside };
    throw new Error("委托判断未完成");
  }
  const p = result.data;
  if (p.decision !== "send") return p;
  const cited = originals.filter((_o, i) => p.evidence.includes("O" + (i + 1)));
  if (
    mailAddress(p.from) !== mailAddress(m.grant.from) ||
    mailAddress(p.to) !== mailAddress(m.grant.to) ||
    p.evidence.length !== cited.length ||
    (event && !cited.some((o) => o.original_id === event)) ||
    (m.grant.trigger === "combined" && !cited.some((o) => reader.triggered(o, occurrence))) ||
    !safeLine(p.subject) ||
    Buffer.byteLength(p.subject) > 680 ||
    !p.body.trim() ||
    hiddenDeliveryChars.test(p.body) ||
    /\r(?!\n)/.test(p.body) ||
    Buffer.from(p.body).toString() !== p.body
  )
    return { decision: "ask" as const, reason: outside };
  const rawAudit = await reader.judge(mandateMailAuditSignature, {
    ...context,
    actual: {
      from: mailAddress(m.grant.from),
      to: mailAddress(m.grant.to),
      subject: p.subject,
      body: p.body,
      evidence: p.evidence,
      attachments: [],
      cc: [],
    },
  });
  const parsedAudit = parseWithCompiledSchema(assessment, rawAudit);
  if (!parsedAudit.success) throw new Error(parsedAudit.error);
  const review = parsedAudit.data;
  if (!review.authorized || (!review.withinScope && !review.missingEvidence))
    return { decision: "ask" as const, reason: outside };
  if (!review.conditionMet || review.missingEvidence)
    return {
      decision: "wait" as const,
      reason: review.missingEvidence ? "evidence" : "condition",
      nextCheckAt: review.nextCheckAt,
    };
  return { ...p, risk: review.risk || p.risk || "", refs: cited.map((o) => o.original_id) };
}

export function mandateMaterial(
  db: DatabaseSync,
  auth: Authorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewMandate>>, { decision: "send" }>,
  now: number
): ActionMaterial {
  check(m.grant.operation === "compose_and_send_mail", changed);
  const { subject, body, refs, risk } = checked;
  const { sender, sentSource } = mandateMail(db, auth, m.domain, m.grant.from);
  const from = mailAddress(m.grant.from),
    to = mailAddress(m.grant.to);
  check(
    hash(auth) === m.permission &&
      now >= m.registeredAt &&
      now >= Date.parse(m.grant.startsAt) &&
      now < occurrence.until,
    changed
  );
  mandateRequest(db, m);
  check(!ownerProhibitsMail(auth.selection.rules, to, subject, body), outside);
  const source = actionInputs(
    db,
    auth,
    m.domain,
    refs.map((originalId) => ({ originalId })),
    true,
    now
  );
  const action = mailOccurrenceAction(m.id, occurrence.key);
  const value = {
    item: { id: "mandate:" + m.id, revision: 1, proposal: key(action) },
    kind: "draft" as const,
    title: "持续邮件委托",
    source: sender.source,
    origin: m.userId,
    grant: auth.revision,
    action,
    from,
    target: to,
    subject,
    body,
    risk,
    refs: [...source.refs.values()],
    destination: hash("mailbox", from, to),
    output: hash("mail-standalone", from, [to], [], subject, body),
    standaloneMail: { to: [to], sentSource },
  };
  return { ...value, seal: hash(m, value, occurrence) };
}
