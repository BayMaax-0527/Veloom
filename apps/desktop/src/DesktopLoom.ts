import { check, emptySelection, hash, requireItem } from "@veloom/context-loom/core/Contracts.js";
import { pairedTargets } from "@veloom/context-loom/core/ReadPlan.js";
import type { CoreBackup, SnapshotPort } from "@veloom/context-loom/core/SnapshotSchema.js";
import type { TaskOperation } from "@veloom/context-loom/core/TaskContract.js";
import { nextAlarm, nextWake } from "@veloom/context-loom/lite/LoomSchedule";
import type { CoreSelection, CoreState, LoomCoreBridge, RunTrigger } from "@veloom/shared/LoomCoreTypes.js";
import type { DeliveryBatch, DeliveryIssue, DeliverySelection } from "@veloom/shared/LoomDelivery.js";
import type { LiteRequest } from "@veloom/shared/LoomLite.js";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "@veloom/shared/LoomTypes.js";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { dialog } from "electron";
import { ActionDelivery } from "./ActionDelivery.js";
import { captureConnectorVersions } from "./ConnectorCapture.js";
import { type Access, findAccess, invalidateCoreAcpProviderCache, ReadSession } from "./CoreAccess.js";
import { closeCoreAcpPool } from "./CoreAcpModel.js";
import type { CaptureIndex } from "./CoreCaptures.js";
import { CoreContinuity } from "./CoreContinuity.js";
import { retainExportOrigin } from "./CoreExportOrigins.js";
import { allowClearedSource, removeSource } from "./CoreScope.js";
import {
  configureDesktopLoomScope,
  inspectDesktopLoomConnector,
  resolveDesktopLoomAccess,
} from "./DesktopLoomScopeOps.js";
import { LiteAssistant } from "./LiteAssistant.js";
import { recordDeliveryFeedback, recordSentMail, type SentMailReceipt } from "./LiteDeliveryFeedback.js";
import { type LiteStateClient, LiteStateHost } from "./LiteStateHost.js";
import { interruptTemporaryMail, nextTemporaryWake } from "./LiteTemporaryScope.js";
import { loomQuery } from "./LiteTools.js";
import { LoomRunQueue, resolveRunFocus } from "./LoomRunQueue.js";
import { type MainRuntime, notifyLoom2Updated, revokeExtensionConnections } from "./MainRuntime.js";
import { migrateQuickInbox } from "./QuickInboxMigration.js";
import { type ActionReceipt, surfaceRecord } from "./SurfaceStorage.js";
import { veloomLogger } from "./VeloomLogger.js";
import { isFatalWorkerFault, type WorkerHealthSnapshot, WorkerSupervisor } from "./WorkerSupervisor.js";

const HOST_STORAGE_FAULT_RE =
  /SQLITE_|file is not a database|not a database|database is not open|database has been closed|cannot operate on a closed database|I\/O error|disk full/i;

export class DesktopLoom implements LoomCoreBridge, SnapshotPort {
  private readonly captureIndex: CaptureIndex = new Map();
  private exportOrigins = new Set<string>();
  private connection?: LiteStateClient;
  private current?: ReadSession;
  private delivery?: ActionDelivery;
  private assistant?: LiteAssistant;
  private inspection?: AbortController;
  private readerIds = new Set<string>();
  private readonly inspectionGrants = new Map<string, number>();
  private readonly continuity: CoreContinuity;
  private readonly runs = new LoomRunQueue();
  private failure = "";
  private opening?: RunTrigger;
  private closing = false;
  private accessInFlight?: Promise<Access>;
  private epoch = 0;
  private backgroundOnly = false;
  private authorized = false;
  private readsRecords = false;
  private modelUnavailable = false;
  private controlling?: "pause" | "resume" | "stop";
  private suspendPromise: Promise<void> = Promise.resolve();
  private readonly supervisor: WorkerSupervisor;
  private glossaryTerms: string[] = [];
  cachedActions: LoomActionItem[] = [];

