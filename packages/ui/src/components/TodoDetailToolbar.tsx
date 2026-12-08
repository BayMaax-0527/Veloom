import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Clock,
  Compass,
  EyeOff,
  MoreHorizontal,
  Save,
  Sparkles,
  Trash2,
  User,
  XCircle,
} from "lucide-react";
import type { LoomActionItem } from "../../../shared/src/Types.js";
import {
  formatShortTime,
  getDetailIdentityLabel,
  STATUS_LABEL,
} from "./TodoReviewHubHelpers.js";

export interface TodoDetailToolbarProps {
  action: LoomActionItem;
  isUserCreated: boolean;
  isUserEditableTodo: boolean;
  userEditDirty: boolean;
  canSaveEdit: boolean;
  isClosed: boolean;
  isSnoozed: boolean;
  hasStarMapLineage: boolean;
  busy: boolean;
  onToggleDomainScope: () => void;
  onResetUserTodo: () => void;
  onSaveUserTodo: () => void;
  onCompleteManual: () => void;
  onSnooze: (preset: "tomorrow_morning" | "next_monday" | "clear") => void;
  onDelegateToQuickAi?: () => void;
  onInspectStarMap: () => void;
  onBackToList: () => void;
  onToggleDelete: () => void;
  onToggleDismiss: () => void;
  onToggleReject: () => void;
}

export function TodoDetailToolbar({
  action,
  isUserCreated,
  isUserEditableTodo,
  userEditDirty,
  canSaveEdit,
  isClosed,
  isSnoozed,
  hasStarMapLineage,
  busy,
  onToggleDomainScope,
  onResetUserTodo,
  onSaveUserTodo,
  onCompleteManual,
  onSnooze,
  onDelegateToQuickAi,
  onInspectStarMap,
  onBackToList,
  onToggleDelete,
  onToggleDismiss,
  onToggleReject,
}: TodoDetailToolbarProps) {
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const snoozeRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSnoozeOpen(false);
    setMoreMenuOpen(false);
  }, [action.actionId, action.updatedAt]);

  useEffect(() => {
    if (!snoozeOpen && !moreMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (snoozeOpen && snoozeRef.current && !snoozeRef.current.contains(event.target as Node)) {
        setSnoozeOpen(false);
      }
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSnoozeOpen(false);
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [snoozeOpen, moreMenuOpen]);

  return (
    <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办操作">
      <div className="vl-catalog-start">
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
          title="返回待办列表"
          aria-label="返回待办列表"
          onClick={onBackToList}
        >
          <ArrowLeft size={15} />
        </button>
        <div className="vl-capsule-pill vl-capsule-identity vl-todo-detail-identity">
          {isUserCreated ? (
            <User size={13} className="vl-todo-origin-icon is-user" aria-hidden="true" />
          ) : (
            <Sparkles size={13} className={`vl-todo-origin-icon kind-${action.actionKind}`} aria-hidden="true" />
          )}
          <span className="vl-capsule-title">{getDetailIdentityLabel(action)}</span>
          <button
            type="button"
            className={`vl-domain-badge is-clickable ${action.domainScope === "personal" ? "is-personal" : "is-work"}`}
            disabled={busy}
            title={`点击切换为「${action.domainScope === "personal" ? "工作事项" : "个人事务"}」`}
            onClick={onToggleDomainScope}
          >
            {action.domainScope === "personal" ? "个人事务" : "工作事项"}
          </button>
          <span
            className={`vl-capsule-count ${
              action.status === "unknown"
                ? "lv2-status-tone-danger"
                : action.status === "awaiting_review" || isClosed
                ? "lv2-status-tone-success"
                : action.status === "executing"
                ? "lv2-status-tone-blue"
                : ""
            }`}
          >
            {STATUS_LABEL[action.status]}
          </span>
          {action.dueAt ? (
            <span className="vl-capsule-count">· 截止 {action.dueAt.slice(0, 10)}</span>
          ) : (
            <span className="vl-capsule-count">· 更新于 {formatShortTime(action.updatedAt)}</span>
          )}
        </div>
      </div>

      <div className="vl-catalog-actions">
        {isUserEditableTodo && userEditDirty && !isClosed && (
          <>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={busy}
              onClick={onResetUserTodo}
            >
              <span>放弃</span>
            </button>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              disabled={busy || !canSaveEdit}
              onClick={onSaveUserTodo}
            >
              <Save size={14} />
              <span>{busy ? "保存中…" : "保存"}</span>
            </button>
          </>
        )}
        {!isClosed && action.actionKind === "todo" && (
          <button
            type="button"
            className={`vl-capsule-pill ${userEditDirty ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
            disabled={busy}
            onClick={onCompleteManual}
          >
            <Check size={14} />
            <span>标记完成</span>
          </button>
        )}
        {!isClosed &&
          (isSnoozed && action.snoozedUntil ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={busy}
              title="点击立即解除延后"
              onClick={() => onSnooze("clear")}
            >
              <Clock size={14} />
              <span>已延后至 {formatShortTime(action.snoozedUntil)} · 解除</span>
            </button>
          ) : (
            <div className="vl-snooze-anchor" ref={snoozeRef}>
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-neutral"
                aria-label="延后处理"
                aria-haspopup="menu"
                aria-expanded={snoozeOpen}
                disabled={busy}
                onClick={() => setSnoozeOpen((v) => !v)}
              >
                <Clock size={14} />
                <span>延后</span>
                <ChevronDown size={13} />
              </button>
              {snoozeOpen && (
                <div className="vl-snooze-popover" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setSnoozeOpen(false);
                      onSnooze("tomorrow_morning");
                    }}
                  >
                    延后至明早 9:00
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setSnoozeOpen(false);
                      onSnooze("next_monday");
                    }}
                  >
                    延后至下周一 9:00
                  </button>
                </div>
              )}
            </div>
          ))}
        {!isClosed && onDelegateToQuickAi && (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            title="带入当前待办上下文，在右下角快捷 AI 入口继续处理"
            onClick={onDelegateToQuickAi}
          >
            <Sparkles size={14} />
            <span>交给 AI</span>
          </button>
        )}
        {hasStarMapLineage && (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            onClick={onInspectStarMap}
          >
            <Compass size={15} />
            <span>查看来龙去脉</span>
          </button>
        )}
        {isUserCreated ? (
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon vl-todo-delete-pill"
            title="删除待办"
            aria-label="删除待办"
            disabled={busy}
            onClick={onToggleDelete}
          >
            <Trash2 size={15} />
          </button>
        ) : (
          <div className="vl-loom-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-loom-more-btn"
              title="更多操作"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              disabled={busy}
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={15} />
            </button>
            {moreMenuOpen && (
              <div className="vl-dropdown-menu vl-loom-more-menu" role="menu">
                {!isClosed && (
                  <>
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onToggleDismiss();
                      }}
                    >
                      <EyeOff size={14} />
                      <span>忽略此提醒</span>
                    </button>
                    <button
                      type="button"
                      className="vl-dropdown-item"
                      role="menuitem"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onToggleReject();
                      }}
                    >
                      <XCircle size={14} />
                      <span>推演有误 / 纠偏</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="vl-dropdown-item is-danger"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onToggleDelete();
                  }}
                >
                  <Trash2 size={14} />
                  <span>删除待办</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
