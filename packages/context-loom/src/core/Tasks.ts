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
import { Documents } from "./Documents.js";
import {
  markProposalCloseHintDismissed,
  markProposalViewed,
  setProposalLocked,
} from "./NativeActionState.js";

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
export const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), ...editable }),
  z.strictObject({ op: z.literal("update"), actionId: id, ...editable }),
  z.strictObject({ op: z.literal("domain"), actionId: id, domainScope }),
  z.strictObject({ op: z.literal("snooze"), actionId: id, until: date }),
  z.strictObject({
    op: z.enum(["complete", "reopen", "delete", "dismiss", "view", "pin", "unpin"]),
    actionId: id,
  }),
  z.strictObject({ op: z.literal("dismissCloseHint"), actionId: id, hint: z.string().max(600) }),
]);
export type TaskOperation = z.infer<typeof command>;

export function base(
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
  view.evidenceVersionIds = [...new Set(doc.evidence.filter((e) => refs.has(e.id)).map((e) => e.version))];
  view.draftText = p.body || null;
  view.fingerprint = key(doc.id, doc.revision, p.id);
  return view;
}

function isPureTodoGroup(group: readonly CoreProposal[]): boolean {
  return group.length > 0 && group.every((p) => p.kind === "todo");
}

function buildSuggestionEntries(
  journal: Journal,
  documents: CoreDocument[],
  withheld?: ReadonlySet<string>
): {
  manual: LoomActionItem[];
  suggestions: LoomActionItem[];
  pureReminderSiblings: Map<string, Set<string>>;
} {
  const manual = journal.db
    .items<Personal>("SELECT data FROM personal ORDER BY rowid DESC")
    .filter((r) => r.status !== "deleted")
    .map(personalView);
  const now = journal.now();
  const occupied = withheld ? undefined : occupiedProposals(journal);
  const active = documents.filter((d) => d.status === "current" && windowState(d, now) === "current");
  const existing = manual.length ? manualMatches(journal.db, active) : new Set<string>();
  const aiTodoStates = new Map<string, { status: "completed_manually" | "dismissed"; updatedAt: string }>();
  for (const row of journal.db.sql
    .prepare("SELECT subject, result FROM work WHERE stage='ai_todo_state'")
    .all()) {
    try {
      const parsed = JSON.parse(String(row.result)) as {
        status?: "completed_manually" | "dismissed" | "pending";
        updatedAt?: string;
      };
      if (parsed.status === "completed_manually" || parsed.status === "dismissed") {
        aiTodoStates.set(String(row.subject), {
          status: parsed.status,
          updatedAt: parsed.updatedAt ?? iso(now),
        });
      }
    } catch {
      // ignore malformed state entry
    }
  }

  const rawSuggestions = active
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
    .sort((a, b) => compareTiming(a.slot, b.slot));

  const seenCommitments = new Map<
    string,
    { view: LoomActionItem; pureReminder: boolean; siblingIds: Set<string> }
  >();
  const pureReminderSiblings = new Map<string, Set<string>>();
  const suggestions: LoomActionItem[] = [];
  for (const { d, group, slot } of rawSuggestions) {
    const view = suggestion(d, group, slot.due);
    const pureReminder = isPureTodoGroup(group);
    const savedState = pureReminder ? aiTodoStates.get(view.actionId) : undefined;
    if (savedState) {
      view.status = savedState.status;
      view.updatedAt = savedState.updatedAt;
    }
    const dedupeKey = selfCommitmentIdentity(d, group);
    if (dedupeKey) {
      const prev = seenCommitments.get(dedupeKey);
      if (prev) {
        prev.view.evidenceVersionIds = [
          ...new Set([...prev.view.evidenceVersionIds, ...view.evidenceVersionIds]),
        ];
        prev.view.reasoningView.risks = [
          ...new Set([...prev.view.reasoningView.risks, ...view.reasoningView.risks]),
        ];
        prev.pureReminder = prev.pureReminder && pureReminder;
        prev.siblingIds.add(view.actionId);
        if (prev.pureReminder && view.status !== "pending" && prev.view.status === "pending") {
          prev.view.status = view.status;
          prev.view.updatedAt = view.updatedAt;
        }
        if (!prev.pureReminder) {
          prev.view.status = "pending";
          for (const id of prev.siblingIds) pureReminderSiblings.delete(id);
        } else {
          for (const id of prev.siblingIds) pureReminderSiblings.set(id, prev.siblingIds);
        }
        continue;
      }
      const siblingIds = new Set<string>([view.actionId]);
      seenCommitments.set(dedupeKey, { view, pureReminder, siblingIds });
      if (pureReminder) pureReminderSiblings.set(view.actionId, siblingIds);
    } else if (pureReminder) {
      pureReminderSiblings.set(view.actionId, new Set([view.actionId]));
    }
    suggestions.push(view);
  }
  return { manual, suggestions, pureReminderSiblings };
}

