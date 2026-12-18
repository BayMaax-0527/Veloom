import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { DeliveryCommand, DeliveryResult } from "../../../packages/context-loom/src/core/Delivery.js";
import { ActionJournal } from "../../../packages/context-loom/src/lite/ActionJournal.js";
import { actionMaterial } from "../../../packages/context-loom/src/lite/ActionMaterial.js";
import type { DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import {
  DesktopDelivery,
  reviewedFiles,
  type ConfirmDelivery,
  type ConfirmDeliveryBatch,
  type DeliveryAccess,
} from "./CoreDelivery.js";
import { attachmentOutput } from "./CoreDeliveryAttachments.js";
import type { MainRuntime } from "./MainRuntime.js";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/);
const selection = z.strictObject({ id, revision: z.number().int().positive(), proposal: id });
export type AppliedProduct = { cardId: string; productId: string; revision: number };

// Only the writer changes. Native consent, route verification, revocation, timers
// and transports all go through the same DesktopDelivery implementation.
export class ActionDelivery extends DesktopDelivery {
  private readonly journal: ActionJournal;
  constructor(
    rt: MainRuntime,
    db: DatabaseSync,
    access: () => Promise<DeliveryAccess>,
    changed: (applied?: AppliedProduct) => void,
    options: {
      now?: () => number;
      confirm?: ConfirmDelivery;
      confirmBatch?: ConfirmDeliveryBatch;
      trash?: (path: string) => Promise<void>;
    } = {}
  ) {
    const now = options.now ?? Date.now;
    const journal = new ActionJournal(join(rt.dataDir, "loom-core"), db, now);
    const call = async (_op: "delivery", command: DeliveryCommand): Promise<DeliveryResult> => {
      // Terminal commands must still be recordable while the configuration store
      // is locked for restore or shutdown. Never wait for the lock in that path.
      const needsAccess = ["authorize", "review", "list", "claim", "permit", "prepare"].includes(command.op);
      let scope = needsAccess ? await access() : undefined;
      const material = (item: DeliverySelection) => {
        check(scope?.enabled, "当前授权已停用");
        return actionMaterial(db, scope.auth, item, now());
      };
      let digest: string | undefined;
      if (command.op === "authorize" || command.op === "review") {
        const m = material(command.item);
        if (m.attachments?.length) {
          check(scope && (command.op === "review" || m.seal === command.seal), "附件清单或版本已变化");
          const files = await reviewedFiles(scope, m);
          digest = attachmentOutput(m.output, files);
          scope = await access();
          check(material(command.item).seal === m.seal, "审阅期间材料或权限已变化");
        }
      }
      const result = journal.handle(command, material, digest);
      if (result.applied && result.receipt) {
        const { id, proposal, revision } = result.receipt.item;
        try {
          changed({ cardId: id, productId: proposal, revision });
        } catch {
          /* The receipt is already committed. */
        }
      }
      return result;
    };
    super(
      rt,
      { call },
      access,
      options.confirm ??
        (async (review, window) => (await import("./CoreConfirm.js")).confirmDelivery(rt)(review, window)),
      changed,
      {
        now,
        trash: options.trash,
        parseItem: (item) => selection.safeParse(item),
        confirmBatch:
          options.confirmBatch ??
          (async (reviews, window) => (await import("./CoreConfirm.js")).confirmBatch(rt)(reviews, window)),
      }
    );
    this.journal = journal;
  }
  guards() {
    return this.journal.guards();
  }
  importGuards(guards: readonly string[]) {
    this.journal.importGuards(guards);
  }
  override async close() {
    await super.close();
    this.journal.close();
  }
}
