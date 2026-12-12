import React, { useEffect, useState } from "react";
import { ArrowLeft, Plus } from "lucide-react";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useTodoAutoSave } from "./UseTodoAutoSave.js";
import { confirmAction } from "./ConfirmDialog.js";
import { TodoCorrection } from "./MatterCorrection.js";
import { TodoCatalogList } from "./TodoCatalogList.js";
import { extractUserTodoNotes, isOpenStatus, isActionSnoozed, resolveEditedTodoDueAt, todoDueParts, type TodoReviewHubViewProps } from "./TodoReviewHubHelpers.js";
import { TodoManualCreateStage } from "./TodoReviewHubPanels.js";
import { TodoUserDetailEditor } from "./TodoUserDetailEditor.js";
import { MatterLinks, TaskCitations, TaskLinks } from "./LoomCatalogViews.js";

export type { TodoFilterTab, TodoReviewHubViewProps, TodoSidebarCategory } from "./TodoReviewHubHelpers.js";
export { TodoSidebar, type TodoDomainFilter, type TodoSidebarProps } from "./TodoSidebar.js";

const values = (item: LoomActionItem) => ({
  title: item.title, domain: item.domainScope, ...todoDueParts(item.dueAt), notes: extractUserTodoNotes(item),
});
const api = () => window.veloom.loom2;