  constructor(readonly rt: MainRuntime) {
    this.supervisor = new WorkerSupervisor({
      name: "loom-core-worker",
      isFatalFault: (reason) =>
        isFatalWorkerFault(reason) || /file is not a database|not a database/i.test(reason),
      restart: () => this.recoverWorker(),
      onRecovered: () => {
        this.notify("recovered");
      },
      onPermanentFault: (reason) => {
        this.failure = reason;
        void this.continuity.close().catch(() => {});
        this.notify("unavailable");
      },
    });
    this.continuity = new CoreContinuity(rt, {
      access: () => this.access(),
      pulse: (input) => this.client.call("pulse", input),
      run: (trigger, targets, revision) => this.queue(trigger, targets, revision),
      busy: () => this.runs.busy || !!this.current || !!this.opening || this.closing || !!this.controlling,
      notify: () => Promise.resolve(),
      capture: (access, binding, set) =>
        captureConnectorVersions(requireItem(this.assistant).store, access, binding, set),
      directDue: (now) => this.assistant?.directDue?.(now) ?? false,
      localTasks: (access) => this.assistant?.runDeferredLocalTasks(access),
      temporaryWake: () =>
        this.assistant?.store?.db.isOpen ? nextTemporaryWake(this.assistant.store.db) : Infinity,
      alarmWake: () => (this.assistant?.store?.db.isOpen ? nextAlarm(this.assistant.store.db) : Infinity),
      alarms: (access) => this.assistant?.alarms(access),
      nextWake: (access) =>
        this.assistant?.store?.db.isOpen
          ? nextWake(this.assistant.store.db, access.auth.selection.automation?.digestTime, true)
          : Infinity,
      due: async (access, retryJudgment) => {
        const ids =
          this.assistant?.due(access.auth.selection.automation?.digestTime) ??
          (retryJudgment ? [] : undefined);
        if (!ids || this.current || this.runs.busy || this.opening || this.closing || this.controlling)
          return false;
        const focus = pairedTargets(access.auth.bindings, ids).filter(
          (id) =>
            access.auth.bindings.some((b) => b.source === id) && !access.auth.selection.paused?.includes(id)
        );
        await this.queueClock(access, focus);
        return true;
      },
      digest: (access, at) => this.assistant?.digest(access, at) ?? false,
      statusChanged: () => this.syncDelivery(),
    });
  }
  get background() {
    return this.continuity.status;
  }
  get workerHealth(): WorkerHealthSnapshot {
    return this.supervisor.getSnapshot();
  }
  private syncDelivery() {
    if (
      !this.authorized ||
      this.failure ||
      this.closing ||
      this.controlling === "stop" ||
      this.rt.isQuitting ||
      (this.background.pausedUntil && !this.background.userPaused) ||
      (this.backgroundOnly &&
        !(this.background.independent && (this.background.running || this.background.userPaused)))
    )
      this.delivery?.suspend();
    else this.delivery?.start();
  }
  async controlBackground(op: "pause" | "resume" | "stop") {
    check(!this.controlling, "请等待后台状态更新");
    this.controlling = op;
    try {
      if (op === "stop") {
        this.delivery?.suspend();
        await this.stopRun("interruptRun", true);
        await this.delivery?.invalidate();
      } else if (op === "pause" && this.opening !== "manual" && this.opening !== "retry") {
        await this.stopRun("interruptRun");
      }
      await this.continuity.control(op);
      await this.changed("automation");
    } finally {
      this.controlling = undefined;
      this.syncDelivery();
    }
  }
  private get client() {
    return requireItem(this.connection, this.failure || "脉络未启动");
  }

  private isStateHostFault(error: unknown): boolean {
    const reason = error instanceof Error ? error.message : String(error ?? "");
    return Boolean(reason) && (isFatalWorkerFault(reason) || HOST_STORAGE_FAULT_RE.test(reason));
  }

  private reportStateHostFault(error: unknown): void {
    if (this.closing || this.rt.isQuitting) return;
    const reason = error instanceof Error ? error.message : String(error ?? "脉络状态存储异常");
    this.supervisor.reportCrash(reason);
  }

