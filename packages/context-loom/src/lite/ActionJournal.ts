import type { DatabaseSync } from "node:sqlite";
import { ActionJournal as LoomerActionJournal } from "@loomer/core/delivery";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { createVeloomFileDisposalPort } from "../veloom/VeloomStoragePorts.js";

export class ActionJournal extends LoomerActionJournal<LiteDomain> {
  constructor(directory: string, history: DatabaseSync, now = Date.now) {
    super(directory, { history, now, locale: "zh-CN", disposal: createVeloomFileDisposalPort() });
  }
}
