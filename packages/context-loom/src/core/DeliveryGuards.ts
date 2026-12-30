import {
  deliveryGuards as loomerDeliveryGuards,
  deliveryKeys as loomerDeliveryKeys,
  guardedDelivery as loomerGuardedDelivery,
  restoreDeliveryGuards as loomerRestoreDeliveryGuards,
} from "@loomer/core/delivery";
import type { CoreDatabase } from "./Database.js";
import type { DeliveryMaterial } from "./DeliveryPrimitives.js";

type Action = Pick<DeliveryMaterial, "action" | "output" | "destination">;

export function deliveryKeys(action: string, copy: string): [string, string] {
  return loomerDeliveryKeys(action, copy, "zh-CN");
}

export function guardedDelivery(db: CoreDatabase, m: Action): boolean {
  return loomerGuardedDelivery(db, m, "zh-CN");
}

/** Snapshot carries denial keys only. No receipt, authorization or source data. */
export function deliveryGuards(db: CoreDatabase): string[] {
  return loomerDeliveryGuards(db, "zh-CN");
}

export function restoreDeliveryGuards(db: CoreDatabase, guards: readonly string[]): void {
  loomerRestoreDeliveryGuards(db, guards, "zh-CN");
}
