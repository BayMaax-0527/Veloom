import type { SessionTodoItem, TurnInboxItem, TurnInboxSnapshot, TurnSteerMode } from "@veloom/shared";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleDot,
  CircleStop,
  Clock,
  CornerDownRight,
  ListChecks,
  Paperclip,
  Pencil,
  SendHorizontal,
  X,
  XCircle,
} from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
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
  isStreaming?: boolean;
  steerMode?: TurnSteerMode;
  onEditItem?: (itemId: string, text: string) => Promise<void> | void;
  onPromoteItem?: (itemId: string) => Promise<void> | void;
  onRemoveItem: (itemId: string) => void;
  onClearAll: () => void;
}

export function QueueDock({
  queue,
  isStreaming = false,
  steerMode = "inject",
  onEditItem,
  onPromoteItem,
  onRemoveItem,
  onClearAll,
}: QueueDockProps) {
  const { t } = useT();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const editInputRef = useRef<HTMLInputElement | null>(null);
  const entries = useMemo(
    () =>
      queue.nextTurn.filter(
        (item) =>
          item.source !== "goal-round" &&
          item.source !== "subagent-completed" &&
          item.source !== "todo-reminder"
      ),
    [queue.nextTurn]
  );

  useEffect(() => {
    if (!editingId) return;
    if (!entries.some((item) => item.id === editingId)) {
      setEditingId(null);
      setEditingText("");
      return;
    }
    requestAnimationFrame(() => editInputRef.current?.focus());
  }, [editingId, entries]);

  if (entries.length === 0) return null;

  const promoteLabel = !isStreaming
    ? t("aw.queue.promoteIdleAria")
    : steerMode === "interrupt_restart"
      ? t("aw.queue.promoteInterruptAria")
      : t("aw.queue.promoteSteerAria");

  const startEditing = (item: TurnInboxItem) => {
    setEditingId(item.id);
    setEditingText(item.text);
  };

  const commitEdit = (item: TurnInboxItem) => {
    const trimmed = editingText.trim();
    const hasAttachments = Boolean(item.attachments && item.attachments.length > 0);
    if (!trimmed && !hasAttachments) {
      setEditingId(null);
      setEditingText("");
      return;
    }
    if (trimmed !== item.text.trim()) {
      void onEditItem?.(item.id, trimmed);
    }
    setEditingId(null);
    setEditingText("");
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditingText("");
  };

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
        {entries.map((item) => {
          const isEditing = editingId === item.id;
          const singleLine = item.text.trim().replace(/\s+/g, " ");
          const attCount = item.attachments?.length ?? 0;
          return (
            <div key={item.id} className={styles.queueItem}>
              <Badge tone="neutral" size="sm">
                {t("aw.queue.followupBadge")}
              </Badge>
              {isEditing ? (
                <input
                  ref={editInputRef}
                  type="text"
                  className={styles.queueEditInput}
                  aria-label={t("aw.queue.editAria")}
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitEdit(item);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      cancelEdit();
                    }
                  }}
                />
              ) : (
                <span className={styles.queueText} title={item.text}>
                  {singleLine || (attCount > 0 ? t("aw.queue.attachmentsCount", { count: attCount }) : "")}
                </span>
              )}
              {!isEditing && attCount > 0 && (
                <span
                  className={styles.queueAttBadge}
                  title={t("aw.queue.attachmentsCount", { count: attCount })}
                >
                  <Paperclip size={11} aria-hidden="true" />
                  <span>{attCount}</span>
                </span>
              )}
              <div className={styles.queueActions}>
                {isEditing ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={styles.queueActionBtn}
                      title={t("aw.queue.saveAria")}
                      aria-label={t("aw.queue.saveAria")}
                      onClick={() => commitEdit(item)}
                    >
                      <Check size={12} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={styles.queueActionBtn}
                      title={t("aw.queue.cancelEditAria")}
                      aria-label={t("aw.queue.cancelEditAria")}
                      onClick={cancelEdit}
                    >
                      <X size={12} />
                    </Button>
                  </>
                ) : (
                  <>
                    {onPromoteItem && (
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className={styles.queueActionBtn}
                        title={promoteLabel}
                        aria-label={promoteLabel}
                        onClick={() => void onPromoteItem(item.id)}
                      >
                        {!isStreaming ? (
                          <SendHorizontal size={12} />
                        ) : steerMode === "interrupt_restart" ? (
                          <CircleStop size={12} />
                        ) : (
                          <CornerDownRight size={12} />
                        )}
                      </Button>
                    )}
                    {onEditItem && (
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        className={styles.queueActionBtn}
                        title={t("aw.queue.editAria")}
                        aria-label={t("aw.queue.editAria")}
                        onClick={() => startEditing(item)}
                      >
                        <Pencil size={12} />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      className={styles.queueActionBtn}
                      title={t("aw.queue.removeAria")}
                      aria-label={t("aw.queue.removeAria")}
                      onClick={() => onRemoveItem(item.id)}
                    >
                      <X size={12} />
                    </Button>
                  </>
                )}
              </div>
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
  isStreaming?: boolean;
  steerMode?: TurnSteerMode;
  onEditQueued?: (itemId: string, text: string) => Promise<void> | void;
  onPromoteQueued?: (itemId: string) => Promise<void> | void;
  onRemoveQueued: (itemId: string) => void;
  onClearQueue: () => void;
  /** Extensible slot reserved for Phase 4 GoalBar. */
  goalSlot?: React.ReactNode;
}

export function ComposerDockStrip({
  todos,
  queue,
  isStreaming = false,
  steerMode,
  onEditQueued,
  onPromoteQueued,
  onRemoveQueued,
  onClearQueue,
  goalSlot,
}: ComposerDockStripProps) {
  const hasTodos = todos.length > 0;
  const hasQueue = queue.nextTurn.length > 0;
  if (!goalSlot && !hasTodos && !hasQueue) return null;

  return (
    <div className={styles.dockRoot} data-dock-strip="true">
      <div className={styles.dockCard}>
        {goalSlot}
        {hasTodos && <TodoDock todos={todos} />}
        {hasQueue && (
          <QueueDock
            queue={queue}
            isStreaming={isStreaming}
            steerMode={steerMode ?? queue.steerMode}
            onEditItem={onEditQueued}
            onPromoteItem={onPromoteQueued}
            onRemoveItem={onRemoveQueued}
            onClearAll={onClearQueue}
          />
        )}
      </div>
    </div>
  );
}