  private async attachWorker(): Promise<void> {
    let rawHost: LiteStateHost;
    try {
      rawHost = new LiteStateHost(this.rt.dataDir);
    } catch (error) {
      this.failure ||= error instanceof Error ? error.message : "脉络状态存储初始化失败";
      throw error;
    }
    const rawCall = rawHost.call.bind(rawHost);
    const supervisedCall: LiteStateClient["call"] = async (method, ...args) => {
      try {
        return await (rawCall as (m: string, ...a: unknown[]) => Promise<never>)(method, ...args);
      } catch (error) {
        if (this.isStateHostFault(error)) {
          this.reportStateHostFault(error);
        }
        throw error;
      }
    };
    const worker: LiteStateClient = {
      call: supervisedCall,
      close: () => rawHost.close(),
    };
    this.connection = worker;
    try {
      this.exportOrigins = new Set(await worker.call("exportOrigins"));
    } catch (error) {
      // A failed startup must not leave the reader available with an empty exclusion set.
      if (this.connection === worker) this.connection = undefined;
      this.failure ||= "无法核实导出文件标识，已暂停读取";
      await worker.close().catch(() => {});
      throw error;
    }
    if (this.closing || this.rt.isQuitting) {
      if (this.connection === worker) this.connection = undefined;
      await worker.close().catch(() => {});
      return;
    }
    this.failure = "";
    try {
      this.assistant ??= new LiteAssistant(
        this.rt,
        async () => {
          const access = await this.access();
          check(!this.closing, "脉络正在关闭");
          return access;
        },
        (reason) => this.notify(reason)
      );
      await this.assistant.open(worker);
      this.delivery = new ActionDelivery(
        this.rt,
        this.assistant.store.db,
        () => this.access(),
        (applied, envelope) => {
          if (this.closing) return;
          if (applied && this.assistant) {
            recordDeliveryFeedback(this.assistant.store, applied, Date.now(), envelope);
          }
          void this.runs.track(this.changed("delivery"));
          if (applied && this.assistant)
            void this.runs.track(this.assistant.preference(applied)).catch(() => {});
        }
      );
      this.delivery.importGuards(await worker.call("guardKeys"));
      this.assistant.delivery = this.delivery;
    } catch (error) {
      if (this.connection === worker) this.connection = undefined;
      this.failure ||= "智能体存储初始化失败，已暂停读取与交付";
      await this.delivery?.close().catch(() => {});
      this.delivery = undefined;
      await worker.close().catch(() => {});
      throw error;
    }
  }

