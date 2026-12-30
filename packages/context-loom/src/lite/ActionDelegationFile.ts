import type { DatabaseSync } from "node:sqlite";
import {
  type DeliveryOriginalRef,
  fileMaterial as loomerFileMaterial,
  mandateFile as loomerMandateFile,
  reviewFile as loomerReviewFile,
  type SourceCheck,
} from "@loomer/core/delivery";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import type { Authorization, Binding } from "../core/Contracts.js";
import { allowsIsolatedNonTargetGaps } from "../core/SourceVerification.js";
import type { FileMandate } from "./ActionDelegation.js";
import type { MandateReader, Occurrence } from "./ActionDelegationReview.js";
import type { Mandate } from "./ActionMandates.js";
import type { ActionMaterial } from "./ActionMaterial.js";
import { validLiteOriginalId } from "./LoomOriginalVersions.js";
import type { LiteIO, Original } from "./LoomWork.js";

export function mandateFile(
  db: DatabaseSync,
  auth: Authorization,
  domain: LiteDomain,
  grant: FileMandate,
  now: number
) {
  return loomerMandateFile(db, auth, domain, grant, now, {
    locale: "zh-CN",
    allowsIsolatedNonTargetGaps: (binding, gaps, cited) =>
      allowsIsolatedNonTargetGaps(binding as Binding, gaps, cited),
    validOriginalId: (binding, row) => validLiteOriginalId(binding as Binding, row),
  }) as { file: Original; binding: Binding; ref: SourceCheck };
}

export function reviewFile(
  io: LiteIO,
  m: Mandate,
  text: string,
  occurrence: Occurrence,
  reader: MandateReader,
  file: Original
) {
  return loomerReviewFile(io, m, text, occurrence, reader, file as unknown as DeliveryOriginalRef, {
    locale: "zh-CN",
  });
}

export function fileMaterial(
  db: DatabaseSync,
  auth: Authorization,
  m: Mandate,
  occurrence: Occurrence,
  checked: Extract<Awaited<ReturnType<typeof reviewFile>>, { decision: "replace" }>,
  now: number
): ActionMaterial {
  return loomerFileMaterial(db, auth, m, occurrence, checked, now, {
    locale: "zh-CN",
    allowsIsolatedNonTargetGaps: (binding, gaps, cited) =>
      allowsIsolatedNonTargetGaps(binding as Binding, gaps, cited),
    validOriginalId: (binding, row) => validLiteOriginalId(binding as Binding, row),
  }) as ActionMaterial;
}
