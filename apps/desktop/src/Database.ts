import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import type {
  ConversationOrganization,
  MessageRecord,
  ModelRetryTarget,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ScheduledLoomTarget,
  ScheduledRunRetry,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionBranchLink,
  SessionRecord,
  SessionRunningState,
  TimelineBlock,
  ToolCallItem,
  UsageEventInput,
} from "@veloom/shared/Types.js";
import type { HistoryScope } from "./ConversationHistory.js";
import {
  addMessageRow,
  getMessageAttachmentsForPromptRow,
  listMatterChatOptionsRows,
  listMatterChatRows,
  listMessagesRows,
  type MessageInput,
  type MessageSearchHit,
  markMessageBlocksRow,
  replaceSessionMessagesWithCompactionRows,
  replaceTurnFromRows,
  type SearchMessagesOptions,
  searchMessagesRows,
} from "./DatabaseMessages.js";
import { migrateDatabase } from "./DatabaseMigrations.js";
import {
  createGroupRow,
  getOrganizationRow,
  getProjectRow,
  hideProjectRow,
  listProjectsRows,
  removeGroupRow,
  renameGroupRow,
  updateOrganizationRow,
  upsertProjectRow,
} from "./DatabaseProjectsOrg.js";
import {
  createTaskRun as createTaskRunRow,
  deleteScheduledTask as deleteScheduledTaskRow,
  disableProjectScheduledTasks as disableProjectScheduledTasksRow,
  finishTaskRun as finishTaskRunRow,
  getScheduledTask as getScheduledTaskRow,
  getTaskRun as getTaskRunRow,
  grantScheduledRead as grantScheduledReadRow,
  hasScheduledReadGrant as hasScheduledReadGrantRow,
  listAllEnabledScheduledTasks as listAllEnabledScheduledTasksRows,
  listProjectTaskRuns as listProjectTaskRunsRows,
  listScheduledTasks as listScheduledTasksRows,
  listTaskRuns as listTaskRunsRows,
  recoverInterruptedTaskRuns as recoverInterruptedTaskRunsRows,
  toggleScheduledTask as toggleScheduledTaskRow,
  upsertScheduledTask as upsertScheduledTaskRow,
} from "./DatabaseScheduledTasks.js";
import { type FtsState, pruneOldScheduledTaskRuns, verifyDatabaseIntegrity } from "./DatabaseSchema.js";
import { forkSessionForModelRetryRow, listChildBranchesRows } from "./DatabaseSessionBranches.js";
import {
  clearSessionRunningStateRow,
  getSessionActiveGoalRow,
  getSessionPlanModeRow,
  getSessionRunningStateRow,
  type InterruptedSessionRow,
  listInterruptedSessionRows,
  setSessionActiveGoalRow,
  setSessionPlanModeRow,
  setSessionRunningStateRow,
  updateMessageToolStateRow,
} from "./DatabaseSessionRuntime.js";
import {
  applyScopedCompactionRow,
  cloneSessionSnapshotRow,
  createOrReuseEmptySessionRow,
  createSessionRow,
  deleteSessionRow,
  forkSessionFromMessageRow,
  getHistoryScopeRow,
  getSessionRow,
  inheritHistoryScopeRow,
  listSessionsRows,
  moveSessionToGroupRow,
  pruneDuplicateEmptySessionsRows,
  renameSessionRow,
  reorderSessionsRows,
  saveHistoryScopeRow,
  searchSessionTitlesRows,
  setSessionArchivedRow,
  setSessionPinnedRow,
  updateSessionAcpIdRow,
  updateSessionConfigRow,
  updateSessionTitleIfDefaultRow,
} from "./DatabaseSessions.js";
import {
  recordUsageEvent as insertUsageEvent,
  listSessionUsageRows,
  queryUsage,
  type SessionUsageEventRow,
} from "./DatabaseUsage.js";
import { ensureIncrementalAutoVacuum } from "./StorageHygiene.js";
import { type ActionReceipt, surfaceRecord } from "./SurfaceStorage.js";
import { veloomLogger } from "./VeloomLogger.js";

export type { MessageInput, MessageSearchHit, SearchMessagesOptions } from "./DatabaseMessages.js";
export { quarantineCorruptedDatabase, verifyDatabaseIntegrity } from "./DatabaseSchema.js";
export type { InterruptedSessionRow } from "./DatabaseSessionRuntime.js";

export class VeloomDatabase {
  private readonly db: DatabaseSync;
  private readonly fts: FtsState;
  private readonly dataDir: string | null;