  async loomTool(
    projectId: string,
    sessionId: string | undefined,
    name: string,
    query: string,
    signal?: AbortSignal
  ) {
    check(!this.closing && !this.failure, "智能体暂不可用");
    const answer = await this.runs.track(
      loomQuery(
        requireItem(this.assistant).store,
        () => this.access(),
        this.rt,
        dialog,
        projectId,
        sessionId,
        name,
        query,
        signal
      )
    );
    if (name === "veloom_loom_watch") this.notify("watch");
    return answer;
  }
  get loomiEnabled() {
    return this.authorized && !this.closing && !this.failure;
  }
  get loomiReadsRecords() {
    return this.loomiEnabled && this.readsRecords;
  }
  popupState() {
    return this.assistant?.state(true) ?? {};
  }
  isPopupLoomiSession(sessionId: string) {
    return this.assistant?.isPopupSession(sessionId) ?? false;
  }
  get loomiUnavailable() {
    return this.modelUnavailable;
  }
  async trackSentMail(input: SentMailReceipt): Promise<{ tracked: boolean; reason?: string }> {
    if (!input.followUpExpectation?.expectsReply) return { tracked: false, reason: "not_requested" };
    if (!this.loomiEnabled || !this.assistant) return { tracked: false, reason: "loomi_disabled" };
    const res = recordSentMail(this.assistant.store, input);
    if (res.tracked) await this.changed("agent");
    return { tracked: res.tracked, ...(res.tracked ? {} : { reason: "untracked" }) };
  }
  recordSurfaceDeliveryAudit(params: {
    id: string;
    domain: "work" | "personal";
    title: string;
    detail: string;
    localOnly?: boolean;
  }): boolean {
    if (!this.assistant || this.closing || !this.assistant.store.db.isOpen) return false;
    const store = this.assistant.store;
    const now = Date.now();
    const sourceId = `owner:${params.domain}:${params.localOnly ? "local" : "shared"}`;
    store.tx(() => {
      store.source({
        source_id: sourceId,
        domain: params.domain,
        category: "agent_decision",
        collection_state: "active",
        access_tier: params.localOnly ? "local_only" : "full",
        project_scope_id: null,
      });
      store.ingest({
        source_id: sourceId,
        domain: params.domain,
        external_object: `delivery:surface:${params.id}`,
        version_stamp: "1",
        title: params.title,
        raw_text: params.detail,
        locator: `delivery:surface:${params.id}`,
        origin_class: "owner",
        observed_at: now,
        occurred_at: now,
        ingest_status: "processed",
        fast_wake: 0,
      });
    });
    return true;
  }
  async surfacePolicy(): Promise<{
    loomiEnabled: boolean;
    outboundBlocked: boolean;
    rules: string;
    auth?: import("@veloom/context-loom/core/Contracts.js").Authorization;
    selection?: CoreSelection;
  }> {
    try {
      if (!this.closing) {
        const access = await this.access();
        return {
          loomiEnabled: this.loomiEnabled && access.enabled,
          outboundBlocked: Boolean(access.auth.selection.blockOutbound),
          rules: access.auth.selection.rules ?? "",
          auth: access.auth,
          selection: access.auth.selection,
        };
      }
    } catch {
      // Fall back to persisted authorization snapshot when Loomi access is unavailable.
    }
    try {
      const auth = await this.client.call("auth");
      return {
        loomiEnabled: false,
        outboundBlocked: Boolean(auth.selection.blockOutbound),
        rules: auth.selection.rules ?? "",
        auth,
        selection: auth.selection,
      };
    } catch {
      return { loomiEnabled: false, outboundBlocked: false, rules: "" };
    }
  }
  async lite(request: LiteRequest, popup = false) {
    check(!this.closing && !this.failure, "智能体暂不可用");
    const assistant = requireItem(this.assistant, "智能体未启动");
    try {
      return await this.runs.track(assistant.command(request, popup));
    } finally {
      if (!this.closing && request.op !== "view" && request.op !== "previewProduct" && request.op !== "read")
        await this.changed("agent");
    }
  }

  private async recoverWorker(): Promise<void> {
    if (this.closing || this.rt.isQuitting) return;
    await this.suspendPromise;
    await this.delivery?.close().catch(() => {});
    this.delivery = undefined;
    const prev = this.connection;
    this.connection = undefined;
    await prev?.close().catch(() => {});
    if (this.closing || this.rt.isQuitting) return;
    await this.attachWorker();
    if (this.closing || this.rt.isQuitting) return;
    await this.refresh();
  }

  async start(backgroundOnly = false) {
    this.backgroundOnly = backgroundOnly;
    // Quick inbox is a user-owned set of originals. No old Loom records, jobs or data roots are opened.
    if (!backgroundOnly) {
      await migrateQuickInbox(this.rt.dataDir).catch((error) =>
        veloomLogger.warn("loom-worker", "收集箱原件未完成整理，原始资料保留", { error })
      );
    }
    try {
      await this.attachWorker();
      await this.refresh();
      this.supervisor.markRunning();
    } catch (error) {
      this.reportStateHostFault(error);
      throw error;
    }
  }
  async enterForeground() {
    this.backgroundOnly = false;
    await migrateQuickInbox(this.rt.dataDir).catch((error) =>
      veloomLogger.warn("loom-worker", "收集箱原件未完成整理，原始资料保留", { error })
    );
    await this.refresh();
  }

