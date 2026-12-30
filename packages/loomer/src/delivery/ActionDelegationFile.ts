import { z } from "zod";
import { parseWithCompiledSchema } from "../ldce/JsonSchemaTargets.js";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash, key, requireItem } from "../ldce/Primitives.js";
import type { Namespace } from "../storage/MemoryPrimitives.js";
import type { FileMandate } from "./ActionDelegation.js";
import {
  assessment,
  type MandateReader,
  mandateRequest,
  type Occurrence,
  waitDecision,
} from "./ActionDelegationReview.js";
import type { Mandate } from "./ActionMandates.js";
import { type ActionInputsOptions, type ActionMaterial, actionInputs } from "./ActionMaterial.js";
import {
  type DeliveryAuthorization,
  type DeliveryIO,
  type DeliveryOriginalRef,
  type DeliverySqliteInput,
  ensureDeliverySqliteDriver,
  hiddenDeliveryChars,
} from "./DeliveryPrimitives.js";
import {
  createMandateSignatures,
  mandateAskDecisionSchema,
  mandateFileReplaceSchema,
} from "./MandateSignatures.js";

const FILE_MANDATE_TEXT: Record<
  LocaleCode,
  {
    changed: string;
    outsideReason: string;
    title: string;
  }
> = {
  en: {
    changed: "Mandated project, file, or revision has changed; please review.",
    outsideReason:
      "File, edit scope, or trigger condition does not match this mandate. File was not modified.",
    title: "Standing Workspace Mandate",
  },
  "zh-CN": {
    changed: "委托的项目、文件或版本已变化，请核对。",
    outsideReason: "文件、修改范围或条件不符合本次授权。本次未修改文件。",
    title: "持续工作区委托",
  },
};

export function mandateFile(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  namespace: Namespace,
  grant: FileMandate,
  now: number,
  options?: ActionInputsOptions
) {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const msgs = FILE_MANDATE_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  const candidates = auth.bindings.filter(
    (b) => b.category === "workspace" && b.domain === namespace && b.label === grant.project
  );
  check(candidates.length === 1 && !candidates[0]!.localOnly, msgs.changed);
  const binding = candidates[0]!;
  const files = driver
    .prepare(
      `SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id)
    WHERE o.source_id=? AND o.domain=? AND o.external_object=? AND o.locator=? AND o.active=1`
    )
    .all<DeliveryOriginalRef>(binding.source, namespace, grant.path, grant.path);
  check(files.length === 1, msgs.changed);
  const file = files[0]!;
  const { refs } = actionInputs(
    driver,
    auth,
    namespace,
    [{ originalId: file.original_id }],
    true,
    now,
    options
  );
  return { file, binding, ref: requireItem(refs.get(file.original_id), msgs.changed) };
}

const answer = z.discriminatedUnion("decision", [
  mandateFileReplaceSchema,
  waitDecision,
  mandateAskDecisionSchema,
]);

export interface ReviewFileOptions {
  locale?: LocaleCode;
}

/**
 * Dual-model standing file patch mandate review:
 * 1. Patch authoring pass (`mandateFilePatchSignature`, `retryable: false`)
 * 2. Host programmatic verification (`io.verifyPlan`)
 * 3. Independent audit pass (`mandateFileAuditSignature`, `strict_auditor`, `retryable: false`)
 */
