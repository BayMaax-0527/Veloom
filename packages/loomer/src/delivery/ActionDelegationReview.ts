import { isAbsolute } from "node:path";
import { z } from "zod";
import { extractJsonFromModelText, parseWithCompiledSchema } from "../ldce/JsonSchemaTargets.js";
import { DEFAULT_LOCALE, type LocaleCode, type SignatureKernelId } from "../ldce/LocalePolicies.js";
import { compileSignatureRequest, type LoomSignature, type SignatureIO } from "../ldce/LoomSignature.js";
import { check, hash, key, type ModelPolicyHook, requireItem } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import { mailAddress } from "./ActionAddress.js";
import type { Grant } from "./ActionDelegation.js";
import { type Mandate, mailOccurrenceAction } from "./ActionMandates.js";
import { type ActionInputsOptions, type ActionMaterial, actionInputs } from "./ActionMaterial.js";
import { sentBindings, standaloneRecipient } from "./ActionScope.js";
import {
  checkDeliveryAccess,
  type DeliveryAuthorization,
  type DeliveryIO,
  type DeliveryOriginalRef,
  type DeliverySqliteInput,
  deliveryInputOriginal,
  deliveryOriginalEvent,
  ensureDeliverySqliteDriver,
  hiddenDeliveryChars,
  mailbox,
  safeLine,
} from "./DeliveryPrimitives.js";
import { principalProhibitsChannel } from "./Disclosure.js";
import {
  createMandateSignatures,
  type MandateStepContext,
  mandateAskDecisionSchema,
  mandateAuditAssessmentSchema,
  mandateMailSendSchema,
  mandateWaitDecisionSchema,
} from "./MandateSignatures.js";

const REVIEW_TEXT: Record<
  LocaleCode,
  {
    changed: string;
    outside: string;
    windowInvalid: string;
    windowOverlap: string;
    windowsExpired: string;
    targetInvalid: string;
    standingEvidenceInvalid: string;
    checkAddressesInvalid: string;
    scopeConditionMissing: string;
    incompleteJson: string;
    judgmentIncomplete: string;
    mandateMailTitle: string;
  }
> = {
  en: {
    changed: "Mandate sender account, authorization, or valid evidence has changed; verify the mandate.",
    outside:
      "Proposed content, condition, or target exceeds the standing mandate; confirm separately. Nothing was sent.",
    windowInvalid: "Specify a valid validity period and execution windows.",
    windowOverlap: "Execution windows must be non-overlapping and within the mandate validity period.",
    windowsExpired: "All execution windows have expired.",
    targetInvalid: "Specify authorized sender and recipient mailboxes, or project and relative file path.",
    standingEvidenceInvalid: "Specify explicit cross-window standing evidence scope.",
    checkAddressesInvalid: "Specify explicit inbox senders or sent-mail recipients to inspect.",
    scopeConditionMissing:
      "Specify content scope, trigger condition, and validity period in the same mandate.",
    incompleteJson: "Model did not return complete JSON; pending input preserved.",
    judgmentIncomplete: "Mandate evaluation did not complete.",
    mandateMailTitle: "Standing Email Mandate",
  },
  "zh-CN": {
    changed: "委托的发件账号、授权或有效依据已改变。请核对原委托。",
    outside: "本期拟发送内容、条件或对象超出原委托。请核对后另行授权，本次没有发送。",
    windowInvalid: "请明确有效期限和各期执行时间。",
    windowOverlap: "各期时段须互不重叠且在有效期限内。",
    windowsExpired: "所有执行时段都已过期。",
    targetInvalid: "请明确授权的发件和收件邮箱，或项目和项目内文件路径。",
    standingEvidenceInvalid: "请明确允许跨期沿用的依据。",
    checkAddressesInvalid: "请明确需要核对的来信或已发送邮件对象。",
    scopeConditionMissing: "请在同一条委托里写明内容范围、执行条件及期限。",
    incompleteJson: "模型未返回完整 JSON，已保留待处理输入",
    judgmentIncomplete: "委托判断未完成",
    mandateMailTitle: "持续邮件委托",
  },
};

export const outside = REVIEW_TEXT[DEFAULT_LOCALE].outside;

export function getOutsideMessage(locale: LocaleCode = DEFAULT_LOCALE): string {
  return REVIEW_TEXT[locale].outside;
}

