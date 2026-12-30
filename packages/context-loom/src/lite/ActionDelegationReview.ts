import type { DatabaseSync } from "node:sqlite";
import {
  assessment,
  type DeliveryOriginalRef,
  getOutsideMessage,
  type MailCoverage,
  mandateEvidence as loomerMandateEvidence,
  mandateMail as loomerMandateMail,
  mandateMaterial as loomerMandateMaterial,
  mandateReader as loomerMandateReader,
  mandateRequest as loomerMandateRequest,
  type Occurrence,
  reviewMandate as loomerReviewMandate,
  validateMandate as loomerValidateMandate,
  waitDecision,
} from "@loomer/core/delivery";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { Authorization, Binding } from "../core/Contracts.js";
import { allowsIsolatedNonTargetGaps } from "../core/SourceVerification.js";
import { createVeloomModelPolicyHook } from "../veloom/VeloomStoragePorts.js";
import type { Grant } from "./ActionDelegation.js";
import type { Mandate } from "./ActionMandates.js";
import type { ActionMaterial } from "./ActionMaterial.js";
import { validLiteOriginalId } from "./LoomOriginalVersions.js";
import { SIGNATURE_KERNELS } from "./LoomSignature.js";
import type { LiteIO, Original } from "./LoomWork.js";

export { assessment, type MailCoverage, type Occurrence, waitDecision };

export const outside = getOutsideMessage("zh-CN");

export function validateMandate(grant: Grant, text: string, now: number): void {
  loomerValidateMandate(grant, text, now, "zh-CN");
}

export function mandateMail(db: DatabaseSync, auth: Authorization, domain: LiteDomain, from: string) {
  return loomerMandateMail(db, auth, domain, from, "zh-CN") as {
    sender: Binding;
    sentSource: string;
  };
}

export function mandateRequest(db: DatabaseSync, m: Mandate): string {
  return loomerMandateRequest(db, m, "zh-CN");
}

export function mandateEvidence(db: DatabaseSync, m: Mandate, now: number) {
  const source = loomerMandateEvidence(db, m, now, "zh-CN");
  return {
    ...source,
    recent: () => source.recent() as unknown as Original[],
    event: (id: string) => source.event(id) as unknown as Original,
  };
}

export function mandateReader(
  io: LiteIO,
  source: ReturnType<typeof mandateEvidence>,
  rows: Original[],
  current: () => Promise<void>,
  coverage?: MailCoverage
) {
  return loomerMandateReader(
    io,
    source as unknown as ReturnType<typeof loomerMandateEvidence>,
    rows as unknown as DeliveryOriginalRef[],
    current,
    coverage,
    {
      locale: "zh-CN",
      kernelOverrides: SIGNATURE_KERNELS,
      modelPolicyHook: createVeloomModelPolicyHook(),
    }
  );
}

export type MandateReader = ReturnType<typeof mandateReader>;

export function reviewMandate(
  io: LiteIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader
) {
  return loomerReviewMandate(io, m, text, occurrence, reader, { locale: "zh-CN" });
}

export function mandateMaterial(
  db: DatabaseSync,
  auth: Authorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewMandate>>, { decision: "send" }>,
  now: number
): ActionMaterial {
  return loomerMandateMaterial(db, auth, m, occurrence, checked, now, {
    locale: "zh-CN",
    productAliases: ["loomi"],
    allowsIsolatedNonTargetGaps: (binding, gaps, cited) =>
      allowsIsolatedNonTargetGaps(binding as Binding, gaps, cited),
    validOriginalId: (binding, row) => validLiteOriginalId(binding as Binding, row),
  }) as ActionMaterial;
}
