import { useEffect, useState } from "react";
import { Clock, MessageSquare, Trash2 } from "lucide-react";
import { FileMenuButton } from "./FileActionMenu.js";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { useTodoAutoSave } from "./UseTodoAutoSave.js";
import { confirmAction } from "./ConfirmDialog.js";
import { TodoManuscripts } from "./TodoManuscripts.js";
import { TodoCatalogList } from "./TodoCatalogList.js";
import { TodoDeliveriesPanel } from "./TodoDeliveriesPanel.js";
import {
  extractUserTodoNotes,
  isOpenStatus,
  isActionSnoozed,
  resolveEditedTodoDueAt,
  todoDueParts,
  type TodoReviewHubViewProps,
} from "./TodoReviewHubHelpers.js";
import { TodoManualCreateStage } from "./TodoReviewHubPanels.js";
import { TodoUserDetailEditor } from "./TodoUserDetailEditor.js";

export type { TodoFilterTab, TodoReviewHubViewProps, TodoSidebarCategory } from "./TodoReviewHubHelpers.js";
export { TodoSidebar, type TodoDomainFilter, type TodoSidebarProps } from "./TodoSidebar.js";

const values = (item: LoomActionItem) => ({
  title: item.title,
  domain: item.domainScope,
  ...todoDueParts(item.dueAt),
  notes: extractUserTodoNotes(item),
});
const api = () => window.veloom.loom2;

