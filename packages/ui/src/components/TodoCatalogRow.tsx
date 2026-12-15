import { Check, CheckCircle2, CheckSquare, ChevronRight, Sparkles, Square } from "lucide-react";
import type { CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import type { LoomActionItem } from "../../../shared/src/Types.js";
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

// A preparation is only counted for its own duty, never for the surrounding document.
function preparation(item: LoomActionItem, task?: Task, fallback?: CoreProposal) {
  const primary = task?.primary ?? fallback;
  if (item.staleNeedsRefresh || primary?.state === "changed") return { summary: "依据已变化，待核对" };
  if (task?.context.unresolvedDelivery || item.status === "unknown") return { summary: "执行结果待核验" };
  if (["issued", "executing", "awaiting_review"].includes(item.status))
    return { summary: STATUS_LABEL[item.status] };
  const group = task?.proposals ?? (primary ? [primary] : []);
  const ready = group.filter((p) => p.state === "preview" && p.body.trim());
  const plans = ready.filter((p) => p.kind === "plan").length;
  const drafts = ready.filter((p) => p.kind === "draft" || p.kind === "document").length;
  const patches = ready.filter((p) => p.kind === "patch").length;
  const counts = [
    plans && plans + " 份方案",
    drafts && drafts + " 份草稿",
    patches && patches + " 处修改",
  ].filter(Boolean);
  const edited = ready.some((p) => p.edited);
  const pending = group.filter((p) => p.state !== "preview" && p.kind !== "todo" && p.kind !== "decision");
  const summary = [
    counts.length && (edited ? "" : "AI 已备好 ") + counts.join(" · "),
    edited && "本人已修改",
    pending.some((p) => p.state === "changed") ? "有内容待核对" : pending.length && "尚未备好",
  ]
    .filter(Boolean)
    .join(" · ");
  const action =
    primary?.kind === "decision"
      ? "待拍板"
      : plans
        ? "审阅方案"
        : drafts
          ? "审阅草稿"
          : patches
            ? "审阅修改"
            : undefined;
  return { summary, action };
}

function when(item: LoomActionItem, nowMs: number, primary?: CoreProposal) {
  if (!isOpenStatus(item.status)) return { text: STATUS_LABEL[item.status] };
  if (isActionSnoozed(item, nowMs) && item.snoozedUntil)
    return { text: "延后至 " + formatShortTime(item.snoozedUntil) };
  if (primary?.due) return { text: primary.due, warn: primary.priority === "critical" };
  if (item.dueAt) {
    const warn = todoOverdue(item.dueAt, nowMs);
    return { text: (warn ? "已逾期 · " : "截止 ") + todoDueLabel(item.dueAt), warn };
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
  const manual = isUserOrigin(item);
  const closed = !isOpenStatus(item.status);
  const primary = task?.primary ?? fallback;
  const priority = primary && priorityLabel[primary.priority];
  const risk = !manual && (item.reasoningView.risks.some(Boolean) || task?.context.risk || primary?.risk);
  const meta = when(item, nowMs, primary);
  const { summary, action } = manual
    ? { summary: extractUserTodoNotes(item).trim(), action: undefined }
    : preparation(item, task, fallback);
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
          aria-label={`选择「${item.title}」`}
          onClick={select}
        >
          {selected ? <CheckSquare size={16} /> : <Square size={16} />}
        </button>
      ) : canCheck && !closed ? (
        <button
          type="button"
          className="vl-todo-row-check"
          title="标记完成"
          aria-label={`标记「${item.title}」为已完成`}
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
              {risk && <b className="vl-todo-emphasis">可能含敏感信息{summary && " · "}</b>}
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
        <FileMenuButton className="icon-btn-sm" label={`「${item.title}」的更多操作`} items={menu} />
      )}
    </div>
  );
}