function ManualDetail({ item, view }: { item: LoomActionItem; view: TodoReviewHubViewProps }) {
  const [form, setForm] = useState(() => values(item));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const isClosed = !isOpenStatus(item.status);
  const snoozed = isActionSnoozed(item, view.nowMs);
  const dirty = JSON.stringify(values(item)) !== JSON.stringify({ ...form, title: form.title.trim() });
  const { savingUserTodo, flushUserTodo } = useTodoAutoSave({
    targetProjectId: GLOBAL_LOOM_ID, action: item, isClosed, isUserEditableTodo: true, userEditDirty: dirty,
    editTitle: form.title, editDomain: form.domain, editDueDate: form.date, editDueTime: form.time, editNotes: form.notes,
    onRefresh: async () => { setError(""); await view.onRefresh(); }, onError: setError,
  });
  async function submit(kind: "back" | "delete" | "toggle" | "snooze" | "delegate") {
    if (busy) return;
    setBusy(true);
    try {
      if (!(await flushUserTodo())) return;
      if (kind === "back") { view.onBackToList(); return; }
      if (kind === "delegate") {
        view.onDelegateTodoToQuickAi?.({
          ...item, title: form.title.trim(), shortLabel: form.title.trim(), domainScope: form.domain,
          dueAt: resolveEditedTodoDueAt(item.dueAt, form.date, form.time),
          draftText: form.notes, reasoningView: { ...item.reasoningView, goal: form.notes },
        });
        return;
      }
      if (kind === "delete") {
        if (!(await confirmAction({ title: "删除这条待办？", description: form.title, confirmLabel: "删除", tone: "danger" }))) return;
        await api().deleteAction(GLOBAL_LOOM_ID, item.actionId);
      } else if (kind === "snooze") {
        await api().snoozeAction(item.actionId, snoozed ? null : new Date(Date.now() + 86400000).toISOString());
      } else if (isClosed) await api().reopenAction(item.actionId);
      else await api().completeActionManually(GLOBAL_LOOM_ID, item.actionId);
      await view.onRefresh();
      view.onBackToList();
    } catch (e) { setError(formatIpcError(e, "待办更新失败")); }
    finally { setBusy(false); }
  }
  return <div className="lv2-page vl-management-page">
    <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办操作">
      <button className="vl-capsule-pill vl-capsule-neutral" aria-label="返回待办列表" onClick={() => submit("back")}><ArrowLeft size={15}/>待办</button>
      <div className="vl-catalog-actions">
        {!isClosed && <>
          <button className="vl-capsule-pill vl-capsule-neutral" disabled={busy || savingUserTodo || !dirty} onClick={() => flushUserTodo()}>保存</button>
          <button className="vl-capsule-pill vl-capsule-neutral" disabled={busy} onClick={() => submit("snooze")}>{snoozed ? "取消延后" : "延后一天"}</button>
          {view.onDelegateTodoToQuickAi && <button className="vl-capsule-pill vl-capsule-neutral" disabled={busy} onClick={() => submit("delegate")}>询问 AI</button>}
        </>}
        <button className="vl-capsule-pill vl-capsule-neutral" disabled={busy} onClick={() => submit("delete")}>删除</button>
        <button className="vl-capsule-pill vl-capsule-primary" disabled={busy} onClick={() => submit("toggle")}>{isClosed ? "重新打开" : "标记完成"}</button>
      </div>
    </div>
    {error && <div className="lc"><div className="lc-alert" role="alert">{error}</div></div>}
    <div className="lc-scroll"><div className="lc-wrap">
      <TodoUserDetailEditor title={form.title} domain={form.domain} dueDate={form.date} dueTime={form.time} notes={form.notes}
        dirty={dirty} saving={savingUserTodo} busy={busy} isClosed={isClosed}
        onChangeTitle={title => setForm({ ...form, title })} onChangeDomain={domain => setForm({ ...form, domain })}
        onChangeDueDate={date => setForm({ ...form, date, time: date ? form.time : "" })}
        onChangeDueTime={time => setForm({ ...form, time })} onChangeNotes={notes => setForm({ ...form, notes })}
        onSaveShortcut={() => void flushUserTodo()}/>
    </div></div>
  </div>;
}
export function TodoReviewHubView(view: TodoReviewHubViewProps) {
  const { action, creatingTodo, onCreatingChange, activeCategory, createSignal, onRefresh, onOpenLoomDoc, onSelectAction } = view;
  useEffect(() => { if (createSignal) onCreatingChange(true); }, [createSignal]);
  useEffect(() => { onCreatingChange(false); }, [activeCategory, view.searchQuery]);
  if (creatingTodo) return <div className="lv2-page">
    <div className="vl-catalog-toolbar" role="toolbar" aria-label="新建待办">
      <div className="vl-catalog-start">
        <button type="button" className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon" aria-label="返回待办列表" onClick={() => onCreatingChange(false)}>
          <ArrowLeft size={15}/>
        </button>
        <div className="vl-capsule-pill vl-capsule-identity"><Plus size={15}/><span className="vl-capsule-title">新建待办</span></div>
      </div>
    </div>
    <TodoManualCreateStage defaultDomain={activeCategory === "personal" ? "personal" : "work"}
      onCancel={() => onCreatingChange(false)} onCreated={created => {
        onCreatingChange(false); view.onTodoCreated?.(created); void onRefresh();
      }}/>
  </div>;
  if (action?.origin === "user") return <ManualDetail item={action} view={view} key={action.actionId}/>;
  const task = action && view.catalog?.tasks.get(action.actionId);
  if (action) return <div className="lv2-page lc lc-screen vl-management-page">
    <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办操作">
      <button className="vl-capsule-pill vl-capsule-neutral" onClick={view.onBackToList}><ArrowLeft size={14}/>待办</button>
      <div className="vl-catalog-actions">
        <TodoCorrection item={action}/>
        {action.threadKey && <button className="vl-capsule-pill vl-capsule-primary" onClick={() => onOpenLoomDoc(action.threadKey!, action.actionId)}>在脉络中审阅</button>}
      </div>
    </div>
    <div className="lc-scroll"><div className="lc-wrap">
      <small>AI 建议 · 仅供审阅</small><h1>{action.title}</h1>
      {action.reasoningView.risks.map((r,i) => <div className="lc-alert" key={i}><b>可能含敏感信息，请核对外发范围</b> {r}</div>)}
      <p>{action.reasoningView.origin}</p><p>{action.reasoningView.considerations}</p>
      {task && view.catalog && <>
        <MatterLinks matters={view.catalog.relatedMatters.get(task.context.id) ?? []} open={onOpenLoomDoc}/>
        <TaskLinks task={task} open={onOpenLoomDoc}/>
        <TaskCitations catalog={view.catalog} task={task} open={onOpenLoomDoc}/>
      </>}
      {action.draftText && <div className="lc-draft">{action.draftText}</div>}
    </div></div>
  </div>;
  return <TodoCatalogList {...view} onStartCreate={() => onCreatingChange(true)}
    onSelectAction={id => {
      const target = view.actions.find(a => a.actionId === id);
      if (target?.origin === "ai" && target.threadKey) onOpenLoomDoc(target.threadKey, target.actionId);
      else onSelectAction(id);
    }}
    onCompleteTodo={async item => { await api().completeActionManually(GLOBAL_LOOM_ID, item.actionId); await onRefresh(); }}
    onDeleteTodo={async item => { await api().deleteAction(GLOBAL_LOOM_ID, item.actionId); await onRefresh(); }}
    onReopenTodo={async item => { await api().reopenAction(item.actionId); await onRefresh(); }}/>
}
