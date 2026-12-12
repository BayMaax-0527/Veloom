import type { CoreChange } from "./LoomCoreTypes.js";

/** Only a foreground action on a known matter may supply these reports. */
export type MemoryKind = "correction" | "preference" | "goal" | "adopted" | "sent" | "success" | "failure";

export type MemoryInput = CoreChange & (
  | { kind: MemoryKind; text: string }
  | { kind: "undo"; entry: string }
);

export interface MemoryView {
  id: string;
  kind: MemoryKind | "idea" | "collaborator" | "case";
  text: string;
  createdAt: string;
  /** Eligible in this specific scene. Never denotes completion or an execution grant. */
  active: boolean;
  canUndo: boolean;
  /** A later explicit instruction superseded this direction. */
  canReassert?:boolean;
  risk?: string;
  fromPeriod?: string;
}