  async close() {
    this.closing = true;
    this.supervisor.stop();
    this.cachedActions = [];
    this.glossaryTerms = [];
    this.epoch++;
    this.captureIndex.clear();
    this.current?.close();
    this.inspection?.abort();
    this.assistant?.cancel();
    const drain = this.continuity.close();
    await this.delivery?.close();
    await closeCoreAcpPool(this.rt).catch(() => {});
    await drain;
    if (this.assistant) await this.runs.drain();
    await this.accessInFlight?.catch(() => {});
    this.assistant?.close();
    await this.connection?.close();
    this.connection = undefined;
  }
  private notify(reason: string) {
    if (!this.closing) notifyLoom2Updated(this.rt, GLOBAL_LOOM_ID, reason);
  }
  captureSaved(domain: "personal" | "work" = "work", id?: string) {
    this.notify("capture");
    if (id) this.continuity.record("capture", domain, id);
  }
  conversationSaved(session: string, id: string) {
    this.continuity.record("chat", session, id);
  }
  workspaceSaved(_filePath?: string) {
    this.continuity.nudgeWorkspace();
  }
  // Only bounded, non-sensitive, non-restricted proper-noun labels (group/topic, zero body quotes or digits)
  // are exposed for ASR hotword disambiguation, and cleared immediately whenever scope or authorization changes.
  glossary(): string[] {
    if (!this.authorized || this.closing || this.failure) return [];
    return [...this.glossaryTerms];
  }
  async refresh() {
    await this.project();
  }
  usesReader(provider: string) {
    return this.readerIds.has(provider);
  }
  async sourceChanged(kind: "chat" | "calendar" | "plugin" | "workspace", id?: string) {
    if (!this.connection || this.closing) return;
    this.inspection?.abort();
    if (kind === "workspace") {
      this.continuity.nudgeWorkspace();
      return;
    }
    const previous = await this.client.call("auth");
    const matchesActiveBinding = previous.bindings.some((b) =>
      kind === "plugin"
        ? ["cli", "mcp"].includes(b.category)
        : b.category === kind && (!id || b.account === id)
    );
    if (!matchesActiveBinding) {
      this.notify(kind + "-options");
      return;
    }
    const next = await findAccess(this.rt, previous.selection, previous.revision, false, previous);
    if (hash(previous.bindings) !== hash(next.auth.bindings)) await this.settingsChanged();
    else this.notify(kind + "-options");
  }
  async mailAccountChanged(accountId: string) {
    if (!this.connection || this.closing) return;
    if (this.assistant?.store) interruptTemporaryMail(this.assistant.store, accountId);
    const auth = await this.client.call("auth");
    // Editing an unrelated account cannot change any selected mailbox or signed envelope.
    if (auth.selection.mailIds.includes(accountId)) await this.settingsChanged();
  }
  async setEnabled(enabled: boolean) {
    const next = Boolean(enabled);
    const updated = await this.rt.configStore.setLoomEnabled(next);
    this.rt.cachedPreferences = updated;
    await this.settingsChanged();
    if (next) {
      // Publish the new tools at the next CLI turn. Enabling Loomi does not
      // revoke an ongoing chat's Python grant or change its project scope.
      for (const id of this.rt.liveSessions.keys()) this.rt.deferredSessionReloads.add(id);
    } else await revokeExtensionConnections(this.rt);
  }
  async settingsChanged() {
    invalidateCoreAcpProviderCache(this.rt);
    this.cachedActions = this.cachedActions.filter((a) => a.origin === "user");
    this.glossaryTerms = [];
    try {
      this.inspection?.abort();
      this.inspectionGrants.clear();
      this.continuity.interrupt();
      this.continuity.clearDeferred();
      this.delivery?.reconfigure(this.assistant?.store);
      await this.stopRun("interruptRun", true);
      await closeCoreAcpPool(this.rt).catch(() => {});
      await this.refresh();
    } catch {
      /* Storage failure must not prevent changing the application's own settings. */
    }
    this.notify("settings");
  }

  /** Source identity changes can only reduce access. A fresh, explicit selection is required to expand it. */
  private access(): Promise<Access> {
    if (this.accessInFlight) return this.accessInFlight;
    const pending = this.resolveAccess().finally(() => {
      if (this.accessInFlight === pending) this.accessInFlight = undefined;
    });
    this.accessInFlight = pending;
    return pending;
  }

