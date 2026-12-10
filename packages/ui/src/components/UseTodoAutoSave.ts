import { useEffect, useRef, useState } from "react";
import { eligibleMailSenders, type MailAccountConfig } from "../../../shared/src/OfficeConnectorTypes.js";
import type {
  LoomActionItem,
  LoomDomainScope,
  LoomExecutionPlanSpec,
} from "../../../shared/src/Types.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { resolveEditedTodoDueAt } from "./TodoReviewHubHelpers.js";

export function useTodoMailAccounts(
  isMailDraft: boolean,
  actionId: string | undefined,
  domainScope: LoomDomainScope,
  reviewedMailId: unknown,
  reviewedSender: unknown,
  onError: (msg: string) => void
) {
  const [mailAccounts, setMailAccounts] = useState<MailAccountConfig[]>([]);
  const [choice, setChoice] = useState<Pick<MailAccountConfig, "id" | "email"> | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    let active = true;
    setMailAccounts([]);
    setChoice(null);
    if (isMailDraft) {
      void Promise.all([window.veloom.extensions.listMailAccounts(), window.veloom.extensions.listPlugins()])
        .then(([accounts, plugins]) => {
          if (!active) return;
          setMailAccounts(eligibleMailSenders(accounts, plugins, domainScope));
        })
        .catch((reason: unknown) => {
          if (active) onErrorRef.current(reason instanceof Error ? reason.message : "读取发件账号失败");
        });
    }
    return () => {
      active = false;
    };
  }, [isMailDraft, actionId, domainScope]);

  const selected = mailAccounts.find((account) =>
    account.id === (choice?.id ?? reviewedMailId) && account.email === (choice?.email ?? reviewedSender)
  );
  const mailAccountId = selected?.id ?? "";
  const setMailAccountId = (id: string) => {
    const selected = mailAccounts.find((account) => account.id === id);
    setChoice({ id, email: selected?.email ?? "" });
  };
  return { mailAccounts, mailAccountId, setMailAccountId };
}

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
  editNotes: string;
  // AI draft
  isDraftAction: boolean;
  draftDirty: boolean;
  senderChanged: boolean;
  draftBuffer: string;
  isMailDraft: boolean;
  mailAccountId: string;
  onClearDraftDirty: () => void;
  // AI plan
  isPlanAction: boolean;
  planDirty: boolean;
  planChangeKey: string;
  buildPlanSpec: () => LoomExecutionPlanSpec | null;
  onClearPlanDirty: () => void;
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
    if (!cleanTitle) throw new Error("待办标题不能为空");
    savedRevision.current = await window.veloom.loom2.updateManualTodo({
      actionId: p.action.actionId,
      title: cleanTitle,
      domainScope: p.editDomain,
      notes: p.editNotes.trim(),
      dueAt: resolveEditedTodoDueAt(p.action.dueAt, p.editDueDate),
    });
    await p.onRefresh();
  };

  const persistDraft = async () => {
    const p = params;
    if (!p.action || !p.isDraftAction || p.isClosed) return;
    if (p.action.status === "issued" || p.action.status === "unknown") return;
    if (p.isMailDraft && !p.mailAccountId) return;
    const saved = await window.veloom.loom2.saveDraftEdit(
      p.targetProjectId,
      p.action.actionId,
      p.draftBuffer,
      p.isMailDraft ? p.mailAccountId : undefined
    );
    savedRevision.current = saved;
    const current = latestRef.current;
    if (current.action?.actionId === saved.actionId && current.draftBuffer === p.draftBuffer && current.mailAccountId === p.mailAccountId) {
      current.onClearDraftDirty();
    }
    await p.onRefresh();
  };

  const persistPlan = async () => {
    const p = params;
    if (!p.action || !p.isPlanAction || p.isClosed) return;
    const spec = p.buildPlanSpec();
    if (!spec) return;
    const saved = await window.veloom.loom2.savePlanEdit(p.targetProjectId, p.action.actionId, spec);
    savedRevision.current = saved;
    const current = latestRef.current;
    if (current.action?.actionId === saved.actionId && current.planChangeKey === p.planChangeKey) {
      current.onClearPlanDirty();
    }
    await p.onRefresh();
  };

  const userSave = useDebouncedAutoSave({
    dirty: params.userEditDirty,
    changeKey: JSON.stringify([params.action?.actionId, params.editTitle, params.editDomain, params.editDueDate, params.editNotes]),
    enabled: Boolean(params.action && params.isUserEditableTodo && !params.isClosed),
    autoEnabled: Boolean(params.editTitle.trim()),
    delayMs: 650,
    scope: "todo",
    onSave: persistUserTodo,
    onError: (err) => latestRef.current.onError(err instanceof Error ? err.message : String(err)),
  });

  const draftSave = useDebouncedAutoSave({
    dirty: params.draftDirty || params.senderChanged,
    changeKey: JSON.stringify([params.action?.actionId, params.draftBuffer, params.mailAccountId]),
    enabled: Boolean(
      params.action &&
        params.isDraftAction &&
        !params.isClosed &&
        params.action.status !== "issued" &&
        params.action.status !== "unknown" &&
        (!params.isMailDraft || Boolean(params.mailAccountId))
    ),
    delayMs: 700,
    scope: "todo",
    onSave: persistDraft,
    onError: (err) => latestRef.current.onError(err instanceof Error ? err.message : String(err)),
  });

  const planSave = useDebouncedAutoSave({
    dirty: params.planDirty,
    changeKey: `${params.action?.actionId ?? ""}|${params.planChangeKey}`,
    enabled: Boolean(params.action && params.isPlanAction && !params.isClosed),
    delayMs: 700,
    scope: "todo",
    onSave: persistPlan,
    onError: (err) => latestRef.current.onError(err instanceof Error ? err.message : String(err)),
  });

  return {
    savingUserTodo: userSave.saving,
    savingDraft: draftSave.saving,
    savingPlan: planSave.saving,
    flushUserTodo: userSave.flushNow,
    flushDraft: draftSave.flushNow,
    flushPlan: planSave.flushNow,
    flushCurrent: async () => (await Promise.all([userSave.flushNow(), draftSave.flushNow(), planSave.flushNow()])).every(Boolean),
    savedRevision,
  };
}
