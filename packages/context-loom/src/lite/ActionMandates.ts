import type { DatabaseSync } from "node:sqlite";
import {
  ActionMandates as LoomerActionMandates,
  type Checkpoint as LoomerCheckpoint,
  type Mandate as LoomerMandate,
  type MandateStatus,
  mailOccurrenceAction,
} from "@loomer/core/delivery";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

export { mailOccurrenceAction, type MandateStatus };

export type Mandate = LoomerMandate<LiteDomain>;
export type Checkpoint = LoomerCheckpoint<LiteDomain>;

export class ActionMandates extends LoomerActionMandates<LiteDomain> {
  constructor(db: DatabaseSync) {
    super(db, { locale: "zh-CN" });
  }
}
