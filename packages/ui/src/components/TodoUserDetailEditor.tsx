import type React from "react";
import { CheckCircle2 } from "lucide-react";
import type { LoomDomainScope } from "../../../shared/src/Types.js";
import { TodoDuePicker } from "./TodoDuePicker.js";

export interface TodoUserDetailEditorProps {
  creating?: boolean;
  title: string;
  domain: LoomDomainScope;
  dueDate: string;
  dueTime: string;
  onChangeDueTime: (value: string) => void;
  notes: string;
  dirty: boolean;
  saving?: boolean;
  busy: boolean;
  isClosed: boolean;
  onChangeTitle: (value: string) => void;
  onChangeDomain: (domain: LoomDomainScope) => void;
  onChangeDueDate: (value: string) => void;
  onChangeNotes: (value: string) => void;
  onSaveShortcut: () => void;
}

export function TodoUserDetailEditor({
  creating,
  title,
  domain,
  dueDate,
  dueTime,
  onChangeDueTime,
  notes,
  dirty,
  saving = false,
  busy,
  isClosed,
  onChangeTitle,
  onChangeDomain,
  onChangeDueDate,
  onChangeNotes,
  onSaveShortcut,
}: TodoUserDetailEditorProps) {
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (dirty && !busy && !isClosed) onSaveShortcut();
    }
  };

  return (
    <section className="vl-todo-doc-sheet" aria-label="编辑待办详情" onKeyDown={handleKeyDown}>
      <input
        type="text"
        autoFocus={creating}
        className="vl-todo-doc-title-input"
        aria-label="待办标题"
        placeholder="输入待办标题…"
        disabled={isClosed || busy}
        value={title}
        maxLength={500}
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
          <TodoDuePicker
            date={dueDate}
            time={dueTime}
            disabled={busy}
            closed={isClosed}
            onDate={onChangeDueDate}
            onTime={onChangeDueTime}
          />
        </div>
      </div>

      <textarea
        className="vl-todo-doc-notes"
        aria-label="待办说明与备注"
        disabled={isClosed || busy}
        placeholder="添加待办说明、关键背景或跟进记录…"
        value={notes}
        maxLength={120000}
        onChange={(e) => onChangeNotes(e.target.value)}
      />

      {!creating && (
        <div className="vl-todo-doc-foot">
          {isClosed ? (
            <span className="vl-todo-doc-status is-done">
              <CheckCircle2 size={13} />
              该待办已完成归档
            </span>
          ) : (
            <span className="vl-todo-doc-status">
              {saving ? "保存中…" : dirty ? "待自动保存…" : "已自动保存"}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
