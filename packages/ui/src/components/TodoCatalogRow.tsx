import { Check, CheckCircle2, CheckSquare, ChevronRight, Sparkles, Square } from "lucide-react";
import type { CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { priorityLabel } from "./CoreOverview.js";
import type { Task } from "./LoomCatalog.js";
import {
  extractUserTodoNotes,
  formatShortTime,
  isActionSnoozed,
  isOpenStatus,
  isUserOrigin,
  STATUS_LABEL,
  todoDueLabel,
  todoOverdue,
} from "./TodoReviewHubHelpers.js";

type TranslateFn = ReturnType<typeof useT>["t"];

// A preparation is only counted for its own duty, never for the surrounding document.
function preparation(t: TranslateFn, item: LoomActionItem, task?: Task, fallback?: CoreProposal) {
  const primary = task?.primary ?? fallback;
  if (item.staleNeedsRefresh || primary?.state === "changed") return { summary: t("lt.row.staleEvidence") };
  if (task?.context.unresolvedDelivery || item.status === "unknown")
    return { summary: t("lt.row.deliveryOutcomeUnverified") };
  if (["issued", "executing", "awaiting_review"].includes(item.status))
    return { summary: STATUS_LABEL[item.status] };
  const group = task?.proposals ?? (primary ? [primary] : []);
  const ready = group.filter((p) => p.state === "preview" && p.body.trim());
  const plans = ready.filter((p) => p.kind === "plan").length;
  const drafts = ready.filter((p) => p.kind === "draft" || p.kind === "document").length;
  const patches = ready.filter((p) => p.kind === "patch").length;
  const counts = [
    plans && t("lt.row.planCount", { count: plans }),
    drafts && t("lt.row.draftCount", { count: drafts }),
    patches && t("lt.row.patchCount", { count: patches }),
  ].filter(Boolean);
  const edited = ready.some((p) => p.edited);
  const pending = group.filter((p) => p.state !== "preview" && p.kind !== "todo" && p.kind !== "decision");
  const summary = [
    counts.length && (edited ? counts.join(" · ") : t("lt.row.aiPrepared", { items: counts.join(" · ") })),
    edited && t("lt.common.userEdited"),
    pending.some((p) => p.state === "changed")
      ? t("lt.row.needsReview")
      : pending.length && t("lt.row.notReady"),
  ]
    .filter(Boolean)
    .join(" · ");
  const action =
    primary?.kind === "decision"
      ? t("lt.row.actionDecide")
      : plans
        ? t("lt.row.actionReviewPlan")
        : drafts
          ? t("lt.row.actionReviewDraft")
          : patches
            ? t("lt.row.actionReviewPatch")
            : undefined;
  return { summary, action };
}

function when(t: TranslateFn, item: LoomActionItem, nowMs: number, primary?: CoreProposal) {
  if (!isOpenStatus(item.status)) return { text: STATUS_LABEL[item.status] };
  if (isActionSnoozed(item, nowMs) && item.snoozedUntil)
    return { text: t("lt.row.snoozedUntil", { time: formatShortTime(item.snoozedUntil) }) };
  if (primary?.due) return { text: primary.due, warn: primary.priority === "critical" };
  if (item.dueAt) {
    const warn = todoOverdue(item.dueAt, nowMs);
    const due = todoDueLabel(item.dueAt);
    return { text: t(warn ? "lt.row.overdueDue" : "lt.row.dueAt", { due }), warn };
  }
}

interface RowProps {
  item: LoomActionItem;
  nowMs: number;
  task?: Task;
  fallback?: CoreProposal;
  selecting: boolean;
  selected: boolean;
  disabled: boolean;
  menu?: FileMenuItem[];
  open: () => void;
  complete: () => void;
  select: () => void;
}

export function TodoCatalogRow({
  item,
  nowMs,
  task,
  fallback,
  selecting,
  selected,
  disabled,
  menu,
  open,
  complete,
  select,
}: RowProps) {
  const { t } = useT();
  const manual = isUserOrigin(item);
  const closed = !isOpenStatus(item.status);
  const primary = task?.primary ?? fallback;
  const priority = primary && priorityLabel[primary.priority];
  const risk = !manual && (item.reasoningView.risks.some(Boolean) || task?.context.risk || primary?.risk);
  const meta = when(t, item, nowMs, primary);
  const { summary, action } = manual
    ? { summary: extractUserTodoNotes(item).trim(), action: undefined }
    : preparation(t, item, task, fallback);
  const isPureAiReminder =
    !manual &&
    item.origin === "ai" &&
    item.actionKind === "todo" &&
    !(task && task.proposals.some((p) => p.kind !== "todo")) &&
    !(fallback && fallback.kind !== "todo");
  const canCheck = item.actionKind === "todo" && (manual || isPureAiReminder);
  const toggle = selecting && manual && item.actionKind === "todo";
  return (
    <div
      role="listitem"
      className={`vl-todo-row${closed ? " is-closed" : ""}${selected ? " is-selected" : ""}`}
    >
      {toggle ? (
        <button
          type="button"
          className="icon-btn-sm"
          aria-pressed={selected}
          disabled={disabled}
          aria-label={t("lt.row.selectAria", { title: item.title })}
          onClick={select}
        >
          {selected ? <CheckSquare size={16} /> : <Square size={16} />}
        </button>
      ) : canCheck && !closed ? (
        <button
          type="button"
          className="vl-todo-row-check"
          title={t("lt.common.markDone")}
          aria-label={t("lt.row.markDoneAria", { title: item.title })}
          disabled={disabled}
          onClick={complete}
        >
          <Check size={12} />
        </button>
      ) : null}
      <button
        type="button"
        className="vl-todo-row-open"
        disabled={disabled || (selecting && !toggle)}
        onClick={toggle ? select : open}
      >
        {!toggle && (!canCheck || closed) && (
          <span aria-hidden="true" className={`vl-todo-row-glyph${closed ? " is-closed" : ""}`}>
            {closed ? <CheckCircle2 size={16} /> : <Sparkles size={15} />}
          </span>
        )}
        <span className="vl-todo-record">
          <strong className="vl-todo-row-title">
            {priority && <b className="vl-todo-emphasis">{priority} · </b>}
            {item.title}
          </strong>
          {(risk || summary) && (
            <small className="vl-todo-row-summary">
              {risk && (
                <b className="vl-todo-emphasis">
                  {t("lt.common.maybeSensitive")}
                  {summary && " · "}
                </b>
              )}
              {summary}
            </small>
          )}
        </span>
        {(meta || action) && (
          <span className="vl-todo-next">
            {meta && <span className={`vl-todo-row-time${meta.warn ? " is-warn" : ""}`}>{meta.text}</span>}
            {action && !closed && <span className="vl-todo-row-time is-blue">{action}</span>}
          </span>
        )}
        {!selecting && !manual && <ChevronRight size={14} aria-hidden="true" />}
      </button>
      {!selecting && menu && (
        <FileMenuButton
          className="icon-btn-sm"
          label={t("lt.row.moreActionsAria", { title: item.title })}
          items={menu}
        />
      )}
    </div>
  );
}