export function validateMandate(
  grant: Grant,
  text: string,
  now: number,
  locale: LocaleCode = DEFAULT_LOCALE
): void {
  const msgs = REVIEW_TEXT[locale];
  const start = Date.parse(grant.startsAt);
  const end = Date.parse(grant.expiresAt);
  check(
    start < end && now < end && (grant.trigger === "event") === !grant.windows.length,
    msgs.windowInvalid
  );
  let previous = start;
  for (const window of grant.windows) {
    const a = Date.parse(window.start);
    const b = Date.parse(window.end);
    check(previous <= a && a < b && b <= end, msgs.windowOverlap);
    previous = b;
  }
  check(!grant.windows.length || previous > now, msgs.windowsExpired);
  check(
    grant.operation === "compose_and_send_mail"
      ? [grant.from, grant.to].every((v) => mailbox(v) && standaloneRecipient(text, v)) &&
          grant.from.toLowerCase() !== grant.to.toLowerCase()
      : [grant.project, grant.path].every((v) => safeLine(v) && text.includes(v)) &&
          !isAbsolute(grant.path) &&
          !grant.path.split(/[\\/]/).some((part) => !part || part.startsWith(".")) &&
          /\.(?:md|txt|rst|docx|pptx)$/i.test(grant.path),
    msgs.targetInvalid
  );
  if (grant.standingEvidence) {
    check(
      grant.trigger === "combined" &&
        text.includes(grant.standingEvidence) &&
        !hiddenDeliveryChars.test(grant.standingEvidence),
      msgs.standingEvidenceInvalid
    );
  }
  if (grant.operation === "compose_and_send_mail") {
    for (const addresses of [grant.checkSenders, grant.checkRecipients]) {
      if (!addresses) continue;
      check(
        (grant.trigger === "time" || addresses.length) &&
          new Set(addresses.map(mailAddress)).size === addresses.length &&
          addresses.every((v) => mailbox(v) && standaloneRecipient(text, v)),
        msgs.checkAddressesInvalid
      );
    }
  }
  check(
    [grant.scope, grant.condition].every((v) => text.includes(v) && !hiddenDeliveryChars.test(v)),
    msgs.scopeConditionMissing
  );
}

export function mandateMail(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  namespace: Namespace,
  from: string,
  locale: LocaleCode = DEFAULT_LOCALE
) {
  const msgs = REVIEW_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  const candidates = auth.bindings.filter(
    (b) => b.category === "mail" && b.domain === namespace && b.account === from.toLowerCase()
  );
  check(!auth.selection.blockOutbound && candidates.length === 1, msgs.changed);
  const sender = candidates[0]!;
  const sent = sentBindings(auth, sender);
  check(sent.length === 1, msgs.changed);
  checkDeliveryAccess(auth, [sender.source, sent[0]!.source], { locale });
  for (const b of [sender, sent[0]!]) {
    const row = driver
      .prepare(
        `SELECT cursor_token FROM sources_cursor WHERE domain=? AND category=? AND source_id=?
      AND collection_state='active' AND access_tier='full'`
      )
      .get<{ cursor_token: unknown }>(namespace, b.category, b.source);
    check(
      !b.localOnly &&
        row &&
        (JSON.parse(String(row.cursor_token || "{}")) as { fingerprint?: unknown }).fingerprint ===
          b.fingerprint,
      msgs.changed
    );
  }
  return { sender, sentSource: sent[0]!.source };
}