  constructor(dbPath: string) {
    this.dataDir = dbPath !== ":memory:" ? dirname(dbPath) : null;
    if (this.dataDir) {
      mkdirSync(this.dataDir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA journal_size_limit = 67108864;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      if (dbPath !== ":memory:") {
        const check = verifyDatabaseIntegrity(this.db);
        if (!check.ok) {
          veloomLogger.error("db-integrity", "主数据库完整性自检失败", { dbPath, detail: check.detail });
          throw new Error(`本地数据库完整性校验失败（${check.detail}），请先使用备份恢复或隔离损坏库`);
        }
      }
      this.fts = migrateDatabase(this.db, dbPath);
      if (dbPath !== ":memory:") {
        ensureIncrementalAutoVacuum(this.db, { maxPages: 8192, minFreelistPages: 128 });
      }
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore secondary close error
      }
      throw err;
    }
  }

  listProjects(options: { includeHidden?: boolean } = {}): ProjectRecord[] {
    return listProjectsRows(this.db, options);
  }

  upsertProject(name: string, folderPath: string): ProjectRecord {
    return upsertProjectRow(this.db, name, folderPath);
  }

  getProject(projectId: string, options: { includeHidden?: boolean } = {}): ProjectRecord | null {
    return getProjectRow(this.db, projectId, options);
  }

  hideProject(projectId: string): void {
    hideProjectRow(this.db, projectId);
  }

  listSessions(projectId: string, query?: string): SessionRecord[] {
    return listSessionsRows(this.db, projectId, query, this.fts);
  }

  searchSessionTitles(projectId: string, query: string, seen: readonly string[] = []) {
    return searchSessionTitlesRows(this.db, projectId, query, seen);
  }

  getSession(sessionId: string): SessionRecord | null {
    return getSessionRow(this.db, sessionId);
  }

  createSession(projectId: string, providerId: ProviderId, title = "新对话"): SessionRecord {
    return createSessionRow(this.db, projectId, providerId, title);
  }

  pruneDuplicateEmptySessions(projectId: string, excludeIds?: ReadonlySet<string>): number {
    return pruneDuplicateEmptySessionsRows(this.db, projectId, excludeIds);
  }

  createOrReuseEmptySession(
    projectId: string,
    providerId: ProviderId,
    excludeIds?: ReadonlySet<string>
  ): SessionRecord {
    return createOrReuseEmptySessionRow(this.db, projectId, providerId, excludeIds);
  }

  renameSession(sessionId: string, title: string): SessionRecord {
    return renameSessionRow(this.db, sessionId, title);
  }

  setSessionPinned(sessionId: string, pinned: boolean): SessionRecord {
    return setSessionPinnedRow(this.db, sessionId, pinned);
  }

  setSessionArchived(sessionId: string, archived: boolean): SessionRecord {
    return setSessionArchivedRow(this.db, sessionId, archived);
  }

  moveSessionToGroup(sessionId: string, groupId: string | null): SessionRecord {
    return moveSessionToGroupRow(this.db, sessionId, groupId);
  }

  reorderSessions(projectId: string, sourceSessionId: string, targetSessionId: string): SessionRecord[] {
    return reorderSessionsRows(this.db, projectId, sourceSessionId, targetSessionId);
  }

  getOrganization(projectId: string): ConversationOrganization {
    return getOrganizationRow(this.db, projectId);
  }

  updateOrganization(
    projectId: string,
    patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
  ): ConversationOrganization {
    return updateOrganizationRow(this.db, projectId, patch);
  }

  createGroup(projectId: string, name: string): ConversationOrganization {
    return createGroupRow(this.db, projectId, name);
  }

  renameGroup(projectId: string, groupId: string, name: string): ConversationOrganization {
    return renameGroupRow(this.db, projectId, groupId, name);
  }

  removeGroup(projectId: string, groupId: string): ConversationOrganization {
    return removeGroupRow(this.db, projectId, groupId);
  }

  surface(
    request: SurfaceRequest,
    receipt?: ActionReceipt,
    options?: { outboundBlocked?: boolean; canShare?: boolean }
  ) {
    return surfaceRecord(this.db, request, "chat", receipt, options);
  }

  updateSessionConfig(
    sessionId: string,
    patch: {
      providerId?: ProviderId;
      modelId?: string | null;
      thoughtLevel?: string | null;
      modeId?: string | null;
      loomReferenceEnabled?: boolean;
      linkedActionId?: string | null;
      resetAcp?: boolean;
    }
  ): SessionRecord {
    return updateSessionConfigRow(this.db, sessionId, patch);
  }

  updateSessionAcpId(sessionId: string, acpSessionId: string): void {
    updateSessionAcpIdRow(this.db, sessionId, acpSessionId);
  }

  updateSessionTitleIfDefault(sessionId: string, text: string): SessionRecord | null {
    return updateSessionTitleIfDefaultRow(this.db, sessionId, text);
  }

