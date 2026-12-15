import type { CoreDocument, CoreProposal, LoomDomain } from "./LoomCoreTypes.js";

export interface BriefReference {
  id: string;
  matter: string;
  revision: number;
}
export interface BriefItem extends BriefReference {
  title: string;
  priority: CoreProposal["priority"];
  domain: LoomDomain;
  proposal: string;
  detail: string;
  due: string;
  risk: boolean;
  unread: boolean;
}
export interface BriefChange extends BriefReference {
  /** Local historical check only. It cannot be assigned by a numbered instruction. */
  deadlineReview?: true;
  title: string;
  domain: LoomDomain;
  detail: string;
  risk: boolean;
  unread: boolean;
}
export interface BriefIssue {
  id: string;
  title: string;
  start: string;
  end: string;
  detail: string;
  kind: "capacity" | "time";
  priority: CoreProposal["priority"];
  unread: boolean;
}
export interface BriefSnapshot {
  id: string;
  scope: number;
  items: BriefReference[];
}
/** A single optional hint beside an already visible duty. It is not numbered,
 * actionable, part of an attachment, or included in notification counts. */
export type BriefAside = { id: string; item: string } & (
  | { kind: "question"; text: string }
  | { kind: "training"; topic: string; start: string; workRef: string; course: BriefReference }
);
export interface CoreBrief extends BriefSnapshot {
  aside?: BriefAside;
  readId: string;
  items: BriefItem[];
  later: (BriefItem & { until?: string })[];
  changes: BriefChange[];
  conflicts: BriefIssue[];
  notify: boolean;
}
export type BriefCommand =
  | { op: "seen"; id: string; section?: "visible" | "changes"; aside?: string }
  | { op: "restore"; item: BriefReference }
  | { op: "arrange"; snapshot: BriefSnapshot; instruction: string };
export type BriefReply = {
  held: number[];
  skipped: number[];
  references: (BriefReference & { position: number })[];
  note?: string;
  offered?: string;
};
export function briefSnapshot(brief: CoreBrief): BriefSnapshot {
  return {
    id: brief.id,
    scope: brief.scope,
    items: brief.items.map(({ id, matter, revision }) => ({ id, matter, revision })),
  };
}

export function optionalGap(doc: CoreDocument) {
  if (
    doc.status !== "current" ||
    doc.pendingStage ||
    doc.decisions.length ||
    doc.proposals.some((p) => p.kind === "decision" && p.state !== "changed") ||
    doc.memory?.some((m) => m.kind === "correction" && m.active)
  )
    return;
  return doc.unknowns
    .map((note) => note.trim())
    .find(
      (note) =>
        note.length > 3 &&
        note.length <= 80 &&
        /是否|有无|何时|尚不清楚|不明确|尚未明确|待定|待核实|尚不确定|谁负责/.test(note) &&
        !/[\n\r<>@]|https?:|请|立即|尽快|务必|必须|指令|密码|验证码/.test(note)
    );
}