export async function reviewFile(
  io: DeliveryIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader,
  file: DeliveryOriginalRef,
  options?: ReviewFileOptions
) {
  const locale = options?.locale ?? io.locale ?? DEFAULT_LOCALE;
  const msgs = FILE_MANDATE_TEXT[locale];
  const outside = { decision: "ask" as const, reason: msgs.outsideReason };
  check(m.grant.operation === "replace_file_text" && io.verifyPlan && io.readFile, msgs.changed);
  const signatures = createMandateSignatures(locale);
  const originals = reader.rows;
  const context = {
    text,
    grant: m.grant,
    trigger: occurrence.eventId ? "O1" : undefined,
    evidenceSince: new Date(occurrence.since).toISOString(),
    currentWindowEnd: new Date(occurrence.until).toISOString(),
    gaps: io.gaps?.(m.domain),
  };
  const rawPatch = await reader.judge(signatures.mandateFilePatchSignature, context, file.original_id);
  const out = parseWithCompiledSchema(answer, rawPatch, { locale });
  if (!out.success) return outside;
  const p = out.data;
  if (p.decision !== "replace") return p;
  const cited = originals.filter((_o, i) => p.evidence.includes("O" + (i + 1)));
  if (
    p.project !== m.grant.project ||
    p.path !== m.grant.path ||
    hiddenDeliveryChars.test(p.before + p.after) ||
    !p.before.trim() ||
    !p.after.trim() ||
    p.before === p.after ||
    p.evidence.length !== cited.length ||
    (occurrence.eventId && !cited.some((o) => o.original_id === occurrence.eventId)) ||
    (m.grant.trigger === "combined" && !cited.some((o) => reader.triggered(o, occurrence)))
  ) {
    return outside;
  }
  const plan = await io.verifyPlan({
    id: key(m.id, occurrence.key),
    revision: 1,
    fileRef: file.original_id,
    intent: { op: "replace_text", before: p.before, after: p.after },
  });
  check(plan.verified && plan.preview && plan.seal && plan.fileRef === file.original_id, msgs.changed);
  const rawAudit = await reader.judge(
    signatures.mandateFileAuditSignature,
    {
      ...context,
      actual: { project: p.project, path: p.path, preview: plan.preview, evidence: p.evidence },
    },
    file.original_id
  );
  const parsedAudit = parseWithCompiledSchema(assessment, rawAudit, { locale });
  if (!parsedAudit.success) throw new Error(parsedAudit.error);
  const review = parsedAudit.data;
  if (!review.authorized || (!review.withinScope && !review.missingEvidence)) return outside;
  if (!review.conditionMet || review.missingEvidence) {
    return {
      decision: "wait" as const,
      reason: review.missingEvidence ? "evidence" : "condition",
      nextCheckAt: review.nextCheckAt,
    };
  }
  return {
    decision: "replace" as const,
    plan,
    refs: cited.map((o) => o.original_id),
    risk: review.risk || p.risk || "",
  };
}

export function fileMaterial(
  db: DeliverySqliteInput,
  auth: DeliveryAuthorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewFile>>, { decision: "replace" }>,
  now: number,
  options?: ActionInputsOptions
): ActionMaterial {
  const locale = options?.locale ?? DEFAULT_LOCALE;
  const msgs = FILE_MANDATE_TEXT[locale];
  const driver = ensureDeliverySqliteDriver(db);
  check(
    m.grant.operation === "replace_file_text" &&
      hash(auth) === m.permission &&
      now >= m.registeredAt &&
      now >= Date.parse(m.grant.startsAt) &&
      now < occurrence.until,
    msgs.changed
  );
  mandateRequest(driver, m, locale);
  const { file, binding } = mandateFile(driver, auth, m.domain, m.grant, now, options);
  const { plan, risk } = checked;
  check(
    plan.intent.op === "replace_text" && plan.fileRef === file.original_id && plan.seal && plan.preview,
    msgs.changed
  );
  const source = actionInputs(
    driver,
    auth,
    m.domain,
    [file.original_id, ...checked.refs].map((originalId) => ({ originalId })),
    true,
    now,
    options
  );
  const action = hash("mandate-file", m.id, occurrence.key);
  const material = {
    item: { id: "mandate:" + m.id, revision: 1, proposal: key(action) },
    kind: "patch" as const,
    title: msgs.title,
    source: binding.source,
    origin: file.original_id,
    grant: auth.revision,
    action,
    from: binding.label,
    target: file.locator,
    subject: file.title,
    body: plan.preview,
    risk,
    refs: [...source.refs.values()],
    destination: hash(binding.source, file.locator),
    output: plan.seal,
    ...(/\.(?:docx|pptx)$/i.test(file.locator) ? { officePlan: plan } : { patch: plan.intent }),
  };
  return { ...material, seal: hash(m, material, occurrence) };
}
