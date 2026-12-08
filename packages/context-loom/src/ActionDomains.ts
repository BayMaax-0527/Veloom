import type { LoomDomainScope, LoomSubmitActionInput } from "../../shared/src/LoomTypes.js";
import { LoomGuardrailError } from "./Guardrails.js";
import { getInference, getRule, type KernelDbContext } from "./KernelContext.js";
import { readDoc } from "./KernelDocs.js";
import { readEvidence } from "./KernelEvidenceRules.js";

/** Follow the evidence the card actually compiles, including referenced sections and inferences. */
export function resolveActionDomain(ctx: KernelDbContext, input: Pick<LoomSubmitActionInput,
  "actionKind" | "title" | "domainScope" | "evidenceVersionIds" | "compiledInferenceIds" | "compiledAnchorIds" | "compiledRuleIds"
>): LoomDomainScope {
  const evidenceIds = new Set(input.evidenceVersionIds);
  const anchorIds = new Set(input.compiledAnchorIds);
  for (const id of input.compiledInferenceIds) {
    const inference = getInference(ctx, id);
    inference?.evidenceVersionIds.forEach((evidenceId) => evidenceIds.add(evidenceId));
    inference?.anchorRefs.forEach((anchor) => anchorIds.add(anchor.anchorId));
  }
  for (const id of input.compiledRuleIds ?? []) {
    const rule = getRule(ctx, id);
    rule?.evidenceVersionIds.forEach((evidenceId) => evidenceIds.add(evidenceId));
    if (rule?.sourceAnchorId) anchorIds.add(rule.sourceAnchorId);
  }
  for (const docId of new Set([...anchorIds].map((id) => id.split("::")[0]))) {
    const doc = readDoc(ctx, docId, "semantic");
    for (const section of doc?.semantics.sectionAnchors ?? []) {
      if (anchorIds.has(section.anchorId)) section.evidenceVersionIds.forEach((id) => evidenceIds.add(id));
    }
  }
  const cited = new Set(readEvidence(ctx, [...evidenceIds]).map((e) => e.metadata.domainScope));
  const domain = input.domainScope === "work" || input.domainScope === "personal" ? input.domainScope
    : cited.has("personal") && !cited.has("work") ? "personal" : "work";
  if ((input.actionKind === "draft" || input.actionKind === "plan") && cited.has(domain === "work" ? "personal" : "work")) {
    throw new LoomGuardrailError("DOMAIN_ISOLATION_VIOLATION",
      `工作/个人隔离拦截：${domain === "work" ? "工作" : "个人"}行动「${input.title}」引用了另一归属域的证据，请拆分处理`);
  }
  return domain;
}
