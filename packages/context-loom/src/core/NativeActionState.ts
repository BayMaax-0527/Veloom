import type {
  CoreDocument,
  CoreDraftRevision,
  CoreProposal,
  CoreProposalUpdate,
  DocumentReference,
  EvidenceView,
} from "../../../shared/src/LoomCoreTypes.js";
import { hash, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

export type ProposalLifecycle = "unseen" | "viewed" | "locked";

export interface ProposalUserState {
  viewedAt?: string;
  lockedAt?: string;
  rejectedRevisionHash?: string;
  dismissedCloseHint?: string;
}

export interface AnchoredActionUpdateInput {
  actionId: string;
  op: "keep" | "refine" | "append" | "revise_draft" | "suggest_close";
  reason?: string;
  updateNote?: string;
  source?: string;
  title?: string;
  why?: string;
  due?: string;
  priority?: "critical" | "high" | "normal";
  notes?: string;
  body?: string;
  options?: Array<{ text: string; impact: string }>;
}

const PROPOSAL_STATE_STAGE = "proposal_state";
const MAX_PROPOSAL_UPDATES = 12;

export function computeProposalLifecycle(
  proposal: Pick<CoreProposal, "edited" | "locked" | "viewedAt">,
  state?: ProposalUserState
): ProposalLifecycle {
  if (proposal.edited || proposal.locked || state?.lockedAt) return "locked";
  if (proposal.viewedAt || state?.viewedAt) return "viewed";
  return "unseen";
}

export function loadProposalUserStates(db: CoreDatabase): Map<string, ProposalUserState> {
  const out = new Map<string, ProposalUserState>();
  const rows = db.sql.prepare("SELECT subject, result FROM work WHERE stage=?").all(PROPOSAL_STATE_STAGE);
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.result)) as ProposalUserState;
      if (parsed && typeof parsed === "object") {
        out.set(String(row.subject), parsed);
      }
    } catch {
      // Ignore malformed state rows.
    }
  }
  return out;
}

