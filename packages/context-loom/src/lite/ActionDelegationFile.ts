import { parseWithCompiledSchema } from "@veloom/shared/JsonSchemaTargets.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { check, hash, key, requireItem, type Authorization } from "../core/Contracts.js";
import { hiddenDeliveryChars } from "../core/DeliveryPrimitives.js";
import type { FileMandate } from "./ActionDelegation.js";
import {
  assessment,
  mandateRequest,
  type MandateReader,
  type Occurrence,
  waitDecision,
} from "./ActionDelegationReview.js";
import type { Mandate } from "./ActionMandates.js";
import { actionInputs, type ActionMaterial } from "./ActionMaterial.js";
import {
  mandateAskDecisionSchema,
  mandateFileAuditSignature,
  mandateFilePatchSignature,
  mandateFileReplaceSchema,
} from "./LoomMandateSignatures.js";
import type { LiteIO, Original } from "./LoomWork.js";

const changed = "委托的项目、文件或版本已变化，请核对。";
const outside = { decision: "ask" as const, reason: "文件、修改范围或条件不符合本次授权。本次未修改文件。" };

export function mandateFile(
  db: DatabaseSync,
  auth: Authorization,
  domain: LiteDomain,
  grant: FileMandate,
  now: number
) {
  const candidates = auth.bindings.filter(
    (b) => b.category === "workspace" && b.domain === domain && b.label === grant.project
  );
  check(candidates.length === 1 && !candidates[0].localOnly, changed);
  const binding = candidates[0];
  const files = db
    .prepare(`SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id)
    WHERE o.source_id=? AND o.domain=? AND o.external_object=? AND o.locator=? AND o.active=1`)
    .all(binding.source, domain, grant.path, grant.path) as unknown as Original[];
  check(files.length === 1, changed);
  const file = files[0];
  const { refs } = actionInputs(db, auth, domain, [{ originalId: file.original_id }], true, now);
  return { file, binding, ref: requireItem(refs.get(file.original_id), changed) };
}

const answer = z.discriminatedUnion("decision", [
  mandateFileReplaceSchema,
  waitDecision,
  mandateAskDecisionSchema,
]);

export async function reviewFile(
  io: LiteIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader,
  file: Original
) {
  check(m.grant.operation === "replace_file_text" && io.verifyPlan && io.readFile, changed);
  const originals = reader.rows;
  const context = {
    text,
    grant: m.grant,
    trigger: occurrence.eventId ? "O1" : undefined,
    evidenceSince: new Date(occurrence.since).toISOString(),
    currentWindowEnd: new Date(occurrence.until).toISOString(),
    gaps: io.gaps?.(m.domain),
  };
  const rawPatch = await reader.judge(mandateFilePatchSignature, context, file.original_id);
  const out = parseWithCompiledSchema(answer, rawPatch);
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
  )
    return outside;
  const plan = await io.verifyPlan({
    id: key(m.id, occurrence.key),
    revision: 1,
    fileRef: file.original_id,
    intent: { op: "replace_text", before: p.before, after: p.after },
  });
  check(plan.verified && plan.preview && plan.seal && plan.fileRef === file.original_id, changed);
  const rawAudit = await reader.judge(
    mandateFileAuditSignature,
    {
      ...context,
      actual: { project: p.project, path: p.path, preview: plan.preview, evidence: p.evidence },
    },
    file.original_id
  );
  const parsedAudit = parseWithCompiledSchema(assessment, rawAudit);
  if (!parsedAudit.success) throw new Error(parsedAudit.error);
  const review = parsedAudit.data;
  if (!review.authorized || (!review.withinScope && !review.missingEvidence)) return outside;
  if (!review.conditionMet || review.missingEvidence)
    return {
      decision: "wait" as const,
      reason: review.missingEvidence ? "evidence" : "condition",
      nextCheckAt: review.nextCheckAt,
    };
  return {
    decision: "replace" as const,
    plan,
    refs: cited.map((o) => o.original_id),
    risk: review.risk || p.risk || "",
  };
}

export function fileMaterial(
  db: DatabaseSync,
  auth: Authorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewFile>>, { decision: "replace" }>,
  now: number
): ActionMaterial {
  check(
    m.grant.operation === "replace_file_text" &&
      hash(auth) === m.permission &&
      now >= m.registeredAt &&
      now >= Date.parse(m.grant.startsAt) &&
      now < occurrence.until,
    changed
  );
  mandateRequest(db, m);
  const { file, binding } = mandateFile(db, auth, m.domain, m.grant, now);
  const { plan, risk } = checked;
  check(
    plan.intent.op === "replace_text" && plan.fileRef === file.original_id && plan.seal && plan.preview,
    changed
  );
  const source = actionInputs(
    db,
    auth,
    m.domain,
    [file.original_id, ...checked.refs].map((originalId) => ({ originalId })),
    true,
    now
  );
  const action = hash("mandate-file", m.id, occurrence.key);
  const material = {
    item: { id: "mandate:" + m.id, revision: 1, proposal: key(action) },
    kind: "patch" as const,
    title: "持续工作区委托",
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
