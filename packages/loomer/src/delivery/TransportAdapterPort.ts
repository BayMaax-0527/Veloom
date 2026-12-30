import { check } from "../ldce/Primitives.js";
import type { Namespace, Principal } from "../storage/MemoryPrimitives.js";
import type {
  DeliveryCommand,
  DeliveryMaterial,
  DeliveryOutcome,
  DeliveryReceipt,
  DeliveryResult,
  DeliverySelection,
  Verification,
} from "./DeliveryPrimitives.js";

export type TransportKind =
  "email" | "slack" | "webhook" | "ticket" | "api" | "cli" | "mcp" | "file" | "calendar" | (string & {});

export interface PermitGrant {
  nonce: string;
  receipt: DeliveryReceipt;
}

export interface DeliveryTransportRequest {
  ticket: string;
  nonce: string;
  route: string;
  seal: string;
  namespace: Namespace;
  principal?: Principal;
  material: DeliveryMaterial;
  /**
   * Must be invoked immediately before crossing the irreversible external submission boundary.
   * Calls `ActionJournal.handle({ op: "permit", ... })` once; subsequent attempts throw.
   */
  acquirePermit: () => Promise<PermitGrant>;
  signal?: AbortSignal;
}

export interface DeliveryTransportResult {
  status: DeliveryOutcome;
  /**
   * Canonical verification digest returned by the transport.
   * Must equal `material.output` for verified/accepted transitions (or a 64-hex acceptance digest for plugin/manual readback).
   */
  result?: string;
  externalId?: string;
  calendarEventId?: string;
  detail?: string;
  readback?: "manual" | "automatic";
}

export interface DeliveryTransportVerifyResult {
  verified: boolean;
  result?: string;
  detail?: string;
}

/**
 * Generic execution port for plugging email, Slack, webhook, ticket, HTTP API, file,
 * calendar, or CLI/script executors into `ActionJournal` with mandatory one-time `permit()` verification.
 */
export interface TransportAdapterPort {
  readonly id: string;
  readonly kind: TransportKind;
  /** Compute a deterministic 64-hex route digest binding the physical destination/credentials without storing secrets. */
  resolveRoute(material: DeliveryMaterial): Promise<string> | string;
  /**
   * Execute an authorized delivery action.
   * Implementations MUST invoke `request.acquirePermit()` right before performing the irreversible side effect.
   */
  execute(request: DeliveryTransportRequest): Promise<DeliveryTransportResult>;
  /** Optional independent read-back check to promote `accepted`/`unknown` receipts to `verified`. */
  verify?(verification: Verification, signal?: AbortSignal): Promise<DeliveryTransportVerifyResult>;
}

export interface ActionJournalLike {
  handle(
    command: DeliveryCommand,
    material: (item: DeliverySelection) => DeliveryMaterial,
    attachmentOutput?: string
  ): DeliveryResult & { applied?: boolean };
}

export interface ExecuteWithJournalOptions {
  ticket: string;
  namespace: Namespace;
  principal?: Principal;
  material: (item: DeliverySelection) => DeliveryMaterial;
  signal?: AbortSignal;
}

export interface ExecuteWithJournalOutcome {
  receipt: DeliveryReceipt;
  permitIssued: boolean;
  transportResult?: DeliveryTransportResult;
}

/**
 * Execute an authorized `ActionJournal` ticket through any `TransportAdapterPort` with strict
 * `prepare -> claim -> permit (1-shot) -> finish` fencing:
 * - Pre-permit failures finish as `rejected` (never marked submitted).
 * - Post-permit failures/crashes finish as `unknown` (replay-fenced, never auto-retried).
 * - A transport returning `accepted`/`verified` without calling `acquirePermit()` fails closed.
 */