function ManualDetail({ item, view }: { item: LoomActionItem; view: TodoReviewHubViewProps }) {
  const { t } = useT();
  const [form, setForm] = useState(() => values(item));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const isClosed = !isOpenStatus(item.status);
  const snoozed = isActionSnoozed(item, view.nowMs);
  const dirty = JSON.stringify(values(item)) !== JSON.stringify({ ...form, title: form.title.trim() });
  const { savingUserTodo, flushUserTodo } = useTodoAutoSave({
    targetProjectId: GLOBAL_LOOM_ID,
    action: item,
    isClosed,
    isUserEditableTodo: true,
    userEditDirty: dirty,
    editTitle: form.title,
    editDomain: form.domain,
    editDueDate: form.date,
    editDueTime: form.time,
    editNotes: form.notes,
    onRefresh: async () => {
      setError("");
      await view.onRefresh();
    },
    onError: setError,
  });
  async function submit(kind: "delete" | "toggle" | "snooze" | "delegate") {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await flushUserTodo())) return;
      if (kind === "delegate") {
        view.onDelegateTodoToQuickAi?.({
          ...item,
          title: form.title.trim(),
          shortLabel: form.title.trim(),
          domainScope: form.domain,
          dueAt: resolveEditedTodoDueAt(item.dueAt, form.date, form.time),
          draftText: form.notes,
          reasoningView: { ...item.reasoningView, goal: form.notes },
        });
        return;
      }
      if (kind === "delete") {
        if (
          !(await confirmAction({
            title: t("lt.common.deleteTodoTitle"),
            description: form.title,
            confirmLabel: t("lt.common.delete"),
            tone: "danger",
          }))
        )
          return;
        await api().deleteAction(GLOBAL_LOOM_ID, item.actionId);
      } else if (kind === "snooze") {
        await api().snoozeAction(
          item.actionId,
          snoozed ? null : new Date(Date.now() + 86400000).toISOString()
        );
      } else if (isClosed) await api().reopenAction(item.actionId);
      else await api().completeActionManually(GLOBAL_LOOM_ID, item.actionId);
      await view.onRefresh();
      view.onBackToList();
    } catch (e) {
      setError(formatIpcError(e, t("lt.hub.updateFailed")));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="lv2-page vl-management-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={t("lt.common.todoActions")}>
        <div className="vl-catalog-start" />
        <div className="vl-catalog-actions">
          {!isClosed && dirty && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral"
              disabled={busy || savingUserTodo}
              onClick={() => flushUserTodo()}
            >
              {t("lt.common.save")}
            </button>
          )}
          <FileMenuButton
            label={t("lt.common.moreActions")}
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={[
              ...(isClosed
                ? []
                : [
                    {
                      label: snoozed ? t("lt.hub.cancelSnooze") : t("lt.hub.snoozeOneDay"),
                      disabled: busy,
                      icon: <Clock size={15} />,
                      run: () => void submit("snooze"),
                    },
                  ]),
              ...(!isClosed && view.onDelegateTodoToQuickAi
                ? [
                    {
                      label: t("lt.common.askAi"),
                      disabled: busy,
                      icon: <MessageSquare size={15} />,
                      run: () => void submit("delegate"),
                    },
                  ]
                : []),
              {
                label: t("lt.common.delete"),
                disabled: busy,
                danger: true,
                icon: <Trash2 size={15} />,
                run: () => void submit("delete"),
              },
            ]}
          />
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={busy}
            onClick={() => submit("toggle")}
          >
            {isClosed ? t("lt.common.reopen") : t("lt.common.markDone")}
          </button>
        </div>
      </div>
      {error && (
        <div className="lc">
          <div className="lc-alert" role="alert">
            {error}
          </div>
        </div>
      )}
      <div className="lc-scroll">
        <div className="lc-wrap">
          <TodoUserDetailEditor
            title={form.title}
            domain={form.domain}
            dueDate={form.date}
            dueTime={form.time}
            notes={form.notes}
            dirty={dirty}
            saving={savingUserTodo}
            busy={busy}
            isClosed={isClosed}
            onChangeTitle={(title) => setForm({ ...form, title })}
            onChangeDomain={(domain) => setForm({ ...form, domain })}
            onChangeDueDate={(date) => setForm({ ...form, date, time: date ? form.time : "" })}
            onChangeDueTime={(time) => setForm({ ...form, time })}
            onChangeNotes={(notes) => setForm({ ...form, notes })}
            onSaveShortcut={() => void flushUserTodo()}
          />
        </div>
      </div>
    </div>
  );
}
export function TodoReviewHubView(view: TodoReviewHubViewProps) {
  const { action, creatingTodo, onCreatingChange, activeCategory, createSignal, onRefresh } = view;
  const [retained, hold] = useState<string | null>(null);
  useEffect(() => {
    if (createSignal) onCreatingChange(true);
  }, [createSignal]);
  useEffect(() => {
    onCreatingChange(false);
  }, [activeCategory, view.searchQuery]);
  if (creatingTodo)
    return (
      <TodoManualCreateStage
        defaultDomain={activeCategory === "personal" ? "personal" : "work"}
        onCancel={() => onCreatingChange(false)}
        onCreated={(created) => {
          onCreatingChange(false);
          view.onTodoCreated?.(created);
          void onRefresh();
        }}
      />
    );
  if (activeCategory === "deliveries" && !action && !retained) {
    return (
      <TodoDeliveriesPanel
        actions={view.actions}
        documents={view.documents}
        nowMs={view.nowMs}
        searchQuery={view.searchQuery}
        onSearchQueryChange={view.onSearchQueryChange}
        onSelectCategory={view.onSelectCategory}
        onOpenLoomDoc={view.onOpenLoomDoc}
        onRefresh={onRefresh}
      />
    );
  }
  if (action?.origin === "user") return <ManualDetail item={action} view={view} key={action.actionId} />;
  const id = retained ?? action?.actionId;
  if (id) return <TodoManuscripts key={id} id={id} view={view} open={view.onOpenLoomDoc} hold={hold} />;
  return (
    <TodoCatalogList
      {...view}
      onStartCreate={() => onCreatingChange(true)}
      onCompleteTodo={async (item) => {
        await api().completeActionManually(GLOBAL_LOOM_ID, item.actionId);
        await onRefresh();
      }}
      onDeleteTodo={async (item) => {
        await api().deleteAction(GLOBAL_LOOM_ID, item.actionId);
        await onRefresh();
      }}
      onReopenTodo={async (item) => {
        await api().reopenAction(item.actionId);
        await onRefresh();
      }}
    />
  );
}
