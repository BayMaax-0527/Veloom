import { t } from "@veloom/shared/I18n.js";
import { useRef } from "react";
import type { LoomActionItem, LoomDomainScope } from "../../../shared/src/Types.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { resolveEditedTodoDueAt } from "./TodoReviewHubHelpers.js";

export interface UseTodoAutoSaveParams {
  targetProjectId: string;
  action: LoomActionItem | null;
  isClosed: boolean;
  // User manual todo
  isUserEditableTodo: boolean;
  userEditDirty: boolean;
  editTitle: string;
  editDomain: LoomDomainScope;
  editDueDate: string;
  editDueTime?: string;
  editNotes: string;
  // Refresh & error
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}

export function useTodoAutoSave(params: UseTodoAutoSaveParams) {
  const latestRef = useRef(params);
  latestRef.current = params;
  const savedRevision = useRef<Pick<LoomActionItem, "actionId" | "updatedAt" | "approvalHash"> | null>(null);

  const persistUserTodo = async () => {
    const p = params;
    if (!p.action || !p.isUserEditableTodo || p.isClosed) return;
    const cleanTitle = p.editTitle.trim();
    if (!cleanTitle) throw new Error(t("cm.todoSave.emptyTitle"));
    savedRevision.current = await window.veloom.loom2.updateManualTodo({
      actionId: p.action.actionId,
      title: cleanTitle,
      domainScope: p.editDomain,
      notes: p.editNotes,
      dueAt: resolveEditedTodoDueAt(p.action.dueAt, p.editDueDate, p.editDueTime),
    });
    await p.onRefresh();
  };

  const userSave = useDebouncedAutoSave({
    dirty: params.userEditDirty,
    changeKey: JSON.stringify([
      params.action?.actionId,
      params.editTitle,
      params.editDomain,
      params.editDueDate,
      params.editDueTime,
      params.editNotes,
    ]),
    enabled: Boolean(params.action && params.isUserEditableTodo && !params.isClosed),
    autoEnabled: Boolean(params.editTitle.trim()),
    delayMs: 650,
    scope: "todo",
    onSave: persistUserTodo,
    onError: (err) => latestRef.current.onError(err instanceof Error ? err.message : String(err)),
  });

  return {
    savingUserTodo: userSave.saving,
    flushUserTodo: userSave.flushNow,
    savedRevision,
  };
}
