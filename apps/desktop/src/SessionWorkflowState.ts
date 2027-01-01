import { randomUUID } from "node:crypto";
import type {
  ActionCardItem,
  PlanReviewDecisionInput,
  SessionDeliverableItem,
  SessionStatusInfo,
  SessionTodoItem,
  SessionWorkflowSnapshot,
  UserQuestionSubmitInput,
} from "@veloom/shared/Types.js";
import {
  type AskUserInput,
  type AskUserOutcome,
  buildStaleTodoReminder,
  cloneWorkflowSnapshot,
  computeWorkflowStatus,
  createSessionWorkflowRecord,
  formatLateQuestionAnswer,
  hasOpenTodos,
  MAX_ACTION_CARDS_PER_SESSION,
  MAX_PRESENTED_FILES_PER_SESSION,
  type PlanReviewOutcome,
  type PlanReviewWaiter,
  type QuestionWaiter,
  type SessionWorkflowDeps,
  type SessionWorkflowRecord,
  STALE_TODO_REMINDER_STEPS,
  TIMED_QUESTION_PENDING_MESSAGE,
} from "./SessionWorkflowHelpers.js";

export {
  type AskUserInput,
  type AskUserOutcome,
  buildStaleTodoReminder,
  DEFAULT_ASK_TIMEOUT_SEC,
  formatLateQuestionAnswer,
  MAX_ASK_TIMEOUT_SEC,
  MIN_ASK_TIMEOUT_SEC,
  normalizeAcpPlanEntriesToTodos,
  type PlanReviewOutcome,
  parseMarkdownChecklistToTodos,
  type SessionWorkflowDeps,
  STALE_TODO_REMINDER_STEPS,
  TIMED_QUESTION_PENDING_MESSAGE,
} from "./SessionWorkflowHelpers.js";

export const MAX_SESSION_WORKFLOW_RECORDS = 500;

export class SessionWorkflowManager {
  private readonly sessions = new Map<string, SessionWorkflowRecord>();
  private readonly staleStepsThreshold: number;
  private readonly now: () => number;
  private readonly maxSessions: number;

  constructor(private readonly deps: SessionWorkflowDeps & { maxSessions?: number }) {
    this.staleStepsThreshold = deps.staleTodoReminderSteps ?? STALE_TODO_REMINDER_STEPS;
    this.now = deps.now ?? (() => Date.now());
    this.maxSessions = Math.max(16, Math.floor(deps.maxSessions ?? MAX_SESSION_WORKFLOW_RECORDS));
  }

  private isIdleRecord(rec: SessionWorkflowRecord): boolean {
    return (
      !rec.running &&
      !rec.questionWaiter &&
      !rec.planReviewWaiter &&
      !rec.pendingQuestion &&
      !rec.pendingPlanReview &&
      rec.pendingApprovalIds.size === 0
    );
  }

  private evictIdleIfNeeded(): void {
    if (this.sessions.size < this.maxSessions) return;
    for (const [id, entry] of this.sessions) {
      if (this.sessions.size < this.maxSessions) break;
      if (this.isIdleRecord(entry)) {
        this.sessions.delete(id);
      }
    }
  }