export function listTasks(
  journal: Journal,
  documents: CoreDocument[],
  withheld?: ReadonlySet<string>
): LoomActionItem[] {
  const { manual, suggestions } = buildSuggestionEntries(journal, documents, withheld);
  return [...suggestions, ...manual];
}

function selfCommitmentIdentity(doc: CoreDocument, group: readonly CoreProposal[]): string | null {
  const refIds = new Set(group.flatMap((p) => p.refs));
  const commitmentRefs = doc.evidence.filter(
    (e) =>
      refIds.has(e.id) && e.type === "request" && (e.attribute === "本人承诺" || e.origin.startsWith("hand:"))
  );
  if (commitmentRefs.length !== 1) return null;
  const e = commitmentRefs[0];
  if (!e) return null;
  const normVal = e.value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  if (!normVal) return null;
  return e.origin.startsWith("hand:")
    ? key("self-commit-hand", doc.domain, e.origin, normVal)
    : key("self-commit-src", doc.domain, e.source, e.origin, e.start, e.end, normVal);
}

/** The manual task commands can never mutate a generated draft/decision/plan or create an execution grant. */
export function changeTask(journal: Journal, input: unknown) {
  const action = command.parse(input);
  const { db } = journal;
  return db.tx(() => {
    const now = iso(journal.now());
    if (
      action.op === "view" ||
      action.op === "pin" ||
      action.op === "unpin" ||
      action.op === "dismissCloseHint"
    ) {
      if (action.op === "view") {
        markProposalViewed(db, action.actionId, now);
      } else if (action.op === "pin" || action.op === "unpin") {
        setProposalLocked(db, action.actionId, action.op === "pin", now);
      } else if (action.op === "dismissCloseHint") {
        markProposalCloseHintDismissed(db, action.actionId, action.hint, now);
      }
      return base(action.actionId, "", "work", now);
    }
    if (action.op === "complete" || action.op === "reopen" || action.op === "dismiss") {
      const manualExisting = db.get<Personal>("SELECT data FROM personal WHERE id=?", action.actionId);
      if (!manualExisting) {
        const docs = new Documents(journal).list();
        const { suggestions, pureReminderSiblings } = buildSuggestionEntries(journal, docs);
        const siblings = pureReminderSiblings.get(action.actionId);
        const targetAi = siblings
          ? suggestions.find((t) => siblings.has(t.actionId) && t.origin === "ai" && t.actionKind === "todo")
          : undefined;
        if (targetAi && siblings) {
          if (action.op === "reopen") {
            for (const sid of siblings) {
              db.run("DELETE FROM work WHERE stage='ai_todo_state' AND subject=?", sid);
            }
            return { ...targetAi, status: "pending" as const, updatedAt: now };
          }
          const nextStatus =
            action.op === "complete" ? ("completed_manually" as const) : ("dismissed" as const);
          for (const sid of siblings) {
            db.remember("ai_todo_state", sid, "v1", {
              status: nextStatus,
              updatedAt: now,
              title: targetAi.title,
              matterTitle: targetAi.reasoningView.origin,
            });
          }
          return { ...targetAi, status: nextStatus, updatedAt: now };
        }
      }
    }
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