  deleteSession(sessionId: string): void {
    deleteSessionRow(this.db, this.fts, sessionId);
  }

  forkSessionFromMessage(sessionId: string, messageId: string): SessionRecord {
    return forkSessionFromMessageRow(this.db, this.fts, sessionId, messageId);
  }

  listChildBranches(parentSessionId: string): SessionBranchLink[] {
    return listChildBranchesRows(this.db, parentSessionId);
  }

  forkSessionForModelRetry(params: {
    sessionId: string;
    messageId: string;
    target: ModelRetryTarget;
    targetLabel: string;
  }): {
    session: SessionRecord;
    anchorUserMessageId: string;
    originalUserMessageId: string;
    copiedCount: number;
  } {
    return forkSessionForModelRetryRow(
      this.db,
      this.fts,
      {
        getSession: (id) => this.getSession(id),
        listMessages: (id) => this.listMessages(id),
        inheritScope: (sourceId, childId, prefix, source) =>
          inheritHistoryScopeRow(this.db, sourceId, childId, prefix, source),
      },
      params
    );
  }

  getSessionPlanMode(sessionId: string): boolean {
    return getSessionPlanModeRow(this.db, sessionId);
  }

  setSessionPlanMode(sessionId: string, enabled: boolean): void {
    setSessionPlanModeRow(this.db, sessionId, enabled);
  }

  getSessionRunningState(sessionId: string): SessionRunningState | null {
    return getSessionRunningStateRow(this.db, sessionId);
  }

  setSessionRunningState(sessionId: string, state: SessionRunningState): void {
    setSessionRunningStateRow(this.db, sessionId, state);
  }

  clearSessionRunningState(sessionId: string): void {
    clearSessionRunningStateRow(this.db, sessionId);
  }

  getSessionActiveGoal(sessionId: string): Record<string, unknown> | null {
    return getSessionActiveGoalRow(this.db, sessionId);
  }

  setSessionActiveGoal(sessionId: string, goal: Record<string, unknown> | null): void {
    setSessionActiveGoalRow(this.db, sessionId, goal);
  }

  listInterruptedSessions(): InterruptedSessionRow[] {
    return listInterruptedSessionRows(this.db);
  }

  updateMessageToolState(
    messageId: string,
    toolCalls: readonly ToolCallItem[],
    blocks: readonly TimelineBlock[]
  ): void {
    updateMessageToolStateRow(this.db, messageId, toolCalls, blocks);
  }

  getMessageAttachmentsForPrompt(message: Pick<MessageRecord, "id" | "attachments">): PromptAttachment[] {
    return getMessageAttachmentsForPromptRow(this.db, message, this.dataDir);
  }

  matterChatOptions() {
    return listMatterChatOptionsRows(this.db);
  }

  matterChatRows(sessionId: string, after: string, until: string, skip: number) {
    return listMatterChatRows(this.db, sessionId, after, until, skip);
  }

  historyScope(id: string): HistoryScope | null {
    return getHistoryScopeRow(this.db, id);
  }

  saveHistoryScope(id: string, scope: HistoryScope) {
    saveHistoryScopeRow(this.db, id, scope);
  }

  applyScopedCompaction(
    sessionId: string,
    nextScope: HistoryScope,
    summaryContent: string,
    afterCreatedAt?: string | null,
    beforeCreatedAt?: string | null
  ): { summaryMessage: MessageRecord } {
    return applyScopedCompactionRow(
      this.db,
      this.fts,
      sessionId,
      nextScope,
      summaryContent,
      afterCreatedAt,
      beforeCreatedAt
    );
  }

  listMessages(sessionId: string): MessageRecord[] {
    return listMessagesRows(this.db, sessionId);
  }

  replaceTurnFrom(params: {
    expectedIds: string[];
    fromIndex: number;
    expectedProviderId?: ProviderId;
    nextSessionConfig?: {
      providerId: ProviderId;
      modelId: string | null;
      thoughtLevel?: string | null;
      modeId?: string | null;
    };
    user: MessageInput;
    assistant: MessageInput;
    appendToExistingAnchor?: boolean;
    intermediate?: MessageInput[];
    onIntermediateSaved?: (messages: MessageRecord[]) => void;
    acpSessionId?: string;
    onBackupSessionCreated?: (backup: SessionRecord) => void;
    onUserMessageReplaced?: (oldId: string, newId: string) => void;
  }): MessageRecord {
    return replaceTurnFromRows(
      this.db,
      this.fts,
      {
        getSession: (id) => this.getSession(id),
        updateSessionAcpId: (id, acpId) => this.updateSessionAcpId(id, acpId),
        updateSessionConfig: (id, patch) => this.updateSessionConfig(id, patch),
        cloneBackupSession: (source, title, messages) =>
          cloneSessionSnapshotRow(this.db, this.fts, source, title, messages),
      },
      { ...params, dataDir: this.dataDir }
    );
  }