export function mandateRequest(
  db: DeliverySqliteInput,
  m: Mandate,
  locale: LocaleCode = DEFAULT_LOCALE
): string {
  const msgs = REVIEW_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  const hasTable = (name: string) =>
    Boolean(driver.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
  const turnTable = hasTable("agent_turns") ? "agent_turns" : hasTable("work_turns") ? "work_turns" : null;
  let row: { content_md: unknown } | undefined;
  if (turnTable) {
    row = driver
      .prepare(
        `SELECT content_md FROM ${turnTable} WHERE domain=? AND turn_id=? AND role='user'
      AND json_extract(execution_json,'$.status') IN ('completed','partial')`
      )
      .get<{ content_md: unknown }>(m.domain, m.userId);
  }
  if (!row && hasTable("conversation_turns")) {
    row = driver
      .prepare(
        "SELECT content_md FROM conversation_turns WHERE domain=? AND turn_id=? AND role='user' LIMIT 1"
      )
      .get<{ content_md: unknown }>(m.domain, m.userId);
  }
  check(row && hash(row.content_md) === m.requestHash, msgs.changed);
  return String(row.content_md);
}

/**
 * Wake checks need only identity, never the body. Completed event IDs and retries
 * survive restart even when multiple events arrive in one batch.
 */
export function mandateEvidence(
  db: DeliverySqliteInput,
  m: Mandate,
  now: number,
  locale: LocaleCode = DEFAULT_LOCALE
) {
  const msgs = REVIEW_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  const params = [m.domain, JSON.stringify(m.sources), now] as const;
  const base = `FROM originals o JOIN sources_cursor s USING(source_id)
    WHERE o.domain=? AND o.domain=s.domain AND s.collection_state='active' AND s.access_tier='full'
    AND o.source_id IN (SELECT value FROM json_each(?)) AND o.observed_at<=? AND o.active=1 AND o.ingest_status IN ('processed','pending') AND o.external_object<>''`;

  const recent = (): DeliveryOriginalRef[] =>
    driver
      .prepare("SELECT o.*,s.category " + base + " ORDER BY o.observed_at DESC,o.rowid DESC LIMIT 24")
      .all<DeliveryOriginalRef>(...params);
  const eventIds = (): IterableIterator<{ original_id: string }> =>
    driver
      .prepare(
        "SELECT o.original_id " +
          base +
          " AND o.ingest_status='processed' AND o.observed_at>=? ORDER BY o.observed_at,o.rowid"
      )
      .iterate<{ original_id: string }>(...params, Math.max(Date.parse(m.grant.startsAt), m.registeredAt));
  const event = (id: string): DeliveryOriginalRef =>
    requireItem(
      driver
        .prepare("SELECT o.*,s.category " + base + " AND o.original_id=?")
        .get<DeliveryOriginalRef>(...params, id),
      msgs.changed
    );
  const directory = (exclude: string[], offset: number) =>
    driver
      .prepare(
        "SELECT o.original_id,o.title,o.actor_name,o.occurred_at,s.category " +
          base +
          " AND o.original_id NOT IN (SELECT value FROM json_each(?)) ORDER BY o.observed_at DESC,o.rowid DESC LIMIT 25 OFFSET ?"
      )
      .all<Record<string, unknown>>(...params, JSON.stringify(exclude), offset);
  return {
    recent,
    revision: () => hash(driver.prepare("SELECT COUNT(*) n,MAX(o.rowid) latest " + base).get(...params)),
    eventIds,
    event,
    directory,
    firstObserved: (id: string) => deliveryOriginalEvent(driver, id, locale).observedAt,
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

export interface MandateReaderOptions {
  locale?: LocaleCode;
  kernelOverrides?: Readonly<Partial<Record<SignatureKernelId, string>>>;
  modelPolicyHook?: ModelPolicyHook;
}

/**
 * Shared paged evidence reader for both authoring and independent verification models.
 * Only source-text windows carry over to verification, never the author's notes.
 */
export function mandateReader(
  io: DeliveryIO,
  source: ReturnType<typeof mandateEvidence>,
  rows: DeliveryOriginalRef[],
  current: () => Promise<void>,
  coverage?: MailCoverage,
  options?: MandateReaderOptions
) {
  const locale = options?.locale ?? io.locale ?? DEFAULT_LOCALE;
  const msgs = REVIEW_TEXT[locale];
  const initial = rows.map((o) => o.original_id);
  let extra: { id: string; offset: number; text: string; next?: number }[] = [];

  const signatureIo: SignatureIO = {
    now: io.now,
    principal: io.principal,
    namespace: io.namespace,
    owner: io.owner,
    role: io.role,
    rules: io.rules,
    locale,
    domainPreset: io.domainPreset,
    modelId: io.modelId,
    modelPolicyHook: options?.modelPolicyHook ?? io.modelPolicyHook,
    infer: (req) => io.infer(req),
    remainingCalls: io.remainingCalls,
    signal: io.signal,
  };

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
      check(fileRef && io.readFile && !seenPages.has(offset), msgs.changed);
      seenPages.add(offset);
      file = await io.readFile(fileRef, offset);
      await current();
    };
    if (fileRef) await load(0);
    for (;;) {
      io.signal?.throwIfAborted();
      const limit = Math.min(3200, Math.floor(76800 / Math.max(1, rows.length)));
      const stepCtx: MandateStepContext = {
        hasDirectoryOrMore: directory.length > 0 || hasMore,
        hasFile: Boolean(fileRef),
      };
      const compiled = compileSignatureRequest(
        signatureIo,
        signature,
        stepCtx,
        {
          ...context,
          file,
          coverage,
          directory,
          hasMore,
          extra,
          readingNote,
          evidence: rows.map((o, i) => deliveryInputOriginal(o, "O" + (i + 1), limit, locale)),
        },
        {
          locale,
          ...(options?.kernelOverrides?.[signature.kernel]
            ? { kernelOverride: options.kernelOverrides[signature.kernel] }
            : {}),
        }
      );
      const rawReply = await io.infer(compiled.request);
      io.signal?.throwIfAborted();
      const rawText = typeof rawReply === "string" ? rawReply : rawReply.text;
      const extracted = extractJsonFromModelText(rawText);
      if (
        !extracted.ok ||
        !extracted.value ||
        typeof extracted.value !== "object" ||
        Array.isArray(extracted.value)
      ) {
        throw new Error(msgs.incompleteJson);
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
        const parsedReq = parseWithCompiledSchema(readingRequestSchema, normalized.readRequest ?? {}, {
          locale,
        });
        check(parsedReq.success && hasMore && !parsedReq.data.readMore.length, msgs.changed);
        await current();
        directory = page();
        readingNote = parsedReq.data.readingNote ?? readingNote;
        continue;
      }
      if (normalized.step === "continue_read") {
        const parsedReq = parseWithCompiledSchema(readingRequestSchema, normalized.readRequest ?? {}, {
          locale,
        });
        check(parsedReq.success && parsedReq.data.readMore.length > 0, msgs.changed);
        await current();
        readingNote = parsedReq.data.readingNote ?? readingNote;
        const size = Math.max(1, Math.floor(48000 / parsedReq.data.readMore.length));
        const available = new Map(rows.map((o, i) => ["O" + (i + 1), o]));
        extra = parsedReq.data.readMore.map(({ id, offset }) => {
          const row = available.get(id) ?? source.event(requireItem(ids.get(id), msgs.changed));
          const segment = hash(row.original_id, offset);
          check(!seen.has(segment) && (offset === 0 || offset < row.raw_text.length), msgs.changed);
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
    triggered: (o: DeliveryOriginalRef, occurrence: Occurrence) =>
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

export interface ReviewMandateOptions {
  locale?: LocaleCode;
}

/**
 * Dual-model standing mail mandate review:
 * 1. Authoring pass (`mandateMailDraftSignature`, `retryable: false`)
 * 2. Independent audit pass (`mandateMailAuditSignature`, `strict_auditor`, `retryable: false`)
 */
export async function reviewMandate(
  io: DeliveryIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader,
  options?: ReviewMandateOptions
) {
  const locale = options?.locale ?? io.locale ?? DEFAULT_LOCALE;
  const msgs = REVIEW_TEXT[locale];
  check(m.grant.operation === "compose_and_send_mail", msgs.changed);
  const signatures = createMandateSignatures(locale);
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
  const raw = await reader.judge(signatures.mandateMailDraftSignature, context);
  const result = parseWithCompiledSchema(outcome, raw, { locale });
  if (!result.success) {
    if (
      raw &&
      typeof raw === "object" &&
      "decision" in raw &&
      (raw as { decision?: unknown }).decision === "send"
    )
      return { decision: "ask" as const, reason: msgs.outside };
    throw new Error(msgs.judgmentIncomplete);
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
  ) {
    return { decision: "ask" as const, reason: msgs.outside };
  }
  const rawAudit = await reader.judge(signatures.mandateMailAuditSignature, {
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
  const parsedAudit = parseWithCompiledSchema(assessment, rawAudit, { locale });
  if (!parsedAudit.success) throw new Error(parsedAudit.error);
  const review = parsedAudit.data;
  if (!review.authorized || (!review.withinScope && !review.missingEvidence)) {
    return { decision: "ask" as const, reason: msgs.outside };
  }
  if (!review.conditionMet || review.missingEvidence) {
    return {
      decision: "wait" as const,
      reason: review.missingEvidence ? "evidence" : "condition",
      nextCheckAt: review.nextCheckAt,
    };
  }
  return { ...p, risk: review.risk || p.risk || "", refs: cited.map((o) => o.original_id) };
}

export interface MandateMaterialOptions extends ActionInputsOptions {
  productAliases?: readonly string[];
}

export function mandateMaterial(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewMandate>>, { decision: "send" }>,
  now: number,
  options?: MandateMaterialOptions
): ActionMaterial {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const msgs = REVIEW_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  check(m.grant.operation === "compose_and_send_mail", msgs.changed);
  const { subject, body, refs, risk } = checked;
  const { sender, sentSource } = mandateMail(driver, auth, m.domain, m.grant.from, locale);
  const from = mailAddress(m.grant.from);
  const to = mailAddress(m.grant.to);
  check(
    hash(auth) === m.permission &&
      now >= m.registeredAt &&
      now >= Date.parse(m.grant.startsAt) &&
      now < occurrence.until,
    msgs.changed
  );
  mandateRequest(driver, m, locale);
  check(
    !principalProhibitsChannel(auth.selection.rules, to, subject, body, {
      channel: "email",
      principal: auth.selection.principal,
      productAliases: options?.productAliases,
    }),
    msgs.outside
  );
  const source = actionInputs(
    driver,
    auth,
    m.domain,
    refs.map((originalId) => ({ originalId })),
    true,
    now,
    options
  );
  const action = mailOccurrenceAction(m.id, occurrence.key);
  const value = {
    item: { id: "mandate:" + m.id, revision: 1, proposal: key(action) },
    kind: "draft" as const,
    title: msgs.mandateMailTitle,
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