  private getOrCreate(sessionId: string): SessionWorkflowRecord {
    let rec = this.sessions.get(sessionId);
    if (!rec) {
      this.evictIdleIfNeeded();
      rec = createSessionWorkflowRecord(this.now());
      const question = this.deps.getReplicationQuestion?.(sessionId);
      if (question) {
        rec.pendingQuestion = question;
        rec.replicationQuestionId = question.id;
      }
      this.sessions.set(sessionId, rec);
    } else {
      // Refresh LRU insertion order on access.
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, rec);
    }
    return rec;
  }

  // Rebind the card when a goal is suspended, restored, paused or cleared.
  syncReplicationQuestion(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    const question = this.deps.getReplicationQuestion?.(sessionId);
    if (!rec.replicationQuestionId && !question) return;
    if (rec.replicationQuestionId === question?.id && rec.pendingQuestion === question) return;
    if (rec.questionWaiter && rec.questionWaiter.requestId !== question?.id) {
      this.clearQuestionWaiter(rec, { kind: "skipped", questionId: rec.questionWaiter.requestId });
    }
    rec.pendingQuestion = question ?? null;
    rec.replicationQuestionId = question?.id;
    this.emitWorkflow(sessionId, true);
  }

  private emitWorkflow(sessionId: string, emitStatuses = false): SessionWorkflowSnapshot {
    const rec = this.getOrCreate(sessionId);
    const prevKey = rec.lastStatusKey;
    const status = computeWorkflowStatus(sessionId, rec, this.now);
    const snapshot = cloneWorkflowSnapshot(sessionId, this.getPlanMode(sessionId), rec, status);
    this.deps.onWorkflowUpdated?.(snapshot);
    if (emitStatuses || rec.lastStatusKey !== prevKey) {
      this.deps.onSessionStatusesUpdated?.(this.listStatuses());
    }
    return snapshot;
  }

  private clearQuestionWaiter(rec: SessionWorkflowRecord, outcome: AskUserOutcome): void {
    const w = rec.questionWaiter;
    if (!w) return;
    rec.questionWaiter = null;
    if (w.timer) clearTimeout(w.timer);
    w.cleanupAbort?.();
    w.resolve(outcome);
  }

  private clearPlanWaiter(rec: SessionWorkflowRecord, outcome: PlanReviewOutcome): void {
    const w = rec.planReviewWaiter;
    if (!w) return;
    rec.planReviewWaiter = null;
    w.cleanupAbort?.();
    w.resolve(outcome);
  }

  private attachAbort(signal: AbortSignal | undefined, onAbort: () => void): (() => void) | undefined {
    if (!signal) return undefined;
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  }

  getPlanMode(sessionId: string): boolean {
    try {
      return Boolean(this.deps.getPlanMode(sessionId));
    } catch {
      return false;
    }
  }

  setPlanMode(sessionId: string, enabled: boolean): SessionWorkflowSnapshot {
    this.deps.setPlanMode(sessionId, enabled);
    return this.emitWorkflow(sessionId, false);
  }

  getSnapshot(sessionId: string): SessionWorkflowSnapshot {
    const rec = this.getOrCreate(sessionId);
    const status = computeWorkflowStatus(sessionId, rec, this.now);
    return cloneWorkflowSnapshot(sessionId, this.getPlanMode(sessionId), rec, status);
  }

  getStatus(sessionId: string): SessionStatusInfo {
    return computeWorkflowStatus(sessionId, this.sessions.get(sessionId), this.now);
  }

  listStatuses(): Record<string, SessionStatusInfo> {
    const result: Record<string, SessionStatusInfo> = {};
    for (const [sessionId, rec] of this.sessions) {
      result[sessionId] = computeWorkflowStatus(sessionId, rec, this.now);
    }
    return result;
  }

  markSessionSeen(sessionId: string): SessionStatusInfo {
    const rec = this.getOrCreate(sessionId);
    const changed = rec.unreadDone;
    rec.unreadDone = false;
    const status = computeWorkflowStatus(sessionId, rec, this.now);
    if (changed) this.emitWorkflow(sessionId, true);
    return status;
  }

  setTodos(sessionId: string, todos: SessionTodoItem[]): SessionWorkflowSnapshot {
    const rec = this.getOrCreate(sessionId);
    rec.todoRunId = this.deps.replicationRunId?.(sessionId);
    rec.todos = todos.map((item) => ({ ...item }));
    rec.stepsSinceTodoUpdate = 0;
    return this.emitWorkflow(sessionId, false);
  }

  recordWorkflowStep(sessionId: string): string | null {
    const rec = this.sessions.get(sessionId);
    if (!rec || !hasOpenTodos(rec.todos)) return null;
    rec.stepsSinceTodoUpdate += 1;
    if (rec.stepsSinceTodoUpdate >= this.staleStepsThreshold) {
      rec.stepsSinceTodoUpdate = 0;
      return buildStaleTodoReminder(rec.todos);
    }
    return null;
  }

  getStepsSinceTodoUpdate(sessionId: string): number {
    return this.sessions.get(sessionId)?.stepsSinceTodoUpdate ?? 0;
  }

  onTurnStarted(sessionId: string, opts?: { clearCompletedTodos?: boolean }): void {
    const rec = this.getOrCreate(sessionId);
    if (opts?.clearCompletedTodos !== false && rec.todos.length > 0) {
      rec.todos = hasOpenTodos(rec.todos) ? rec.todos.filter((item) => item.status !== "completed") : [];
      rec.stepsSinceTodoUpdate = 0;
    }
    rec.running = true;
    rec.lastOutcome = null;
    rec.errorLabel = undefined;
    rec.unreadDone = false;
    this.emitWorkflow(sessionId, true);
  }

  onTurnFinished(
    sessionId: string,
    outcome: "completed" | "cancelled" | "error",
    errorMessage?: string
  ): void {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    rec.running = false;
    if (outcome === "cancelled" || outcome === "error") {
      if (rec.questionWaiter) {
        const qId = rec.questionWaiter.requestId;
        this.clearQuestionWaiter(rec, { kind: "skipped", questionId: qId });
      }
      rec.pendingQuestion = this.deps.getReplicationQuestion?.(sessionId) ?? null;
      if (rec.planReviewWaiter) {
        this.clearPlanWaiter(rec, { action: "dismiss" });
      }
      rec.pendingPlanReview = null;
      rec.lastOutcome = outcome;
      rec.errorLabel = outcome === "error" ? errorMessage?.trim().slice(0, 140) || undefined : undefined;
    } else {
      rec.lastOutcome = "completed";
      rec.unreadDone = true;
    }
    this.emitWorkflow(sessionId, true);
  }

  setApprovalPending(sessionId: string, requestId: string, label?: string): void {
    const rec = this.getOrCreate(sessionId);
    rec.pendingApprovalIds.set(requestId, label?.trim() || undefined);
    this.emitWorkflow(sessionId, true);
  }

  clearApprovalPending(sessionId: string, requestId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec || !rec.pendingApprovalIds.delete(requestId)) return;
    this.emitWorkflow(sessionId, true);
  }

  clearAllApprovals(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.pendingApprovalIds.size === 0) return;
    rec.pendingApprovalIds.clear();
    this.emitWorkflow(sessionId, true);
  }

  askUser(sessionId: string, input: AskUserInput, signal?: AbortSignal): Promise<AskUserOutcome> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Operation cancelled")
      );
    }
    const rec = this.getOrCreate(sessionId);
    if (rec.questionWaiter) {
      this.clearQuestionWaiter(rec, { kind: "skipped", questionId: rec.questionWaiter.requestId });
    }
    const previous = this.deps.getReplicationQuestion?.(sessionId);
    const same =
      previous?.question === input.question &&
      JSON.stringify(previous.options) === JSON.stringify(input.options) &&
      previous.multiSelect === Boolean(input.multiSelect) &&
      previous.allowCustom === (input.allowCustom !== false);
    const requestId = same ? previous.id : `q-${randomUUID()}`;
    rec.pendingQuestion = {
      id: requestId,
      sessionId,
      question: input.question,
      ...(input.header ? { header: input.header } : {}),
      ...(input.options?.length ? { options: input.options.map((opt) => ({ ...opt })) } : {}),
      multiSelect: Boolean(input.multiSelect),
      allowCustom: input.allowCustom !== false,
      mode: input.mode,
      ...(input.mode === "timed" && input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      timedOut: false,
      createdAt: this.now(),
      intent: "question",
    };

    this.deps.saveReplicationQuestion?.(sessionId, rec.pendingQuestion);
    rec.replicationQuestionId = this.deps.getReplicationQuestion?.(sessionId)?.id;
    return new Promise<AskUserOutcome>((resolve, reject) => {
      const waiter: QuestionWaiter = { requestId, resolve, timer: null };
      waiter.cleanupAbort = this.attachAbort(signal, () => {
        if (rec.questionWaiter !== waiter) return;
        rec.questionWaiter = null;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (rec.pendingQuestion?.id === requestId)
          rec.pendingQuestion = this.deps.getReplicationQuestion?.(sessionId) ?? null;
        this.emitWorkflow(sessionId, true);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Operation cancelled"));
      });
      if (input.mode === "timed" && input.timeoutMs !== undefined && input.timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (rec.questionWaiter !== waiter) return;
          rec.questionWaiter = null;
          waiter.timer = null;
          waiter.cleanupAbort?.();
          if (rec.pendingQuestion?.id === requestId) {
            rec.pendingQuestion = { ...rec.pendingQuestion, timedOut: true };
            if (rec.replicationQuestionId === requestId)
              this.deps.saveReplicationQuestion?.(sessionId, rec.pendingQuestion);
          }
          this.emitWorkflow(sessionId, false);
          resolve({ kind: "pending", questionId: requestId, message: TIMED_QUESTION_PENDING_MESSAGE });
        }, input.timeoutMs);
        waiter.timer.unref?.();
      }
      rec.questionWaiter = waiter;
      this.emitWorkflow(sessionId, true);
    });
  }

  hasBlockingQuestion(sessionId: string) {
    return Boolean(this.sessions.get(sessionId)?.questionWaiter);
  }

  // A free-form steer must reach the model before the user answers the card.
  // Reuse late-answer delivery without treating the steer as an answer or timeout.
  yieldQuestionForSteer(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec?.questionWaiter || !rec.pendingQuestion) return;
    this.clearQuestionWaiter(rec, {
      kind: "pending",
      questionId: rec.pendingQuestion.id,
      message:
        "User interjected. Address the new message. Leave the existing question pending unless resolved.",
    });
  }

  retireDeferredQuestion(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec?.pendingQuestion || rec.questionWaiter || rec.pendingQuestion.timedOut) return;
    rec.pendingQuestion = null;
    this.emitWorkflow(sessionId, true);
  }

  answerQuestion(
    sessionId: string,
    input: UserQuestionSubmitInput,
    deliverLateAnswer = this.deps.deliverLateAnswer
  ): {
    ok: boolean;
    deliveredMode?: "direct" | "steer" | "followup" | "skipped";
    snapshot: SessionWorkflowSnapshot;
    error?: string;
  } {
    const rec = this.getOrCreate(sessionId);
    const pending = rec.pendingQuestion;
    if (!pending) return { ok: false, snapshot: this.getSnapshot(sessionId), error: "当前没有待回答的问题" };
    if (input.requestId && input.requestId !== pending.id) {
      return { ok: false, snapshot: this.getSnapshot(sessionId), error: "问题已更新或已失效" };
    }
    const selectedOptions = (input.selectedOptions ?? []).map((s) => s.trim()).filter(Boolean);
    const customText = input.customText?.trim() || undefined;
    const isSkipped =
      Boolean(input.skipped || input.cancelled) || (selectedOptions.length === 0 && !customText);
    const hasWaiter = rec.questionWaiter?.requestId === pending.id;
    rec.pendingQuestion = null;
    const skippedReplication = rec.replicationQuestionId === pending.id && input.skipped && !input.cancelled;
    const answerText = skippedReplication ? "已跳过这个问题，未选择任何选项。" : customText;
    if (rec.replicationQuestionId === pending.id) {
      rec.replicationQuestionId = undefined;
      this.deps.saveReplicationQuestion?.(
        sessionId,
        undefined,
        isSkipped && !skippedReplication
          ? undefined
          : formatLateQuestionAnswer(pending, skippedReplication ? [] : selectedOptions, answerText)
      );
    }

    if (hasWaiter) {
      this.clearQuestionWaiter(
        rec,
        isSkipped
          ? { kind: "skipped", questionId: pending.id }
          : {
              kind: "answered",
              questionId: pending.id,
              selectedOptions,
              ...(customText ? { customText } : {}),
            }
      );
      return {
        ok: true,
        deliveredMode: isSkipped ? "skipped" : "direct",
        snapshot: this.emitWorkflow(sessionId, true),
      };
    }

    const snapshot = this.emitWorkflow(sessionId, true);
    if (isSkipped && !skippedReplication) return { ok: true, deliveredMode: "skipped", snapshot };
    const mode: "steer" | "followup" = this.deps.isTurnActive(sessionId) ? "steer" : "followup";
    deliverLateAnswer(
      sessionId,
      mode,
      formatLateQuestionAnswer(pending, skippedReplication ? [] : selectedOptions, answerText)
    );
    return { ok: true, deliveredMode: mode, snapshot };
  }

  requestPlanReview(
    sessionId: string,
    input: { planMarkdown: string; summary?: string },
    signal?: AbortSignal
  ): Promise<PlanReviewOutcome> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Operation cancelled")
      );
    }
    const rec = this.getOrCreate(sessionId);
    if (rec.planReviewWaiter) this.clearPlanWaiter(rec, { action: "dismiss" });
    const reviewId = `plan-${randomUUID()}`;
    rec.pendingPlanReview = {
      id: reviewId,
      sessionId,
      planMarkdown: input.planMarkdown,
      ...(input.summary ? { summary: input.summary } : {}),
      createdAt: this.now(),
      status: "pending",
    };

    return new Promise<PlanReviewOutcome>((resolve, reject) => {
      const waiter: PlanReviewWaiter = { reviewId, resolve };
      waiter.cleanupAbort = this.attachAbort(signal, () => {
        if (rec.planReviewWaiter !== waiter) return;
        rec.planReviewWaiter = null;
        if (rec.pendingPlanReview?.id === reviewId) rec.pendingPlanReview = null;
        this.emitWorkflow(sessionId, true);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Operation cancelled"));
      });
      rec.planReviewWaiter = waiter;
      this.emitWorkflow(sessionId, true);
    });
  }

  resolvePlanReview(
    sessionId: string,
    decision: PlanReviewDecisionInput
  ): { ok: boolean; planMode: boolean; snapshot: SessionWorkflowSnapshot; error?: string } {
    const rec = this.getOrCreate(sessionId);
    const pending = rec.pendingPlanReview;
    if (!pending) {
      return {
        ok: false,
        planMode: this.getPlanMode(sessionId),
        snapshot: this.getSnapshot(sessionId),
        error: "当前没有待审批的计划",
      };
    }
    if (decision.reviewId && decision.reviewId !== pending.id) {
      return {
        ok: false,
        planMode: this.getPlanMode(sessionId),
        snapshot: this.getSnapshot(sessionId),
        error: "计划审批请求已过期",
      };
    }
    rec.pendingPlanReview = null;
    if (decision.action === "approve") {
      this.deps.setPlanMode(sessionId, false);
      this.clearPlanWaiter(rec, { action: "approve" });
    } else if (decision.action === "revise") {
      this.clearPlanWaiter(rec, { action: "revise", feedback: decision.feedback?.trim() ?? "" });
    } else {
      this.clearPlanWaiter(rec, { action: "dismiss" });
    }
    const snapshot = this.emitWorkflow(sessionId, true);
    return { ok: true, planMode: snapshot.planMode, snapshot };
  }

  addActionCard(
    sessionId: string,
    card: Omit<ActionCardItem, "id" | "sessionId" | "status" | "createdAt"> & { id?: string }
  ): ActionCardItem {
    const rec = this.getOrCreate(sessionId);
    const item: ActionCardItem = {
      id: card.id?.trim() || `card-${randomUUID()}`,
      sessionId,
      kind: card.kind,
      title: card.title,
      ...(card.summary ? { summary: card.summary } : {}),
      status: "pending",
      createdAt: this.now(),
      actions: card.actions.map((a) => ({ ...a, ...(a.payload ? { payload: { ...a.payload } } : {}) })),
      ...(card.metadata ? { metadata: { ...card.metadata } } : {}),
    };
    rec.actionCards.push(item);
    if (rec.actionCards.length > MAX_ACTION_CARDS_PER_SESSION) {
      rec.actionCards = rec.actionCards.slice(-MAX_ACTION_CARDS_PER_SESSION);
    }
    this.emitWorkflow(sessionId, false);
    return item;
  }

  resolveActionCard(
    sessionId: string,
    cardId: string,
    resolution: { status: "applied" | "dismissed"; actionId?: string }
  ): { ok: boolean; card?: ActionCardItem; snapshot: SessionWorkflowSnapshot; error?: string } {
    const rec = this.getOrCreate(sessionId);
    const idx = rec.actionCards.findIndex((card) => card.id === cardId);
    if (idx === -1) return { ok: false, snapshot: this.getSnapshot(sessionId), error: "操作卡片不存在" };
    const updated: ActionCardItem = {
      ...rec.actionCards[idx]!,
      status: resolution.status,
      ...(resolution.actionId
        ? { metadata: { ...(rec.actionCards[idx]!.metadata ?? {}), resolvedActionId: resolution.actionId } }
        : {}),
    };
    rec.actionCards[idx] = updated;
    return { ok: true, card: updated, snapshot: this.emitWorkflow(sessionId, false) };
  }

  replicationDeliveries(sessionId: string, runId: string) {
    return (
      this.sessions
        .get(sessionId)
        ?.presentedFiles.filter((f) => f.runId === runId)
        .map((f) => f.relativePath) ?? []
    );
  }

  retireReplicationTodos(sessionId: string, runId: string) {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.todoRunId !== runId) return;
    rec.todoRunId = undefined;
    rec.todos = [];
    rec.stepsSinceTodoUpdate = 0;
    this.emitWorkflow(sessionId, false);
  }

  addPresentedFiles(sessionId: string, files: readonly SessionDeliverableItem[]): SessionDeliverableItem[] {
    const rec = this.getOrCreate(sessionId);
    const runId = this.deps.replicationRunId?.(sessionId);
    for (const file of files) {
      const item = runId ? { ...file, runId } : { ...file };
      const idx = rec.presentedFiles.findIndex((item) => item.path === file.path);
      if (idx !== -1) rec.presentedFiles[idx] = item;
      else rec.presentedFiles.push(item);
    }
    if (rec.presentedFiles.length > MAX_PRESENTED_FILES_PER_SESSION) {
      rec.presentedFiles = rec.presentedFiles.slice(-MAX_PRESENTED_FILES_PER_SESSION);
    }
    this.emitWorkflow(sessionId, false);
    return rec.presentedFiles.map((item) => ({ ...item }));
  }

  disposeSession(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    if (rec.questionWaiter) {
      this.clearQuestionWaiter(rec, { kind: "skipped", questionId: rec.questionWaiter.requestId });
    }
    if (rec.planReviewWaiter) {
      this.clearPlanWaiter(rec, { action: "dismiss" });
    }
    rec.pendingQuestion = null;
    rec.pendingPlanReview = null;
    this.sessions.delete(sessionId);
    this.deps.onSessionStatusesUpdated?.(this.listStatuses());
  }

  disposeAll(): void {
    const hadAny = this.sessions.size > 0;
    for (const rec of this.sessions.values()) {
      if (rec.questionWaiter) {
        this.clearQuestionWaiter(rec, { kind: "skipped", questionId: rec.questionWaiter.requestId });
      }
      if (rec.planReviewWaiter) {
        this.clearPlanWaiter(rec, { action: "dismiss" });
      }
      rec.pendingQuestion = null;
      rec.pendingPlanReview = null;
    }
    this.sessions.clear();
    if (hadAny) {
      this.deps.onSessionStatusesUpdated?.({});
    }
  }
}
