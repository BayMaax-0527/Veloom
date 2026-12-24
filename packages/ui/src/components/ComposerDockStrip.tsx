import type { SessionTodoItem, TurnInboxItem, TurnInboxSnapshot } from "@veloom/shared";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleDot,
  Clock,
  ListChecks,
  X,
  XCircle,
} from "lucide-react";
import type React from "react";
import { useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, Button } from "../primitives/Index.js";
import styles from "./ComposerDockStrip.module.css";

export interface TodoDockProps {
  todos: readonly SessionTodoItem[];
  defaultExpanded?: boolean;
}

export function TodoDock({ todos, defaultExpanded = false }: TodoDockProps) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);

  const summary = useMemo(() => {
    const total = todos.length;
    const completed = todos.filter((item) => item.status === "completed").length;
    const active =
      todos.find((item) => item.status === "in_progress") ??
      todos.find((item) => item.status === "pending") ??
      null;
    return {
      total,
      completed,
      allDone: total > 0 && completed === total,
      activeLabel: active ? active.content : t("aw.todo.allDone"),
    };
  }, [todos, t]);

  if (todos.length === 0) return null;

  return (
    <div className={styles.panel} role="region" aria-label={t("aw.todo.regionAria")}>
      <button
        type="button"
        className={styles.todoToggle}
        aria-expanded={expanded}
        aria-label={expanded ? t("aw.todo.collapseAria") : t("aw.todo.expandAria")}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={styles.todoLeadIcon} aria-hidden="true">
          <ListChecks size={14} />
        </span>
        <span className={styles.todoTitle}>{t("aw.todo.title")}</span>
        <span
          className={[styles.todoCountPill, summary.allDone ? styles.todoCountPillDone : ""]
            .filter(Boolean)
            .join(" ")}
        >
          {t("aw.todo.count", { done: summary.completed, total: summary.total })}
        </span>
        <span className={styles.todoActiveLabel} title={summary.activeLabel}>
          {summary.activeLabel}
        </span>
        <span className={styles.todoChevron} aria-hidden="true">
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </span>
      </button>

      {expanded && (
        <ul className={styles.todoList}>
          {todos.map((item) => {
            const isCompleted = item.status === "completed";
            const isCancelled = item.status === "cancelled";
            const isInProgress = item.status === "in_progress";
            const statusText = isCompleted
              ? t("aw.todo.statusCompleted")
              : isInProgress
                ? t("aw.todo.statusInProgress")
                : isCancelled
                  ? t("aw.todo.statusCancelled")
                  : t("aw.todo.statusPending");
            return (
              <li
                key={item.id}
                className={[
                  styles.todoRow,
                  isInProgress ? styles.todoRowActive : "",
                  isCompleted ? styles.todoRowCompleted : "",
                  isCancelled ? styles.todoRowCancelled : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <span
                  role="img"
                  className={[
                    styles.todoStatusIcon,
                    isCompleted
                      ? styles.statusCompleted
                      : isInProgress
                        ? styles.statusInProgress
                        : isCancelled
                          ? styles.statusCancelled
                          : styles.statusPending,
                  ].join(" ")}
                  title={statusText}
                  aria-label={statusText}
                >
                  {isCompleted ? (
                    <CheckCircle2 size={13} />
                  ) : isInProgress ? (
                    <CircleDot size={13} />
                  ) : isCancelled ? (
                    <XCircle size={13} />
                  ) : (
                    <Circle size={13} />
                  )}
                </span>
                <span className={styles.todoContent}>{item.content}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface QueueDockProps {
  queue: TurnInboxSnapshot;
  onRemoveItem: (itemId: string) => void;
  onClearAll: () => void;
}

export function QueueDock({ queue, onRemoveItem, onClearAll }: QueueDockProps) {
  const { t } = useT();
  const entries = useMemo<Array<{ lane: "steer" | "followup"; item: TurnInboxItem }>>(
    () => [
      ...queue.nextStep.map((item) => ({ lane: "steer" as const, item })),
      ...queue.nextTurn.map((item) => ({ lane: "followup" as const, item })),
    ],
    [queue.nextStep, queue.nextTurn]
  );

  if (entries.length === 0) return null;

  return (
    <div className={styles.panel} role="region" aria-label={t("aw.queue.regionAria")}>
      <div className={styles.queueHead}>
        <span className={styles.queueHeadTitle}>
          <Clock size={12} aria-hidden="true" />
          <span>{t("aw.queue.title", { count: entries.length })}</span>
        </span>
        <Button variant="ghost" size="sm" onClick={onClearAll}>
          {t("aw.queue.clearAll")}
        </Button>
      </div>
      <div className={styles.queueList}>
        {entries.map(({ lane, item }) => {
          const singleLine = item.text.trim().replace(/\s+/g, " ");
          return (
            <div key={item.id} className={styles.queueItem}>
              <Badge tone={lane === "steer" ? "accent" : "neutral"} size="sm">
                {lane === "steer" ? t("aw.queue.steerBadge") : t("aw.queue.followupBadge")}
              </Badge>
              <span className={styles.queueText} title={item.text}>
                {singleLine}
              </span>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                className={styles.queueRemoveBtn}
                title={t("aw.queue.removeAria")}
                aria-label={t("aw.queue.removeAria")}
                onClick={() => onRemoveItem(item.id)}
              >
                <X size={12} />
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface ComposerDockStripProps {
  todos: readonly SessionTodoItem[];
  queue: TurnInboxSnapshot;
  onRemoveQueued: (itemId: string) => void;
  onClearQueue: () => void;
  /** Extensible slot reserved for Phase 4 GoalBar. */
  goalSlot?: React.ReactNode;
}

export function ComposerDockStrip({
  todos,
  queue,
  onRemoveQueued,
  onClearQueue,
  goalSlot,
}: ComposerDockStripProps) {
  const hasTodos = todos.length > 0;
  const hasQueue = queue.nextStep.length > 0 || queue.nextTurn.length > 0;
  if (!goalSlot && !hasTodos && !hasQueue) return null;

  return (
    <div className={styles.dockRoot} data-dock-strip="true">
      <div className={styles.dockCard}>
        {goalSlot}
        {hasTodos && <TodoDock todos={todos} />}
        {hasQueue && <QueueDock queue={queue} onRemoveItem={onRemoveQueued} onClearAll={onClearQueue} />}
      </div>
    </div>
  );
}