  private resolveAccess(): Promise<Access> {
    return resolveDesktopLoomAccess({
      rt: this.rt,
      client: this.client,
      exportOrigins: this.exportOrigins,
      onBindingsChanged: () => {
        this.current?.close();
        this.cachedActions = this.cachedActions.filter((a) => a.origin === "user");
        this.glossaryTerms = [];
        this.notify("source-changed");
      },
      onReaderIds: (ids) => {
        this.readerIds = ids;
      },
    });
  }

  async configure(input: CoreSelection, revision: number, approvedPlan?: string) {
    await configureDesktopLoomScope({
      rt: this.rt,
      client: this.client,
      input,
      revision,
      approvedPlan,
      inspectionGrants: this.inspectionGrants,
      onBeforeCommit: () => this.continuity.interrupt(),
      onRevisionChanged: (existing, auth) => {
        this.inspection?.abort();
        this.inspectionGrants.clear();
        this.captureIndex.clear();
        this.epoch++;
        this.glossaryTerms = [];
        this.delivery?.reconfigure(this.assistant?.store, existing, auth);
        this.current?.close();
      },
    });
    await this.changed("selection");
  }

  async clearSource(source: string, revision: number) {
    const result = await removeSource(
      this.rt,
      this.client,
      await this.access(),
      source,
      revision,
      async () => {
        await this.stopRun("interruptRun", true);
        this.inspection?.abort();
        this.inspectionGrants.clear();
        this.delivery?.reconfigure(this.assistant?.store);
      },
      this.assistant?.store
    );
    if (result.cleared) {
      this.glossaryTerms = [];
      this.captureIndex.clear();
      await this.changed("forgotten");
    }
    return result;
  }

