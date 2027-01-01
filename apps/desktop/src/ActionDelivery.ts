import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { check } from "@veloom/context-loom/core/Contracts.js";
import type { DeliveryCommand, DeliveryResult } from "@veloom/context-loom/core/DeliveryPrimitives.js";
import { ActionJournal } from "@veloom/context-loom/lite/ActionJournal.js";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { actionMaterial } from "@veloom/context-loom/lite/ActionMaterial.js";
import type { DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import {
  DesktopDelivery,
  reviewedFiles,
  remote,
  deliveryFileContext,
  type ConfirmDelivery,
  type ConfirmDeliveryBatch,
  type DeliveryAccess,
} from "./CoreDelivery.js";
import { mailCoverage } from "./ActionMailCoverage.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import { ActionDelegations } from "./ActionDelegations.js";
import { mandateMail } from "@veloom/context-loom/lite/ActionDelegationReview";
import { mandateFile } from "@veloom/context-loom/lite/ActionDelegationFile";
import { fileRoute } from "./CoreDeliveryFile.js";
import { mailRoute } from "./CoreDeliveryMail.js";
import { attachmentOutput } from "./CoreDeliveryAttachments.js";
import { outboundMessageId } from "./CoreMail.js";
import type { MainRuntime } from "./MainRuntime.js";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/);
const selection = z.strictObject({ id, revision: z.number().int().positive(), proposal: id });
export type AppliedProduct = {
  cardId: string;
  productId: string;
  revision: number;
};
export type AppliedDeliveryEnvelope = {
  messageId?: string;
  mailboxSource?: string;
};

// Only the writer changes. Native consent, route verification, revocation, timers
// and transports all go through the same DesktopDelivery implementation.
export class ActionDelivery extends DesktopDelivery {
  readonly delegations: ActionDelegations;
  private readonly journal: ActionJournal;
  constructor(
    rt: MainRuntime,
    db: DatabaseSync,
    access: () => Promise<DeliveryAccess>,
    changed: (applied?: AppliedProduct, envelope?: AppliedDeliveryEnvelope) => void,
    options: {
      now?: () => number;
      confirm?: ConfirmDelivery;
      confirmBatch?: ConfirmDeliveryBatch;
      trash?: (path: string) => Promise<void>;
      calendarRunner?: import("./CoreCalendarWriteMac.js").MacJxaRunner;
    } = {}
  ) {
    const now = options.now ?? Date.now;
    const journal = new ActionJournal(join(rt.dataDir, "loom-core"), db, now);
    const mailEnvelopeByTicket = new Map<string, { from?: string; source?: string }>();
    let delegations: ActionDelegations;
    const call = async (_op: "delivery", command: DeliveryCommand): Promise<DeliveryResult> => {
      // Terminal commands must still be recordable while the configuration store
      // is locked for restore or shutdown. Never wait for the lock in that path.
      const needsAccess = ["authorize", "review", "list", "claim", "permit", "prepare"].includes(command.op);
      let scope = needsAccess ? await access() : undefined;
      let latestMaterial: ReturnType<typeof actionMaterial> | undefined;
      const material = (item: DeliverySelection) => {
        check(scope?.enabled, "当前授权已停用");
        if (command.op !== "review" && item.id.startsWith("mandate:")) {
          const m = delegations.material(item, scope.auth);
          check(m, "本次委托已失效");
          latestMaterial = m;
          return m;
        }
        const m = actionMaterial(db, scope.auth, item, now());
        latestMaterial = m;
        return m;
      };
      let digest: string | undefined;
      let attachmentSizes: number[] | undefined;
      if (command.op === "authorize" || command.op === "review") {
        const m = material(command.item);
        if (m.attachments?.length) {
          check(scope && (command.op === "review" || m.seal === command.seal), "附件清单或版本已变化");
          const files = await reviewedFiles(scope, m);
          digest = attachmentOutput(m.output, files);
          attachmentSizes = files.map((f) => f.bytes.byteLength);
          scope = await access();
          check(material(command.item).seal === m.seal, "审阅期间材料或权限已变化");
        }
      }
      const result = journal.handle(command, material, digest);
      if (command.op === "review" && result.material && attachmentSizes) {
        result.material = { ...result.material, attachmentSizes };
      }
      const trackedMaterial = result.material ?? latestMaterial;
      const ticketKey = result.receipt?.ticket ?? ("ticket" in command ? command.ticket : undefined);
      if (
        ticketKey &&
        trackedMaterial &&
        trackedMaterial.kind === "draft" &&
        !trackedMaterial.pluginDispatch
      ) {
        mailEnvelopeByTicket.set(ticketKey, {
          from: trackedMaterial.from,
          source: trackedMaterial.source,
        });
      }
      if (result.applied && result.receipt) {
        const { id, proposal, revision } = result.receipt.item;
        const envMeta = mailEnvelopeByTicket.get(result.receipt.ticket);
        mailEnvelopeByTicket.delete(result.receipt.ticket);
        const msgId =
          envMeta?.from && envMeta.from.includes("@")
            ? outboundMessageId(result.receipt.ticket, envMeta.from)
            : undefined;
        const envelope: AppliedDeliveryEnvelope | undefined =
          msgId || envMeta?.source
            ? {
                ...(msgId ? { messageId: msgId } : {}),
                ...(envMeta?.source ? { mailboxSource: envMeta.source } : {}),
              }
            : undefined;
        try {
          changed(
            id.startsWith("mandate:") ? undefined : { cardId: id, productId: proposal, revision },
            envelope
          );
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
        calendarRunner: options.calendarRunner,
        parseItem: (item) => selection.safeParse(item),
        confirmBatch:
          options.confirmBatch ??
          (async (reviews, window) => (await import("./CoreConfirm.js")).confirmBatch(rt)(reviews, window)),
      }
    );
    this.journal = journal;
    delegations = this.delegations = new ActionDelegations(
      db,
      journal.mandates,
      access,
      async (scope, grant, domain) => {
        if (grant.operation === "replace_file_text") {
          const { binding, ref } = mandateFile(db, scope.auth, domain, grant, now());
          return fileRoute(deliveryFileContext(scope, binding), ref);
        }
        const { sender } = mandateMail(db, scope.auth, domain, grant.from);
        const rawAccount = remote(await rt.configStore.listMailAccountsWithSecrets(), scope, sender);
        const account = await ensureFreshMailAccount(rt, rawAccount);
        check(account.email.toLowerCase() === grant.from.toLowerCase(), "发件地址与授权账号不符");
        return mailRoute(account, sender);
      },
      (m, route, until, verify) => this.dispatchDelegation(m, route, until, verify),
      (store, m, live, signal) => mailCoverage(rt, access, now, store, m, signal, live),
      now
    );
  }
  reconfigure(store?: LoomLiteDb, previous?: DeliveryAccess["auth"], next?: DeliveryAccess["auth"]) {
    this.resetApprovals();
    const revoked = this.journal.reconfigure(previous, next);
    if (store) for (const m of revoked) this.delegations.noticeRevocation(store, m);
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
