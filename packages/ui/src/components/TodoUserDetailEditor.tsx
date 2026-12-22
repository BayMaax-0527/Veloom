import type React from "react";
import { CheckCircle2 } from "lucide-react";
import type { LoomDomainScope } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (dirty && !busy && !isClosed) onSaveShortcut();
    }
  };

  return (
    <section className="vl-todo-doc-sheet" aria-label={t("lt.editor.aria")} onKeyDown={handleKeyDown}>
      <input
        type="text"
        autoFocus={creating}
        className="vl-todo-doc-title-input"
        aria-label={t("lt.editor.titleAria")}
        placeholder={t("lt.editor.titlePlaceholder")}
        disabled={isClosed || busy}
        value={title}
        maxLength={500}
        onChange={(e) => onChangeTitle(e.target.value)}
      />

      <div className="vl-todo-doc-meta-strip">
        <div className="vl-todo-doc-meta-item">
          <span className="vl-todo-doc-meta-label">{t("lt.common.domain")}</span>
          <div className="vl-domain-toggle" role="group" aria-label={t("lt.editor.domainAria")}>
            <button
              type="button"
              disabled={isClosed || busy}
              className={domain === "work" ? "is-active" : undefined}
              onClick={() => onChangeDomain("work")}
            >
              {t("lt.todo.catWork")}
            </button>
            <button
              type="button"
              disabled={isClosed || busy}
              className={domain === "personal" ? "is-active" : undefined}
              onClick={() => onChangeDomain("personal")}
            >
              {t("lt.todo.catPersonal")}
            </button>
          </div>
        </div>

        <div className="vl-todo-doc-meta-item">
          <span className="vl-todo-doc-meta-label">{t("lt.common.due")}</span>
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
        aria-label={t("lt.editor.notesAria")}
        disabled={isClosed || busy}
        placeholder={t("lt.editor.notesPlaceholder")}
        value={notes}
        maxLength={120000}
        onChange={(e) => onChangeNotes(e.target.value)}
      />

      {!creating && (
        <div className="vl-todo-doc-foot">
          {isClosed ? (
            <span className="vl-todo-doc-status is-done">
              <CheckCircle2 size={13} />
              {t("lt.editor.archivedStatus")}
            </span>
          ) : (
            <span className="vl-todo-doc-status">
              {saving
                ? t("lt.common.savingEllipsis")
                : dirty
                  ? t("lt.editor.pendingAutoSave")
                  : t("lt.editor.autoSaved")}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
