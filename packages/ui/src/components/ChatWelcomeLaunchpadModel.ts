import type {
  FileEntry,
  LoomActionItem,
  LoomDocSummaryCard,
  PromptAttachment,
  ScheduledTaskRunRecord,
} from "@veloom/shared";
import { formatLocaleDateTime, t } from "@veloom/shared/I18n.js";
import {
  accessibleLibrary,
  chatContexts,
  documentId,
  libraryAttachment,
  librarySensitive,
  libraryTitle,
  matchesLibraryPin,
  safeCaption,
  validLibraryPin,
} from "@veloom/shared/LibraryAccess.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import { isTodoActionActiveOpen, scoreTodoUrgency } from "@veloom/shared/WelcomeGreetingHelpers.js";
import { toPosixSlashes } from "@veloom/shared/WorkspacePath.js";
import type { LoomWorkspaceSnapshot } from "./CoreOverview.js";

export type WelcomeProjectRun = ScheduledTaskRunRecord & { taskName: string };

type Citation = { scope: number; revision: number };
type WelcomeDocument = LoomDocSummaryCard & { citation?: Citation };

export function hasWelcomeLibrary(snapshot: LoomWorkspaceSnapshot | null) {
  return snapshot?.library !== undefined || snapshot?.matters !== undefined;
}

/** A current document can be readable here even when its source is paused for chat.
 * An empty library is authoritative. Only pre-library builds used judgments as documents. */
export function welcomeDocuments(snapshot: LoomWorkspaceSnapshot | null): WelcomeDocument[] {
  if (!snapshot?.options.enabled) return [];
  if (!hasWelcomeLibrary(snapshot)) {
    const readable = new Set(chatContexts(snapshot).map((d) => d.id));
    return snapshot.docs.filter((card) => readable.has(card.docId));
  }
  const current = new Map(
    accessibleLibrary(snapshot, "search")
      .filter((d) => d.status === "current" && d.body.trim())
      .map((d) => [d.id, d])
  );
  const chat = new Set(accessibleLibrary(snapshot));
  const scope = snapshot.options.revision;
  return snapshot.libraryCards.flatMap((card) => {
    const doc = current.get(card.docId);
    if (!doc) return [];
    const citation =
      chat.has(doc) && Number.isSafeInteger(scope) && scope >= 0
        ? { scope, revision: doc.revision }
        : undefined;
    return [{ ...card, title: libraryTitle(doc), updatedAt: doc.createdAt, semanticSummary: "", citation }];
  });
}

export interface WelcomeCardRow {
  id: string;
  title: string;
  badge?: string;
  badgeTone?: "danger" | "accent" | "neutral";
  meta?: string;
  /** Concise prompt text if the user clicks the subtle hover "带入对话" action. */
  chatPrompt?: string;
  runReference?: PromptAttachment;
  citation?: Citation;
  target:
    | { kind: "todo"; actionId: string }
    | { kind: "loom_doc"; docId: string }
    | { kind: "schedule_run"; runId: string; taskId: string }
    | { kind: "space_file"; relativePath: string };
}

/** Explicit, removable reference. The desktop resolves the current authorised body only when the user sends. */
export function welcomeReference(row: WelcomeCardRow): PromptAttachment | undefined {
  if (row.target.kind !== "loom_doc") return;
  const { docId } = row.target;
  const id = "loom2:" + docId;
  if (documentId.test(docId)) {
    if (!row.citation || !Number.isSafeInteger(row.citation.scope) || row.citation.scope < 0) return;
    const pin = { revision: row.citation.revision };
    if (!validLibraryPin(pin)) return;
    const sensitiveBadge = t("cc.common.sensitiveBadge");
    return {
      kind: "loom_note",
      id,
      name: row.title,
      library: pin,
      sourceLabel: row.badge === sensitiveBadge ? sensitiveBadge : t("cc.launchpad.sourceLoomDoc"),
    };
  }
  if (/^(doc|track):/.test(docId) || row.citation) return;
  return { kind: "loom_note", id, name: row.title };
}

/** Recheck the exact version the user saw. Never upgrade a click to a newer edition. */
export function verifiedWelcomeReference(row: WelcomeCardRow, state: CoreState) {
  const reference = welcomeReference(row);
  if (!reference?.library || !row.citation || row.citation.scope !== state.options.revision) return;
  const current = accessibleLibrary(state).find((doc) => "loom2:" + doc.id === reference.id);
  if (!current || !matchesLibraryPin(current, reference.library)) return;
  const fresh = libraryAttachment(current);
  const expectedSourceLabel = librarySensitive(current)
    ? t("cc.common.sensitiveBadge")
    : t("cc.launchpad.sourceLoomDoc");
  if (fresh.name === reference.name && expectedSourceLabel === reference.sourceLabel) {
    return { ...fresh, sourceLabel: expectedSourceLabel };
  }
}

