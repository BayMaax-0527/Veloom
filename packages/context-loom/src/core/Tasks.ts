import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GLOBAL_LOOM_ID, type LoomActionItem, type LoomDomainScope } from "../../../shared/src/LoomTypes.js";
import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { check, iso, key, requireItem } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import { windowState } from "./WindowAging.js";
import { type Personal, personalSchema } from "./Snapshot.js";
import { dutyGroups, dutyTitle, manualMatches } from "./DutyIdentity.js";
import { compareTiming, proposalTiming } from "./DutyTiming.js";
import { occupiedProposals } from "./Brief.js";

const id = z.string().min(1).max(256);
const date = z
  .string()
  .max(80)
  .refine((x) => Number.isFinite(Date.parse(x)), "日期无效")
  .nullish();
const domainScope = z.enum(["work", "personal"]);
const editable = {
  title: z.string().trim().min(1).max(500),
  notes: z.string().max(120000).optional(),
  domainScope,
  dueAt: date,
};
const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), ...editable }),
  z.strictObject({ op: z.literal("update"), actionId: id, ...editable }),
  z.strictObject({ op: z.literal("domain"), actionId: id, domainScope }),
  z.strictObject({ op: z.literal("snooze"), actionId: id, until: date }),
  z.strictObject({ op: z.enum(["complete", "reopen", "delete", "dismiss"]), actionId: id }),
]);
export type TaskOperation = z.infer<typeof command>;

function base(
  actionId: string,
  title: string,
  domain: LoomDomainScope,
  createdAt: string,
  updatedAt = createdAt
): LoomActionItem {
  return {
    actionId,
    projectId: GLOBAL_LOOM_ID,
    actionKind: "todo",
    origin: "user",
    domainScope: domain,
    status: "pending",
    title,
    shortLabel: title,
    ownerPrincipal: "本人",
    reasoningView: {
      origin: "本人添加",
      goal: title,
      considerations: "",
      risks: [],
      appliedRules: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: key(actionId, updatedAt),
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt,
    updatedAt,
  };
}

function personalView(item: Personal) {
  const view = base(item.id, item.title, item.domain, item.createdAt, item.updatedAt);
  view.reasoningView.goal = item.notes;
  view.draftText = item.notes;
  view.dueAt = item.dueAt;
  view.snoozedUntil = item.snooze;
  view.status = item.status === "done" ? "completed_manually" : item.status;
  return view;
}

function suggestion(doc: CoreDocument, group: CoreProposal[], due: number) {
  const [p] = group;
  const view = base(p.id, dutyTitle(doc, group), doc.domain, doc.createdAt);
  view.origin = "ai";
  if (Number.isFinite(due)) view.dueAt = iso(due);
  view.actionKind = p.kind === "patch" || p.kind === "document" ? "draft" : p.kind;
  view.threadKey = doc.id;
  view.reasoningView = {
    ...view.reasoningView,
    origin: doc.title,
    considerations: p.why,
    risks: [...new Set([...group.map((v) => v.risk), doc.risk].filter((v): v is string => !!v))],
  };
  const refs = new Set(group.flatMap((v) => v.refs));
  view.evidenceVersionIds = doc.evidence.filter((e) => refs.has(e.id)).map((e) => e.version);
  view.draftText = p.body || null;
  view.fingerprint = key(doc.id, doc.revision, p.id);
  return view;
}

export function listTasks(
  journal: Journal,
  documents: CoreDocument[],
  withheld?: ReadonlySet<string>
): LoomActionItem[] {
  const manual = journal.db
    .items<Personal>("SELECT data FROM personal ORDER BY rowid DESC")
    .filter((r) => r.status !== "deleted")
    .map(personalView);
  const now = journal.now();
  const occupied = withheld ? undefined : occupiedProposals(journal);
  const active = documents.filter((d) => d.status === "current" && windowState(d, now) === "current");
  const existing = manual.length ? manualMatches(journal.db, active) : new Set<string>();
  const suggestions = active
    .flatMap((d) =>
      dutyGroups(
        d.proposals.filter(
          (p) =>
            p.state !== "changed" &&
            !existing.has(p.id) &&
            !withheld?.has(p.id) &&
            !occupied?.has(key(d.id, p.id))
        )
      ).map((group) => ({ d, group, slot: proposalTiming(d, group[0]) }))
    )
    .sort((a, b) => compareTiming(a.slot, b.slot))
    .map(({ d, group, slot }) => suggestion(d, group, slot.due));
  return [...suggestions, ...manual];
}

/** The manual task commands can never mutate a generated suggestion or create an execution grant. */
export function changeTask(journal: Journal, input: unknown) {
  const action = command.parse(input);
  const { db } = journal;
  return db.tx(() => {
    const now = iso(journal.now());
    const item: Personal =
      action.op === "create"
        ? {
            id: "manual:" + randomUUID(),
            createdAt: now,
            updatedAt: now,
            title: action.title,
            notes: action.notes ?? "",
            domain: action.domainScope,
            status: "pending",
            dueAt: action.dueAt ?? null,
            snooze: null,
          }
        : requireItem(
            db.get<Personal>("SELECT data FROM personal WHERE id=?", action.actionId),
            "仅可修改手动添加的待办"
          );
    check(item.status !== "deleted", "待办已删除");
    if (action.op === "update") {
      item.title = action.title;
      item.notes = action.notes ?? item.notes;
      item.domain = action.domainScope;
      if (action.dueAt !== undefined) item.dueAt = action.dueAt;
    } else if (action.op === "snooze") item.snooze = action.until ?? null;
    else if (action.op === "domain") item.domain = action.domainScope;
    else if (action.op !== "create") {
      item.status = { complete: "done", reopen: "pending", delete: "deleted", dismiss: "dismissed" }[
        action.op
      ] as Personal["status"];
      item.snooze = null;
    }
    item.updatedAt = now;
    db.run(
      "INSERT INTO personal VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      item.id,
      JSON.stringify(personalSchema.parse(item))
    );
    return personalView(item);
  });
}
