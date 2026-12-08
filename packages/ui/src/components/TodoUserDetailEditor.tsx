import React from "react";
import { CheckCircle2 } from "lucide-react";
import type { LoomDomainScope } from "../../../shared/src/Types.js";
import { localDateOffsetIso, nextFridayIso } from "./TodoReviewHubHelpers.js";

export interface TodoUserDetailEditorProps {
  title: string;
  domain: LoomDomainScope;
  dueDate: string;
  notes: string;
  dirty: boolean;
  busy: boolean;
  isClosed: boolean;
  onChangeTitle: (value: string) => void;
  onChangeDomain: (domain: LoomDomainScope) => void;
  onChangeDueDate: (value: string) => void;
  onChangeNotes: (value: string) => void;
  onSaveShortcut: () => void;
}

export function TodoUserDetailEditor({
  title,
  domain,
  dueDate,
  notes,
  dirty,
  busy,
  isClosed,
  onChangeTitle,
  onChangeDomain,
  onChangeDueDate,
  onChangeNotes,
  onSaveShortcut,
}: TodoUserDetailEditorProps) {
  const todayIso = localDateOffsetIso(0);
  const tomorrowIso = localDateOffsetIso(1);
  const fridayIso = nextFridayIso();

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (dirty && !busy && !isClosed) onSaveShortcut();
    }
  };

  return (
    <section
      className="vl-todo-doc-sheet"
      aria-label="编辑待办详情"
      onKeyDown={handleKeyDown}
    >
      <input
        type="text"
        className="vl-todo-doc-title-input"
        aria-label="待办标题"
        placeholder="输入待办标题…"
        disabled={isClosed || busy}
        value={title}
        onChange={(e) => onChangeTitle(e.target.value)}
      />

      <div className="vl-todo-doc-meta-strip">
        <div className="vl-todo-doc-meta-item">
          <span className="vl-todo-doc-meta-label">归属</span>
          <div className="vl-domain-toggle" role="group" aria-label="待办归属域">
            <button
              type="button"
              disabled={isClosed || busy}
              className={domain === "work" ? "is-active" : undefined}
              onClick={() => onChangeDomain("work")}
            >
              工作事项
            </button>
            <button
              type="button"
              disabled={isClosed || busy}
              className={domain === "personal" ? "is-active" : undefined}
              onClick={() => onChangeDomain("personal")}
            >
              个人事务
            </button>
          </div>
        </div>

        <div className="vl-todo-doc-meta-item">
          <span className="vl-todo-doc-meta-label">截止</span>
          <div className="vl-todo-due-row">
            <div className="vl-todo-due-picker">
              <input
                type="date"
                aria-label="截止日期"
                disabled={isClosed || busy}
                value={dueDate}
                onChange={(e) => onChangeDueDate(e.target.value)}
              />
            </div>
            {!isClosed && (
              <div className="vl-todo-due-presets">
                <button
                  type="button"
                  disabled={busy}
                  className={`vl-todo-preset-chip${dueDate === todayIso ? " is-active" : ""}`}
                  onClick={() => onChangeDueDate(todayIso)}
                >
                  今天
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={`vl-todo-preset-chip${dueDate === tomorrowIso ? " is-active" : ""}`}
                  onClick={() => onChangeDueDate(tomorrowIso)}
                >
                  明天
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={`vl-todo-preset-chip${dueDate === fridayIso ? " is-active" : ""}`}
                  onClick={() => onChangeDueDate(fridayIso)}
                >
                  本周五
                </button>
                {dueDate && (
                  <button
                    type="button"
                    disabled={busy}
                    className="vl-todo-preset-chip"
                    onClick={() => onChangeDueDate("")}
                  >
                    清除
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <textarea
        className="vl-todo-doc-notes"
        aria-label="待办说明与备注"
        disabled={isClosed || busy}
        placeholder="添加待办说明、关键背景或跟进记录…"
        value={notes}
        onChange={(e) => onChangeNotes(e.target.value)}
      />

      <div className="vl-todo-doc-foot">
        {isClosed ? (
          <span className="vl-todo-doc-status is-done">
            <CheckCircle2 size={13} />
            该待办已完成归档
          </span>
        ) : dirty ? (
          <span className="vl-todo-doc-status is-dirty">有未保存的修改 · 按 ⌘S 或点击顶部「保存」生效</span>
        ) : (
          <span className="vl-todo-doc-status">直接修改标题、截止日期或说明，按 ⌘S 保存</span>
        )}
      </div>
    </section>
  );
}
