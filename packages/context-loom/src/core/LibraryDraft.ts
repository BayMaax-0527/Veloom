import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { LoomDocRole } from "../../../shared/src/LoomTypes.js";
import type { StoredOriginal } from "./Contracts.js";

/** Worker-only inputs. The owner of the catalog rechecks the exact support before saving.
 * A scope binds owner, domain, group and account grants. Never join across scopes.
 * The originals map is keyed by EvidenceView.origin. */
export interface LibrarySource {
  /** An S1 evidence group. It does not imply an existing matter, decision or task. */
  record: Pick<CoreDocument, "id" | "domain" | "group" | "topic" | "period" | "evidence">;
  scope: string;
  originals: ReadonlyMap<string, StoredOriginal>;
}

export interface LibraryReference {
  record: string;
  ref: string;
}

export interface LibraryPart {
  key: string;
  text: string;
  refs: LibraryReference[];
  /** Present when all supporting facts share that exact value. */
  period?: string;
  topic?: string;
  /** A derived distribution, never an independent witness to a new event. */
  pattern?: boolean;
  /** Input to the constrained writing pass. Never publish this cue as memory. */
  needsSynthesis?: true;
  members?: string[];
}

export interface LibraryDraft {
  role: LoomDocRole;
  /** Stable business identity inside role and scope. No display titles or positions. */
  slot: string;
  title: string;
  /** Independent, attributable Markdown paragraphs. Keys remain stable across wording changes. */
  parts: LibraryPart[];
  /** Relative priority for new documents only. 100 is highest. */
  priority: number;
}

export interface LibraryCoverage {
  scope: string;
  from: string;
  until: string;
  /** Host attests that the entire authorized scope has been read for this period. */
  complete: boolean;
}

/** Scope and original S1 excerpts only. Never use an edited paragraph or another
 * aggregate as a substitute for the exact, independently authorized evidence. */
export type LibraryHistory = Pick<LibrarySource, "scope" | "record">;

export interface LibraryContext {
  owner: string;
  now: number;
  history?: readonly LibraryHistory[];
  coverage?: readonly LibraryCoverage[];
  /** Enterprise channels must each certify their own intervals, even when one page is shared. */
  coverageBySource?: ReadonlyMap<string, readonly LibraryCoverage[]>;
}

export interface LibraryPattern {
  slot: string;
  scope: string;
  group: string;
  topic: string;
  attribute: string;
  rule: string;
  from: string;
  until: string;
  /** Distinct identified records, including unresolved ones. */
  total: number;
  unknown: number;
  complete: boolean;
  values: Array<{ value: string; count: number; percent?: number }>;
  part: LibraryPart;
}