  async resetSourceClear(source: string, revision: number) {
    const result = await allowClearedSource(
      this.rt,
      this.client,
      await this.access(),
      source,
      revision,
      async () => {
        await this.stopRun("interruptRun", true);
        this.inspection?.abort();
        this.inspectionGrants.clear();
      },
      this.assistant?.store
    );
    if (result.reset) {
      this.captureIndex.clear();
      await this.changed("selection");
    }
    return result;
  }
  private recordOrigin = async (digest: string) => {
    await this.client.call("recordExportOrigin", digest);
    retainExportOrigin(this.exportOrigins, digest);
  };
  recordExportOrigin = (digest: string) => this.recordOrigin(digest);
  async previewBriefExport(
    input: import("@veloom/shared/LoomBriefExportTypes.js").LoomBriefExportPreviewRequest
  ) {
    if (!this.assistant || this.closing)
      return { ok: false as const, error: "脉络暂不可用", reason: "unavailable" as const };
    const { previewLoomiBriefExport } = await import("./LoomiBriefExport.js");
    return previewLoomiBriefExport(this.assistant.store.db, input);
  }
  async exportBrief(input: import("@veloom/shared/LoomBriefExportTypes.js").LoomBriefExportRequest) {
    const empty = { writtenFiles: [], failedItems: [], unverifiedItems: [] };
    if (!this.assistant || this.closing)
      return {
        status: "failed" as const,
        format: input.format,
        isCompiledDaily: input.scope.mode === "compiled_daily",
        ...empty,
        error: "脉络暂不可用",
      };
    const { exportLoomiBriefInteractive } = await import("./LoomiBriefExport.js");
    return exportLoomiBriefInteractive(
      this.rt,
      {
        db: this.assistant.store.db,
        record: this.recordOrigin,
        isAuthorized: () => !this.closing && Boolean(this.assistant),
      },
      input
    );
  }
  private async project() {
    const access = await this.access();
    check(!this.closing, "脉络正在关闭");
    this.readsRecords = Boolean(access.options.selection.captures);
    this.modelUnavailable = Boolean(access.options.unavailable);
    const assistant = requireItem(this.assistant, "智能体未启动");
    const view = assistant.project(access);
    this.authorized = access.enabled;
    this.glossaryTerms = access.enabled ? assistant.glossaryTerms() : [];
    await this.continuity.sync(access);
    check(!this.closing, "脉络正在关闭");
    this.syncDelivery();
    this.cachedActions = view.actions;
    return { ...view, background: this.background };
  }
  async overview(): Promise<CoreState> {
    // A final window focus can arrive after quit-time edits have flushed. Never reopen
    // storage or send an old projection. Actual startup and runtime faults still surface.
    if (!this.closing) {
      try {
        const state = await this.project();
        if (!this.closing) return state;
      } catch (error) {
        if (!this.closing) throw error;
      }
    }
    return {
      options: {
        enabled: false,
        revision: 0,
        provider: "",
        model: "",
        projects: [],
        mail: [],
        selection: structuredClone(emptySelection),
        unavailable: "脉络正在关闭",
      },
      documents: [],
      actions: [],
      coverage: [],
    };
  }
  async documents() {
    return (await this.project()).documents.filter((d) => d.status === "current");
  }
  async actions() {
    return (await this.project()).actions;
  }
  async surface(request: SurfaceRequest, receipt?: ActionReceipt) {
    const access = await this.access();
    if (!this.assistant || this.closing || !access.enabled) throw Error("脉络不可用");
    return surfaceRecord(this.assistant.store.db, request, "loomi", receipt, {
      outboundBlocked: Boolean(access.auth.selection.blockOutbound),
    });
  }
  get loomDb() {
    return this.assistant?.store.db;
  }
  async saveQuote(input: import("@veloom/shared/SelectionQuote.js").SelectionQuoteSaveRequest) {
    if (!this.assistant || this.closing) {
      return { ok: false, target: input.target, domain: input.domain, error: "脉络暂不可用" };
    }
    const { saveVerifiedSelectionQuote } = await import("./SelectionQuoteHost.js");
    const result = await saveVerifiedSelectionQuote(this.rt, this.assistant.store, input);
    if (result.ok) await this.changed("quote");
    return result;
  }
  async searchLite(query: string) {
    if (!this.assistant || this.closing) return [];
    const access = await this.access();
    return this.assistant.searchLite(query, access.enabled);
  }
  private async canRead() {
    check((await this.access()).enabled, "脉络已停用");
  }
  private async changed(reason: string) {
    try {
      await this.refresh();
    } catch {
      this.cachedActions = [];
    }
    this.notify(reason);
  }
  async update(task: TaskOperation) {
    const item = requireItem(this.assistant, "智能体未启动").legacy(task, (await this.access()).enabled);
    await this.changed("manual");
    return item;
  }
  private get sender() {
    return requireItem(this.delivery, "交付服务未启动");
  }
  deliveryReview(item: DeliverySelection) {
    return this.sender.deliveryReview(item);
  }
  deliveryBatch(input: DeliveryBatch) {
    return this.sender.deliveryBatch(input);
  }
  deliveryIssue(input: DeliveryIssue) {
    return this.sender.deliveryIssue(input);
  }
  deliveryRevoke(ticket: string) {
    return this.sender.deliveryRevoke(ticket);
  }
  async deliveryVerify(ticket: string) {
    await this.canRead();
    return this.sender.deliveryVerify(ticket);
  }
  async deliveryList() {
    if (this.closing) return [];
    try {
      await this.canRead();
      if (this.closing) return [];
      const receipts = await this.sender.deliveryList();
      return this.closing ? [] : receipts;
    } catch (error) {
      if (!this.closing) throw error;
      return [];
    }
  }

  inspectConnector(instance: string) {
    return inspectDesktopLoomConnector({
      rt: this.rt,
      instance,
      getAccess: () => this.access(),
      setController: (ctrl) => {
        this.inspection = ctrl;
      },
      hasActiveInspection: () => Boolean(this.inspection),
      inspectionGrants: this.inspectionGrants,
    });
  }