export function getProposalUserState(db: CoreDatabase, proposalId: string): ProposalUserState {
  const row = db.sql
    .prepare("SELECT result FROM work WHERE stage=? AND subject=?")
    .get(PROPOSAL_STATE_STAGE, proposalId);
  if (!row) return {};
  try {
    const parsed = JSON.parse(String(row.result)) as ProposalUserState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveProposalUserState(db: CoreDatabase, proposalId: string, state: ProposalUserState): void {
  db.remember(PROPOSAL_STATE_STAGE, proposalId, "v1", state);
}

export function markProposalViewed(db: CoreDatabase, proposalId: string, nowIso: string): ProposalUserState {
  const current = getProposalUserState(db, proposalId);
  if (current.viewedAt) return current;
  const next: ProposalUserState = { ...current, viewedAt: nowIso };
  saveProposalUserState(db, proposalId, next);
  return next;
}

export function setProposalLocked(
  db: CoreDatabase,
  proposalId: string,
  locked: boolean,
  nowIso: string
): ProposalUserState {
  const current = getProposalUserState(db, proposalId);
  const next: ProposalUserState = { ...current };
  if (locked) {
    next.lockedAt = current.lockedAt ?? nowIso;
    next.viewedAt = current.viewedAt ?? nowIso;
  } else {
    delete next.lockedAt;
  }
  saveProposalUserState(db, proposalId, next);
  return next;
}

export function markProposalRevisionRejected(
  db: CoreDatabase,
  proposalId: string,
  revHash: string,
  nowIso: string
): ProposalUserState {
  const current = getProposalUserState(db, proposalId);
  const next: ProposalUserState = {
    ...current,
    viewedAt: current.viewedAt ?? nowIso,
    rejectedRevisionHash: revHash,
  };
  saveProposalUserState(db, proposalId, next);
  return next;
}

export function markProposalCloseHintDismissed(
  db: CoreDatabase,
  proposalId: string,
  hint: string,
  nowIso: string
): ProposalUserState {
  const current = getProposalUserState(db, proposalId);
  const next: ProposalUserState = {
    ...current,
    viewedAt: current.viewedAt ?? nowIso,
    dismissedCloseHint: hint,
  };
  saveProposalUserState(db, proposalId, next);
  return next;
}

export function projectProposalUserState(db: CoreDatabase, doc: CoreDocument): void {
  if (!doc.proposals.length) return;
  const states = loadProposalUserStates(db);
  for (const p of doc.proposals) {
    const st = states.get(p.id);
    if (st?.viewedAt) p.viewedAt = st.viewedAt;
    if (p.edited || st?.lockedAt) p.locked = true;
    else delete p.locked;
    if (p.draftRevision && st?.rejectedRevisionHash === p.draftRevision.hash) {
      delete p.draftRevision;
    }
    if (p.closeHint && st?.dismissedCloseHint === p.closeHint) {
      delete p.closeHint;
    }
  }
}

export function isManuscriptProposal(kind: CoreProposal["kind"]): boolean {
  return kind === "draft" || kind === "patch" || kind === "plan" || kind === "document";
}

function appendUpdateNote(
  existing: CoreProposalUpdate[] | undefined,
  note: string,
  nowIso: string,
  source?: string
): CoreProposalUpdate[] | undefined {
  const clean = note.trim().slice(0, 400);
  if (!clean) return existing;
  const list = [...(existing ?? [])];
  if (list.some((item) => item.note === clean)) return list;
  list.push({
    at: nowIso.slice(0, 10),
    note: clean,
    ...(source?.trim() ? { source: source.trim().slice(0, 120) } : {}),
  });
  return list.slice(-MAX_PROPOSAL_UPDATES);
}

function refreshProposalRefs(
  old: CoreProposal,
  evidence: readonly EvidenceView[],
  evidenceById: ReadonlyMap<string, EvidenceView>,
  documentRefs: readonly DocumentReference[]
): { refs: string[]; documentRefs: DocumentReference[] } {
  const validRefs = unique(old.refs.filter((r) => evidenceById.has(r)));
  const refs = validRefs.length > 0 ? validRefs : evidence[0] ? [evidence[0].id] : [];
  const nextDocRefs =
    old.documentRefs && old.documentRefs.length > 0 ? old.documentRefs : documentRefs.slice(0, 3);
  return { refs, documentRefs: nextDocRefs };
}

/**
 * Apply S2 anchored action updates onto a matter's prior active proposals with code-enforced
 * solidification guarantees:
 * - Unmentioned existing actions are safely preserved by default (never silently dropped).
 * - Viewed/locked todos never change title/body; updates append to `updates[]` and close hints stay non-destructive.
 * - Viewed/locked drafts/plans/patches/documents never overwrite `body`; candidate updates attach to `draftRevision`.
 * - Unseen actions can be refined, updated in-place, or closed cleanly.
 */
export function applyAnchoredProposalUpdates(params: {
  priorProposals: readonly CoreProposal[];
  actionIdByProposalId: ReadonlyMap<string, string>;
  actionUpdates: readonly AnchoredActionUpdateInput[];
  userStates: ReadonlyMap<string, ProposalUserState>;
  closedTodoIds: ReadonlySet<string>;
  evidence: readonly EvidenceView[];
  evidenceById: ReadonlyMap<string, EvidenceView>;
  documentRefs: readonly DocumentReference[];
  cleanText: (text: string) => string;
  nowIso: string;
}): CoreProposal[] {
  const {
    priorProposals,
    actionIdByProposalId,
    actionUpdates,
    userStates,
    closedTodoIds,
    evidence,
    evidenceById,
    documentRefs,
    cleanText,
    nowIso,
  } = params;

  const usedAnchorProtocol = actionUpdates.length > 0;
  const updateByActionId = new Map<string, AnchoredActionUpdateInput>();
  for (const upd of actionUpdates) {
    if (!updateByActionId.has(upd.actionId)) {
      updateByActionId.set(upd.actionId, upd);
    }
  }

  const kept: CoreProposal[] = [];

  for (const old of priorProposals) {
    if (old.state === "changed") continue;
    if (old.kind === "todo" && closedTodoIds.has(old.id)) continue;

    const actionId = actionIdByProposalId.get(old.id);
    if (!actionId) continue;

    const state = userStates.get(old.id);
    const lifecycle = computeProposalLifecycle(old, state);
    const op = updateByActionId.get(actionId);

    // If the model did not emit `actionUpdates` for this matter (e.g., returned plain `proposals`),
    // still protect every viewed/locked action, while letting unseen actions follow `proposals` directly.
    if (!usedAnchorProtocol && lifecycle === "unseen") {
      continue;
    }

    const { refs, documentRefs: nextDocRefs } = refreshProposalRefs(
      old,
      evidence,
      evidenceById,
      documentRefs
    );

    const base: CoreProposal = {
      ...old,
      refs,
      documentRefs: nextDocRefs,
    };
    delete base.viewedAt;
    delete base.locked;

    if (!op || op.op === "keep") {
      kept.push(base);
      continue;
    }

    if (op.op === "suggest_close") {
      if (lifecycle === "unseen") {
        // User never saw this action and new evidence indicates it is closed/irrelevant.
        continue;
      }
      const hint = cleanText(op.reason || op.updateNote || "依据显示该事项可能已完成或不再需要").slice(
        0,
        400
      );
      if (hint && state?.dismissedCloseHint !== hint) {
        base.closeHint = hint;
      }
      kept.push(base);
      continue;
    }

    const manuscript = isManuscriptProposal(old.kind);
    const candidateBody = cleanText((op.body || op.notes || "").trim());
    const cleanReason = cleanText(op.reason || op.updateNote || "").trim();

    if (op.op === "revise_draft" && manuscript) {
      if (!candidateBody || candidateBody === old.body.trim()) {
        kept.push(base);
        continue;
      }
      if (lifecycle === "unseen") {
        base.body = candidateBody;
        if (op.why?.trim()) base.why = cleanText(op.why);
        if (op.due !== undefined && op.due.trim()) base.due = op.due.trim();
        if (op.priority) base.priority = op.priority;
        delete base.draftRevision;
        delete base.closeHint;
      } else {
        const revHash = hash("draft-rev", old.id, candidateBody);
        if (state?.rejectedRevisionHash !== revHash) {
          const draftRevision: CoreDraftRevision = {
            body: candidateBody,
            reason: cleanReason || "关联依据已更新，建议核对修订内容",
            at: nowIso,
            hash: revHash,
          };
          base.draftRevision = draftRevision;
        }
      }
      kept.push(base);
      continue;
    }

    if (op.op === "append") {
      const note = cleanText(op.updateNote || op.reason || "");
      if (note) {
        base.updates = appendUpdateNote(base.updates, note, nowIso, op.source);
        delete base.closeHint;
      }
      if (lifecycle !== "locked") {
        if (op.due !== undefined && op.due.trim()) base.due = op.due.trim();
        if (op.priority) base.priority = op.priority;
      }
      kept.push(base);
      continue;
    }

    // op.op === "refine"
    if (lifecycle === "unseen") {
      if (op.title?.trim()) base.title = cleanText(op.title);
      if (op.why?.trim()) base.why = cleanText(op.why);
      if (op.due !== undefined && op.due.trim()) base.due = op.due.trim();
      if (op.priority) base.priority = op.priority;
      if (old.kind === "decision" && op.options?.length) {
        base.options = op.options.map((o) => ({
          text: cleanText(o.text),
          impact: cleanText(o.impact),
        }));
      } else if (candidateBody) {
        base.body = candidateBody;
        if (manuscript) base.state = "preview";
      }
      if (cleanReason) {
        base.updates = appendUpdateNote(base.updates, cleanReason, nowIso, op.source);
      }
      delete base.draftRevision;
      delete base.closeHint;
      kept.push(base);
      continue;
    }

    // Code-enforced safety downgrade: viewed/locked proposals cannot be rewritten via `refine`.
    if (manuscript && candidateBody && candidateBody !== old.body.trim()) {
      const revHash = hash("draft-rev", old.id, candidateBody);
      if (state?.rejectedRevisionHash !== revHash) {
        base.draftRevision = {
          body: candidateBody,
          reason: cleanReason || "关联依据已更新，建议核对修订内容",
          at: nowIso,
          hash: revHash,
        };
      }
    } else if (old.kind === "decision" && op.options?.length) {
      base.options = op.options.map((o) => ({
        text: cleanText(o.text),
        impact: cleanText(o.impact),
      }));
      if (cleanReason) {
        base.updates = appendUpdateNote(base.updates, cleanReason, nowIso, op.source);
      }
    } else {
      const note = cleanText(op.updateNote || op.reason || "");
      if (note) {
        base.updates = appendUpdateNote(base.updates, note, nowIso, op.source);
        delete base.closeHint;
      }
      if (lifecycle !== "locked") {
        if (op.due !== undefined && op.due.trim()) base.due = op.due.trim();
        if (op.priority) base.priority = op.priority;
      }
    }
    kept.push(base);
  }

  return kept;
}
