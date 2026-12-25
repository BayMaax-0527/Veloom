import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { StoredOriginal } from "./Contracts.js";

export interface Claim {
  topic: string;
  period: string;
  group: string;
  subject: string;
  attribute: string;
  value: string;
  kind:
    | "fact"
    | "request"
    | "decision"
    | "open"
    | "idea"
    | "change"
    | "correction"
    | "result"
    | "appointment";
  quote: string;
  effective: string;
  start: number;
  end: number;
}

export interface Observation {
  /** Reconstructed from the live host binding on each read, never from a model or a saved document. */
  ownerAuthored?: true;
  localParagraph?: { document: string; anchor: string };
  view: EvidenceView;
  original: StoredOriginal;
  alternatives: string[];
  claim: Claim;
}

export interface Matter {
  id: string;
  topic: string;
  period: string;
  group: string;
  facts: Observation[];
}