  run() {
    return this.queue("manual");
  }
  private queueClock(access: Access, focus: string[]) {
    const id = hash(this.epoch, "clock", focus.toSorted());
    const epoch = this.epoch;
    return this.runs.schedule(id, async () => {
      check(!this.closing && !this.controlling && this.epoch === epoch, "更新已取消");
      check(!this.current && !this.opening, "脉络正在更新");
      this.opening = "event";
      const session = new ReadSession(
        this.rt,
        access,
        this.captureIndex,
        focus.length ? focus : undefined,
        "event"
      );
      this.current = session;
      try {
        return await this.assistant!.run(session, "event", this.client, focus, true);
      } finally {
        session.close();
        this.current = undefined;
        this.opening = undefined;
        await this.changed("clock");
      }
    });
  }
  private queue(trigger: RunTrigger, targets?: string[], revision?: number) {
    const id = hash(this.epoch, trigger, targets?.toSorted(), revision);
    const epoch = this.epoch;
    return this.runs.schedule(id, async () => {
      check(!this.closing && this.epoch === epoch, "更新已取消");
      if (trigger === "manual" || trigger === "retry") this.continuity.interrupt();
      return this.execute(trigger, targets, revision);
    });
  }
  retry(sources: string[]) {
    check(
      Array.isArray(sources) &&
        sources.length &&
        sources.length <= 160 &&
        sources.every((s) => typeof s === "string"),
      "请选择要更新的来源"
    );
    return this.queue("retry", sources);
  }
  private async execute(trigger: RunTrigger, targets?: string[], revision?: number) {
    check(!this.current && !this.opening, "脉络正在更新");
    this.opening = trigger;
    const epoch = this.epoch;
    try {
      const access = await this.access();
      check(epoch === this.epoch, "任务已取消");
      const focus = await resolveRunFocus(
        this.client,
        access,
        this.rt.isQuitting,
        trigger,
        targets,
        revision
      );
      check(epoch === this.epoch && !this.closing && !this.rt.isQuitting, "任务已取消");
      const session = new ReadSession(this.rt, access, this.captureIndex, focus, trigger);
      this.current = session;
      try {
        return await requireItem(this.assistant, "智能体未启动").run(
          session,
          trigger,
          this.client,
          focus,
          false,
          targets
        );
      } finally {
        session.close();
        this.current = undefined;
        await this.changed("finished");
      }
    } finally {
      this.opening = undefined;
    }
  }
  cancel() {
    return this.stopRun("cancel");
  }
  private async stopRun(operation: "cancel" | "interruptRun", foreground = operation === "cancel") {
    this.continuity.interrupt();
    this.epoch++;
    if (foreground) this.assistant?.cancel();
    const done = this.client.call(this.assistant && !this.current ? "interruptRun" : operation);
    this.current?.close();
    await done;
  }

  // Backup callbacks execute while the configuration store is locked. Never re-enter that lock.
  async snapshot() {
    const old = await this.client.call("backup");
    return this.assistant?.snapshot(old, this.delivery?.guards()) ?? old;
  }
  async restore(value: CoreBackup) {
    this.delivery?.suspend();
    try {
      await this.stopRun("interruptRun", true);
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.runs.drain().catch(() => {}),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 4000);
            drainTimer.unref?.();
          }),
        ]);
      } finally {
        if (drainTimer) clearTimeout(drainTimer);
      }
      const restore = this.assistant?.prepareRestore(value);
      const hasLitePayload = Boolean(restore && value.data.lite);
      const previousState = hasLitePayload ? await this.client.call("backup") : undefined;
      await this.delivery?.invalidate();
      const result = await this.client.call("restore", value, hasLitePayload);
      try {
        restore?.();
      } catch (liteErr) {
        if (previousState) {
          await this.client.call("restore", previousState, true).catch(() => {});
        }
        throw liteErr;
      }
      this.delivery?.importGuards(value.data.deliveryGuards ?? []);
      this.epoch++;
      this.glossaryTerms = [];
      this.cachedActions = [];
      return hasLitePayload ? "历史记录已恢复到本机。重新选择来源后才会采集新内容，旧预约不会执行。" : result;
    } finally {
      this.syncDelivery();
    }
  }
}