  markMessageBlocks(messageId: string, blocks: TimelineBlock[]): void {
    markMessageBlocksRow(this.db, messageId, blocks);
  }

  addMessage(params: MessageInput): MessageRecord {
    return addMessageRow(this.db, this.fts, params, this.dataDir);
  }

  searchMessages(
    query: string,
    preferredProjectId?: string | null,
    limit = 12,
    options?: SearchMessagesOptions
  ): MessageSearchHit[] {
    return searchMessagesRows(this.db, this.fts, query, preferredProjectId, limit, options);
  }

  replaceSessionMessagesWithCompaction(
    sessionId: string,
    summaryContent: string,
    keepRecentCount = 4,
    compactedMessageIds?: string[]
  ): { compactedCount: number; summaryMessage: MessageRecord } {
    return replaceSessionMessagesWithCompactionRows(
      this.db,
      this.fts,
      sessionId,
      summaryContent,
      keepRecentCount,
      compactedMessageIds
    );
  }

  listScheduledTasks(projectId: string): ScheduledTaskRecord[] {
    return listScheduledTasksRows(this.db, projectId);
  }

  listAllEnabledScheduledTasks(): ScheduledTaskRecord[] {
    return listAllEnabledScheduledTasksRows(this.db);
  }

  getTaskRun(runId: string): ScheduledTaskRunRecord | null {
    return getTaskRunRow(this.db, runId);
  }

  getScheduledTask(taskId: string): ScheduledTaskRecord | null {
    return getScheduledTaskRow(this.db, taskId);
  }

  upsertScheduledTask(
    input: ScheduledTaskInput,
    loom: ScheduledLoomTarget | null = null
  ): ScheduledTaskRecord {
    return upsertScheduledTaskRow(this.db, input, loom);
  }

  toggleScheduledTask(taskId: string, enabled: boolean): ScheduledTaskRecord {
    return toggleScheduledTaskRow(this.db, taskId, enabled);
  }

  disableProjectScheduledTasks(projectId: string): number {
    return disableProjectScheduledTasksRow(this.db, projectId);
  }

  hasScheduledReadGrant(taskId: string, toolKey: string): boolean {
    return hasScheduledReadGrantRow(this.db, taskId, toolKey);
  }

  grantScheduledRead(taskId: string, toolKey: string): void {
    grantScheduledReadRow(this.db, taskId, toolKey);
  }

  deleteScheduledTask(taskId: string): void {
    deleteScheduledTaskRow(this.db, taskId);
  }

  createTaskRun(
    task: ScheduledTaskRecord,
    scheduledAt: string | null,
    pendingUntil: string | null,
    retry?: ScheduledRunRetry
  ): ScheduledTaskRunRecord | null {
    return createTaskRunRow(this.db, task, scheduledAt, pendingUntil, retry);
  }

  checkpointScheduledReplication(run: ScheduledTaskRunRecord): void {
    if (!run.replication) return;
    this.db
      .prepare(
        "UPDATE scheduled_task_runs SET replication_json = ? WHERE id = ? AND task_id = ? AND status = 'running'"
      )
      .run(JSON.stringify(run.replication), run.id, run.taskId);
  }

  recoverInterruptedTaskRuns(): void {
    recoverInterruptedTaskRunsRows(this.db);
  }

  finishTaskRun(
    runId: string,
    taskId: string,
    patch: {
      status: Exclude<ScheduledTaskRunRecord["status"], "running">;
      summary: string;
      output: string;
      blocks?: TimelineBlock[];
      error?: string;
      collectionCursor?: string;
    }
  ): ScheduledTaskRunRecord | null {
    return finishTaskRunRow(this.db, runId, taskId, patch);
  }

  listTaskRuns(taskId: string, limit: number | "replication" = 20): ScheduledTaskRunRecord[] {
    return listTaskRunsRows(this.db, taskId, limit);
  }

  listProjectTaskRuns(projectId: string, limit = 40): Array<ScheduledTaskRunRecord & { taskName: string }> {
    return listProjectTaskRunsRows(this.db, projectId, limit);
  }

  recordUsageEvent(input: UsageEventInput, createdAtOverride?: string): string {
    return insertUsageEvent(this.db, input, createdAtOverride);
  }

  getUsageStats = queryUsage;

  listSessionUsageEvents(sessionId: string): SessionUsageEventRow[] {
    return listSessionUsageRows(this.db, sessionId);
  }

  pruneOldScheduledRuns(olderThanDays = 30): number {
    return pruneOldScheduledTaskRuns(this.db, olderThanDays);
  }

  getRawDatabase(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}