// One prompt can refer to several explicitly selected documents. No title is left in the message after removal.
export function insertWelcomePrompt(current: string, prompt: string) {
  if (current.split(/\n+/).some((line) => line.trim() === prompt)) return current;
  return current.trim() ? current.trimEnd() + "\n\n" + prompt : prompt;
}

export interface WelcomeLaunchpadCard {
  id: "todos" | "loom" | "schedule" | "files";
  title: string;
  headerMeta: string;
  headerTarget: "todo" | "loom" | "schedules" | "space";
  rows: WelcomeCardRow[];
}

export function formatRelativeTimeCompact(
  isoOrMs: string | number | null | undefined,
  nowMs: number
): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : isoOrMs ? Date.parse(isoOrMs) : NaN;
  if (!Number.isFinite(ms)) return "";
  const diffMs = Math.max(0, nowMs - ms);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 2) return t("cc.launchpad.justNow");
  if (mins < 60) return t("cc.launchpad.minsAgo", { count: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("cc.launchpad.hoursAgo", { count: hours });
  const days = Math.floor(hours / 24);
  if (days === 1) return t("cc.launchpad.yesterday");
  if (days < 7) return t("cc.launchpad.daysAgo", { count: days });
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function getTodoRowTag(
  action: LoomActionItem,
  now: Date
): { label: string; tone: "danger" | "accent" | "neutral" } | null {
  if (action.reasoningView?.risks?.length) return { label: t("cc.common.sensitiveBadge"), tone: "danger" };
  if (action.dueAt) {
    const dueMs = Date.parse(action.dueAt);
    if (Number.isFinite(dueMs)) {
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const endOfToday = startOfToday + 24 * 60 * 60 * 1000 - 1;
      if (dueMs < now.getTime() && dueMs < startOfToday) {
        return { label: t("cc.launchpad.tagOverdue"), tone: "danger" };
      }
      if (dueMs <= endOfToday) {
        return { label: t("cc.launchpad.tagToday"), tone: "accent" };
      }
    }
  }
  if (action.status === "awaiting_review") return { label: t("cc.launchpad.tagReview"), tone: "accent" };
  if (action.status === "draft_saved" || action.aiDraftText)
    return { label: t("cc.launchpad.tagDraft"), tone: "neutral" };
  if (action.status === "plan_saved" || action.aiExecutionPlan)
    return { label: t("cc.launchpad.tagPlan"), tone: "neutral" };
  if (action.actionKind === "decision") return { label: t("cc.launchpad.tagDecision"), tone: "neutral" };
  return null;
}

function isInterestingWorkspaceFile(entry: FileEntry): boolean {
  if (entry.isDirectory) return false;
  if (entry.name.startsWith(".")) return false;
  const relPosix = toPosixSlashes(entry.relativePath);
  if (relPosix.startsWith(".veloom/") || relPosix.includes("/.veloom/")) return false;
  return true;
}

function documentPrompt(doc: WelcomeDocument) {
  if (documentId.test(doc.docId) && doc.citation) {
    return { citation: doc.citation, chatPrompt: t("cc.launchpad.promptDoc") };
  }
  if (/^(doc|track):/.test(doc.docId)) return {};
  return { chatPrompt: t("cc.launchpad.promptLoom") };
}

export function buildWelcomeLaunchpadCards(params: {
  actions: readonly LoomActionItem[];
  docs: readonly WelcomeDocument[];
  recentRuns: readonly WelcomeProjectRun[];
  recentFiles: readonly FileEntry[];
  now?: Date;
}): WelcomeLaunchpadCard[] {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const cards: WelcomeLaunchpadCard[] = [];

  // Card 1: Pending Todos & Decisions (highest priority)
  const openTodos = params.actions
    .filter((a) => isTodoActionActiveOpen(a, nowMs))
    .slice()
    .sort((a, b) => scoreTodoUrgency(b, now) - scoreTodoUrgency(a, now));

  if (openTodos.length > 0) {
    cards.push({
      id: "todos",
      title: t("cc.launchpad.cardTodos"),
      headerMeta: t("cc.launchpad.metaItems", { count: openTodos.length }),
      headerTarget: "todo",
      rows: openTodos.slice(0, 2).map((action) => {
        const tag = getTodoRowTag(action, now);
        const rawTitle =
          action.origin === "ai" ? action.title.trim() : action.shortLabel?.trim() || action.title.trim();
        const title = safeCaption(rawTitle, t("cc.launchpad.sensitiveTodo"));
        return {
          id: action.actionId,
          title,
          badge: tag?.label,
          badgeTone: tag?.tone,
          // A generated suggestion can be withdrawn. Never copy its title into an ordinary chat draft.
          chatPrompt:
            action.origin === "user" && title === rawTitle
              ? t("cc.launchpad.promptTodo", { title })
              : undefined,
          target: { kind: "todo", actionId: action.actionId },
        };
      }),
    });
  }

  // Card 2: Recent Loom Updates
  const activeDocs = params.docs
    .filter((d) => d.lifecycle !== "superseded" && d.temperature !== "cold")
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  if (activeDocs.length > 0) {
    const newestLabel = formatRelativeTimeCompact(activeDocs[0]?.updatedAt, nowMs);
    cards.push({
      id: "loom",
      title: t("cc.launchpad.cardLoom"),
      headerMeta: newestLabel || t("cc.launchpad.metaDocs", { count: activeDocs.length }),
      headerTarget: "loom",
      rows: activeDocs.slice(0, 2).map((doc) => ({
        id: doc.docId,
        title: doc.title.trim(),
        meta: formatRelativeTimeCompact(doc.updatedAt, nowMs),
        ...(doc.sensitivity === "confidential" ||
        params.actions.some((a) => a.threadKey === doc.docId && a.reasoningView?.risks?.length)
          ? { badge: t("cc.common.sensitiveBadge"), badgeTone: "danger" as const }
          : {}),
        ...documentPrompt(doc),
        target: { kind: "loom_doc", docId: doc.docId },
      })),
    });
  }

  // Card 3 (Adaptive): Latest Finished Scheduled Briefs -> fallback to Recently Updated Workspace Files
  const finishedRuns = params.recentRuns
    .filter((r) => r.status === "succeeded" || r.status === "failed" || r.status === "partial")
    .slice()
    .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt))
    .filter((r) => {
      const ts = Date.parse(r.finishedAt ?? r.startedAt);
      return Number.isFinite(ts) && nowMs - ts <= 14 * 24 * 60 * 60 * 1000;
    });

  if (finishedRuns.length > 0) {
    cards.push({
      id: "schedule",
      title: t("cc.launchpad.cardSchedule"),
      headerMeta: formatRelativeTimeCompact(finishedRuns[0]?.finishedAt ?? finishedRuns[0]?.startedAt, nowMs),
      headerTarget: "schedules",
      rows: finishedRuns.slice(0, 2).map((run) => ({
        id: run.id,
        title: run.taskName.trim() || t("cc.launchpad.defaultScheduleName"),
        badge:
          run.status === "partial"
            ? t("sk.runStatusPartial")
            : run.status === "failed"
              ? t("cc.launchpad.badgeFailed")
              : undefined,
        badgeTone: run.status === "failed" ? "danger" : undefined,
        meta: formatRelativeTimeCompact(run.finishedAt ?? run.startedAt, nowMs),
        chatPrompt:
          run.status === "failed" ? t("cc.launchpad.promptRunFailed") : t("cc.launchpad.promptRunSuccess"),
        runReference: {
          id: run.id,
          kind: "schedule_run",
          name: run.taskName.trim() || t("cc.launchpad.defaultScheduleName"),
          sourceLabel:
            (run.status === "partial"
              ? t("sk.runStatusPartial")
              : run.status === "failed"
                ? t("cc.launchpad.sourceRunFailed")
                : t("cc.launchpad.sourceRunSuccess")) +
            " · " +
            formatLocaleDateTime(new Date(run.finishedAt ?? run.startedAt), {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }),
        },
        target: { kind: "schedule_run", runId: run.id, taskId: run.taskId },
      })),
    });
  } else {
    const files = params.recentFiles
      .filter(isInterestingWorkspaceFile)
      .slice()
      .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
    if (files.length > 0) {
      cards.push({
        id: "files",
        title: t("cc.launchpad.cardFiles"),
        headerMeta: t("cc.launchpad.metaFiles", { count: files.length }),
        headerTarget: "space",
        rows: files.slice(0, 2).map((file) => ({
          id: file.relativePath,
          title: file.name,
          meta: formatRelativeTimeCompact(file.mtimeMs, nowMs),
          chatPrompt: t("cc.launchpad.promptFile", { path: file.relativePath }),
          target: { kind: "space_file", relativePath: file.relativePath },
        })),
      });
    }
  }

  return cards.slice(0, 3);
}
