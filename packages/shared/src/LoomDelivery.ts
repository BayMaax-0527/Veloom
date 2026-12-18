/** The renderer can select an existing preview, never supply an address, payload or tool command. */
export interface DeliverySelection {
  id: string;
  revision: number;
  proposal: string;
}

export interface DeliveryIssue {
  onlyIfPending?: true;
  reviewId: string;
  /** Omit to submit immediately. A future window must end within 24 hours. */
  notBefore?: string;
  expiresAt?: string;
}

export type DeliveryBatch = Omit<DeliveryIssue, "reviewId"> & { reviewIds: string[] };
export interface DeliveryBatchResult {
  reviewId: string;
  receipt?: DeliveryReceipt;
  error?: string;
}

export type DeliveryChannelKind =
  "mail_reply" | "mail_standalone" | "plugin_cli" | "plugin_mcp" | "file_patch";

export interface DeliveryReview {
  attachmentNames?: string[];
  /** Host-verified source revisions in the same order as attachmentNames. */
  attachmentVersions?: string[];
  pendingSubject?: string;
  channel?: DeliveryChannelKind;
  reviewId: string;
  item: DeliverySelection;
  kind: "draft" | "patch";
  title: string;
  target: string;
  from: string;
  subject: string;
  thread?: string;
  body: string;
  risk: string;
  expiresAt: string;
}

export type DeliveryStatus =
  | "authorized"
  | "attempting"
  | "accepted"
  | "verified"
  | "unknown"
  | "rejected"
  | "expired"
  | "revoked"
  | "changed";

/** Derived at read time. References are usable only on this exact current matter revision. */
export interface DeliveryImpact {
  revision: number;
  items: Array<{
    before?: string;
    after: string;
    relation: "correction" | "revision" | "uncertain";
    /** Other judgments must share the precise original version and field. */
    context?: { id: string; revision: number };
    /** A signed derived result can be wrong even after correcting the stated base. */
    rate?: string;
    derivedOnly?: true;
    remedy?: { ticket: string; status: "verified" | "pending" };
  }>;
  attachment?: "unverified";
}

/** No addresses, original text, reply bodies, credentials or executable handles. */
export interface DeliveryReceipt {
  pendingSubject?: string;
  ticket: string;
  item: DeliverySelection;
  kind: DeliveryReview["kind"];
  status: DeliveryStatus;
  notBefore: string;
  expiresAt: string;
  updatedAt: string;
  detail: string;
  proof?: string;
  /** The transport has no independent result lookup. Do not offer an automatic check. */
  readback?: "manual";
  /** A different draft changed. This signature still matches its original recipient and text. */
  matchingRevision?: number;
  impact?: DeliveryImpact;
  /** Present only for a permanently closed, claimed reply that never reached submission. */
  amendment?: { reviewRevision?: number };
}

export interface LoomDeliveryBridge {
  deliveryReview(item: DeliverySelection): Promise<DeliveryReview>;
  deliveryIssue(input: DeliveryIssue): Promise<DeliveryReceipt>;
  deliveryBatch(input: DeliveryBatch): Promise<DeliveryBatchResult[]>;
  deliveryRevoke(ticket: string): Promise<DeliveryReceipt>;
  deliveryVerify(ticket: string): Promise<DeliveryReceipt>;
  deliveryList(): Promise<DeliveryReceipt[]>;
}