export async function executeWithActionJournal(
  journal: ActionJournalLike,
  transport: TransportAdapterPort,
  options: ExecuteWithJournalOptions
): Promise<ExecuteWithJournalOutcome> {
  options.signal?.throwIfAborted();
  const prepared = journal.handle({ op: "prepare", ticket: options.ticket }, options.material);
  if (!prepared.material || !prepared.route) {
    check(prepared.receipt, "ActionJournal prepare returned neither material nor receipt");
    return { receipt: prepared.receipt, permitIssued: false };
  }

  const resolvedRoute = await transport.resolveRoute(prepared.material);
  const claimed = journal.handle(
    {
      op: "claim",
      ticket: options.ticket,
      seal: prepared.material.seal,
      route: resolvedRoute,
    },
    options.material
  );
  if (!claimed.nonce) {
    check(claimed.receipt, "ActionJournal claim did not issue a nonce or receipt");
    return { receipt: claimed.receipt, permitIssued: false };
  }

  const nonce = claimed.nonce;
  let permitIssued = false;
  let permitReceipt: DeliveryReceipt | undefined;

  const acquirePermit = async (): Promise<PermitGrant> => {
    options.signal?.throwIfAborted();
    check(!permitIssued, "One-time delivery permit has already been consumed");
    const permitted = journal.handle(
      {
        op: "permit",
        ticket: options.ticket,
        nonce,
        seal: prepared.material!.seal,
        route: resolvedRoute,
      },
      options.material
    );
    check(
      permitted.receipt?.status === "attempting" && permitted.nonce === nonce,
      permitted.receipt?.detail ?? "Delivery permit denied because material, route, or state changed"
    );
    permitIssued = true;
    permitReceipt = permitted.receipt;
    return { nonce, receipt: permitted.receipt };
  };

  let transportResult: DeliveryTransportResult;
  try {
    transportResult = await transport.execute({
      ticket: options.ticket,
      nonce,
      route: resolvedRoute,
      seal: prepared.material.seal,
      namespace: options.namespace,
      principal: options.principal,
      material: prepared.material,
      acquirePermit,
      signal: options.signal,
    });
  } catch (err) {
    const finished = journal.handle(
      {
        op: "finish",
        ticket: options.ticket,
        nonce,
        status: permitIssued ? "unknown" : "rejected",
      },
      options.material
    );
    if (finished.receipt) {
      return { receipt: finished.receipt, permitIssued };
    }
    throw err;
  }

  if (!permitIssued && (transportResult.status === "accepted" || transportResult.status === "verified")) {
    const finished = journal.handle(
      {
        op: "finish",
        ticket: options.ticket,
        nonce,
        status: "rejected",
      },
      options.material
    );
    return {
      receipt: finished.receipt ?? permitReceipt!,
      permitIssued: false,
      transportResult,
    };
  }

  const finished = journal.handle(
    {
      op: "finish",
      ticket: options.ticket,
      nonce,
      status: transportResult.status,
      ...(transportResult.result !== undefined ? { result: transportResult.result } : {}),
      ...(transportResult.calendarEventId !== undefined
        ? { calendarEventId: transportResult.calendarEventId }
        : {}),
    },
    options.material
  );
  check(finished.receipt, "ActionJournal finish did not return a receipt");
  return {
    receipt: finished.receipt,
    permitIssued,
    transportResult,
  };
}

/**
 * Perform independent read-back verification through a `TransportAdapterPort` to promote
 * an `accepted` or `unknown` receipt to `verified`.
 */
export async function verifyWithActionJournal(
  journal: ActionJournalLike,
  transport: TransportAdapterPort,
  ticket: string,
  material: (item: DeliverySelection) => DeliveryMaterial,
  signal?: AbortSignal
): Promise<DeliveryReceipt> {
  check(
    typeof transport.verify === "function",
    `Transport "${transport.id}" does not support read-back verify()`
  );
  const ver = journal.handle({ op: "verification", ticket }, material).verification;
  check(ver, "Ticket is not eligible for verification");
  const checkResult = await transport.verify(ver, signal);
  check(
    checkResult.verified && checkResult.result,
    checkResult.detail ?? "Independent transport verification failed"
  );
  const done = journal.handle(
    {
      op: "verified",
      ticket,
      route: ver.route,
      result: checkResult.result,
    },
    material
  );
  check(done.receipt, "ActionJournal verified transition did not return a receipt");
  return done.receipt;
}
