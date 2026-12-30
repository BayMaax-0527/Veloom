import type { DatabaseSync } from "node:sqlite";
import {
  type ActionMaterial as LoomerActionMaterial,
  actionInputs as loomerActionInputs,
  actionMaterial as loomerActionMaterial,
} from "@loomer/core/delivery";
import type { DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import type { LiteCitation, LiteDomain, LiteFilePlan } from "@veloom/shared/LoomLite.js";
import type { Authorization, Binding } from "../core/Contracts.js";
import { allowsIsolatedNonTargetGaps } from "../core/SourceVerification.js";
import { validLiteOriginalId } from "./LoomOriginalVersions.js";
import { assertWaitingSatisfiedForDelivery } from "./LoomWorkWaiting.js";

export { standaloneRecipient, standaloneSender, standaloneSnapshot } from "./ActionScope.js";

export type ActionMaterial = Omit<LoomerActionMaterial, "officePlan"> & {
  officePlan?: LiteFilePlan;
};

export function actionInputs(
  db: DatabaseSync,
  auth: Authorization,
  domain: string,
  ids: LiteCitation[],
  outgoing: boolean,
  now: number
) {
  return loomerActionInputs(db, auth, domain, ids, outgoing, now, {
    locale: "zh-CN",
    allowsIsolatedNonTargetGaps: (binding, gaps, cited) =>
      allowsIsolatedNonTargetGaps(binding as Binding, gaps, cited),
    validOriginalId: (binding, row) => validLiteOriginalId(binding as Binding, row),
  });
}

export function actionMaterial(
  db: DatabaseSync,
  auth: Authorization,
  item: DeliverySelection,
  now = Date.now()
): ActionMaterial {
  return loomerActionMaterial(db, auth, item, now, {
    locale: "zh-CN",
    productAliases: ["loomi"],
    allowsIsolatedNonTargetGaps: (binding, gaps, cited) =>
      allowsIsolatedNonTargetGaps(binding as Binding, gaps, cited),
    validOriginalId: (binding, row) => validLiteOriginalId(binding as Binding, row),
    assertWaitingSatisfied: (_driver, work, external) =>
      assertWaitingSatisfiedForDelivery(
        db,
        {
          work_id: work.work_id,
          domain: work.domain as LiteDomain,
          next_steps_json: work.next_steps_json,
        },
        external
      ),
  }) as ActionMaterial;
}
