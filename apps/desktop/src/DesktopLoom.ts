import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { randomUUID } from "node:crypto";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "../../../packages/shared/src/LoomTypes.js";
import type {
  CoreDecision,
  CoreDocument,
  CoreEdit,
  CorePreviewEdit,
  CoreSelection,
  CoreState,
  LoomCoreBridge,
} from "../../../packages/shared/src/LoomCoreTypes.js";
import {
  check,
  emptySelection,
  hash,
  requireItem,
} from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreBackup, SnapshotPort } from "../../../packages/context-loom/src/core/Snapshot.js";
import type { TaskOperation } from "../../../packages/context-loom/src/core/Tasks.js";
import type { BriefCommand } from "../../../packages/shared/src/LoomBrief.js";
import {
  closeAllLiveSessions,
  notifyLoom2Updated,
  revokeExtensionConnections,
  showDesktopNotification,
  type MainRuntime,
} from "./MainRuntime.js";
import { CoreWorkerClient } from "./CoreWorkerClient.js";
import {
  budget,
  findAccess,
  invalidateCoreAcpProviderCache,
  type Access,
  ReadSession,
} from "./CoreAccess.js";
import { closeCoreAcpPool } from "./CoreAcpModel.js";
import type { CaptureIndex } from "./CoreCaptures.js";
import { recheckSchema } from "../../../packages/context-loom/src/core/MatterRecheck.js";
import type { ReviewTarget } from "./CoreWire.js";
import type { CoreProgress, MatterRecheck, RunTrigger } from "../../../packages/shared/src/LoomCoreTypes.js";
import type {
  DeliverySelection,
  DeliveryIssue,
  DeliveryBatch,
} from "../../../packages/shared/src/LoomDelivery.js";
import type { MemoryInput } from "../../../packages/shared/src/LoomMemoryTypes.js";
import { pairedTargets } from "../../../packages/context-loom/src/core/ReadPlan.js";
import { routeReceipt } from "./CoreRoutes.js";
import { inspectConnectorReads } from "./CoreConnectors.js";
import { DesktopDelivery } from "./CoreDelivery.js";
import { extractSafeGlossaryTerms } from "./LoomGlossaryTerms.js";
import { exportDocuments, invalidateCoreExports } from "./CoreExport.js";
import { retainExportOrigin } from "./CoreExportOrigins.js";
import { CoreContinuity } from "./CoreContinuity.js";
import { allowClearedSource, approvedTool, preserveChoices, removeSource } from "./CoreScope.js";
import { confirmDelivery, confirmBatch } from "./CoreConfirm.js";
import { verifyWorkspaceVersion } from "./CoreSources.js";
import { migrateQuickInbox } from "./QuickInboxMigration.js";
import { veloomLogger } from "./VeloomLogger.js";
import { WorkerSupervisor, type WorkerHealthSnapshot } from "./WorkerSupervisor.js";

export class DesktopLoom implements LoomCoreBridge, SnapshotPort {
  private readonly captureIndex: CaptureIndex = new Map();
  private exportOrigins = new Set<string>();
  private connection?: CoreWorkerClient;
  private current?: ReadSession;
  private delivery?: DesktopDelivery;
  private inspection?: AbortController;
  private readerIds = new Set<string>();
  private readonly inspectionGrants = new Map<string, number>();
  private readonly continuity: CoreContinuity;
  private pendingRun?: { id: string; task: Promise<CoreProgress> };
  private readonly runningReviews = new Map<string, Promise<CoreProgress>>();
  private readonly reviews = new Map<string, { item: ReviewTarget; ready: number }>();
  private reviewTimer?: ReturnType<typeof setTimeout>;
  private resolvingReview = false;
  private failure = "";
  private opening = false;
  private closing = false;
  private accessInFlight?: Promise<Access>;
  private epoch = 0;
  private backgroundOnly = false;
  private authorized = false;
  private controlling = false;
  private started = false;
  private suspendPromise: Promise<void> = Promise.resolve();
  private readonly supervisor: WorkerSupervisor;
  private glossaryTerms: string[] = [];
  cachedActions: LoomActionItem[] = [];

  constructor(readonly rt: MainRuntime) {
    this.supervisor = new WorkerSupervisor({
      name: "loom-core-worker",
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
      busy: () => !!this.pendingRun || !!this.current || this.opening || this.closing || this.controlling,
      notify: () => this.notifyBrief(),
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
      this.controlling ||
      this.rt.isQuitting ||
      this.background.pausedUntil ||
      (this.backgroundOnly && !(this.background.independent && this.background.running))
    )
      this.delivery?.suspend();
    else this.delivery?.start();
  }
  async controlBackground(op: "pause" | "resume" | "stop") {
    check(!this.controlling, "请等待后台状态更新");
    this.controlling = true;
    this.delivery?.suspend();
    try {
      if (op !== "resume") {
        await this.stopRun(op === "pause" ? "interruptRun" : "cancel");
        if (op === "stop") await this.delivery?.invalidate();
      }
      await this.continuity.control(op);
      await this.changed("automation");
    } finally {
      this.controlling = false;
      this.syncDelivery();
    }
  }
  private get client() {
    return requireItem(this.connection, this.failure || "脉络未启动");
  }

  private async attachWorker(): Promise<void> {
    const worker = new CoreWorkerClient(
      this.rt.dataDir,
      (job, signal) => requireItem(this.current, "任务已停止").handle(job, signal),
      ({ token, progress }) => {
        if (this.closing || this.current?.token !== token) return;
        sendTypedRendererEvent(this.rt.mainWindow, "veloom:core:progress", progress);
      },
      (message) => {
        if (this.connection !== worker) return;
        this.failure = message;
        this.clearReviews();
        this.delivery?.suspend();
        this.suspendPromise = this.continuity.suspend().catch(() => {});
        this.current?.close();
        this.connection = undefined;
        this.cachedActions = [];
        this.notify("unavailable");
        veloomLogger.warn("loom-worker", "脉络存储 Worker 异常中断", { message });
        if (this.started && !this.closing && !this.rt.isQuitting) {
          this.supervisor.reportCrash(message);
        } else {
          void this.continuity.close().catch(() => {});
        }
      }
    );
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
    this.delivery = new DesktopDelivery(
      this.rt,
      worker,
      () => this.access(),
      confirmDelivery(this.rt),
      () => {
        void this.changed("delivery");
      },
      { confirmBatch: confirmBatch(this.rt) }
    );
  }

  private async recoverWorker(): Promise<void> {
    if (this.closing || this.rt.isQuitting) return;
    await this.suspendPromise;
    await this.delivery?.close().catch(() => {});
    this.delivery = undefined;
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
    await this.attachWorker();
    await this.refresh();
    this.started = true;
    this.supervisor.markRunning();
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
    this.clearReviews();
    invalidateCoreExports(this.rt);
    this.cachedActions = [];
    this.glossaryTerms = [];
    this.epoch++;
    this.captureIndex.clear();
    this.current?.close();
    this.inspection?.abort();
    const drain = this.continuity.close();
    await this.delivery?.close();
    await closeCoreAcpPool(this.rt).catch(() => {});
    await drain;
    await this.connection?.close();
    this.connection = undefined;
  }
  private notify(reason: string) {
    invalidateCoreExports(this.rt);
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
    const auth = await this.client.call("auth");
    // Editing an unrelated account cannot change any selected mailbox or signed envelope.
    if (auth.selection.mailIds.includes(accountId)) await this.settingsChanged();
  }
  async setEnabled(enabled: boolean) {
    const next = Boolean(enabled);
    const updated = await this.rt.configStore.setLoomEnabled(next);
    this.rt.cachedPreferences = updated;
    await this.settingsChanged();
    if (next) await closeAllLiveSessions(this.rt, { preserveActiveTurns: true });
    else await revokeExtensionConnections(this.rt);
  }
  async settingsChanged() {
    invalidateCoreExports(this.rt);
    invalidateCoreAcpProviderCache(this.rt);
    this.cachedActions = this.cachedActions.filter((a) => a.origin === "user");
    this.glossaryTerms = [];
    try {
      this.inspection?.abort();
      this.inspectionGrants.clear();
      this.continuity.interrupt();
      await this.delivery?.invalidate();
      await this.cancel();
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

  private async resolveAccess(): Promise<Access> {
    const previous = await this.client.call("auth");
    const access = await findAccess(this.rt, previous.selection, previous.revision, false, previous);
    if (
      hash(previous.bindings) !== hash(access.auth.bindings) ||
      (previous.engine &&
        (previous.engine !== access.auth.engine || hash(previous.models) !== hash(access.auth.models)))
    ) {
      this.current?.close();
      access.auth = await this.client.call("authorize", access.auth, previous.revision);
      access.options.revision = access.auth.revision;
      // Resolving a document may be the first time we discover a moved directory or replaced account.
      // Discard stale titles before refreshing the tray and invalidate other mounted readers as well.
      this.cachedActions = this.cachedActions.filter((a) => a.origin === "user");
      this.glossaryTerms = [];
      this.notify("source-changed");
    } else access.auth = previous;
    this.readerIds = new Set(access.auth.selection.readers?.map((r) => r.provider));
    return { ...access, exportOrigins: this.exportOrigins };
  }

  async configure(input: CoreSelection, revision: number) {
    // Read the previously displayed selection without writing an intermediate scope. Compare and
    // commit once below. A concurrent settings or identity change still invalidates this revision.
    invalidateCoreExports(this.rt);
    const existing = await this.client.call("auth");
    check(existing.revision === revision, "授权范围已经变化，请重新打开设置");
    const before = await findAccess(this.rt, existing.selection, revision, false, existing);
    check(before.enabled, "脉络已停用");
    let access = await findAccess(this.rt, input, revision, true);
    const previous = new Set(before.options.selection.connectors?.map(approvedTool));
    for (const grant of access.auth.selection.connectors ?? []) {
      const approved = approvedTool(grant);
      check(
        previous.has(approved) || (this.inspectionGrants.get(approved) ?? 0) > Date.now(),
        "请先在前台核对该插件与账户的只读权限"
      );
    }
    const retained = (ids: string[], old: string[], available: string[]) =>
      ids.every((id) => !old.includes(id) || available.includes(id));
    const prior = existing.selection;
    const visible = before.options.selection;
    check(
      hash(existing.bindings) === hash(before.auth.bindings) ||
        (retained(input.projectIds, prior.projectIds, visible.projectIds) &&
          retained(input.mailIds, prior.mailIds, visible.mailIds) &&
          retained(input.calendarIds ?? [], prior.calendarIds ?? [], visible.calendarIds ?? []) &&
          retained(input.chatIds ?? [], prior.chatIds ?? [], visible.chatIds ?? [])),
      "来源身份已经变化，请重新打开设置并核实要保留的来源"
    );
    const preserved = preserveChoices(before.options, input, access.options);
    if (hash(preserved) !== hash(input)) access = await findAccess(this.rt, preserved, revision, true);
    this.continuity.interrupt();
    const auth = await this.client.call("authorize", access.auth, revision);
    if (auth.revision !== revision) {
      this.inspection?.abort();
      this.inspectionGrants.clear();
      this.captureIndex.clear();
      this.epoch++;
      this.glossaryTerms = [];
      this.clearReviews();
      await this.delivery?.invalidate();
      this.current?.close();
    }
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
        await this.cancel();
        this.inspection?.abort();
        this.inspectionGrants.clear();
        await this.delivery?.invalidate();
      }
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
        await this.cancel();
        this.inspection?.abort();
        this.inspectionGrants.clear();
      }
    );
    if (result.reset) {
      this.captureIndex.clear();
      await this.changed("selection");
    }
    return result;
  }
  private async valid(doc: CoreDocument, proposal: string, access: Access) {
    const p = doc.proposals.find((p) => p.id === proposal);
    if (!p || doc.status !== "current" || p.state !== "preview") return false;
    if (doc.evidence.some((e) => access.auth.selection.paused?.includes(e.source))) return false;
    if (p.kind !== "patch") return true;
    const ref = doc.evidence.find((e) => e.id === p.targetRef);
    const binding = access.auth.bindings.find((b) => b.source === ref?.source && b.category === "workspace");
    const project = access.options.projects.find((x) => x.id === binding?.account);
    if (!project || !ref || !binding) return false;
    return verifyWorkspaceVersion(
      project,
      ref.source,
      ref.locator,
      ref.version,
      binding.domain,
      access.excludedRoot,
      access.auth.selection.officeProjectIds?.includes(project.id),
      access.exportOrigins
    );
  }
  private async notifyBrief() {
    if (!this.background.running || this.closing || this.rt.isQuitting) return;
    const view = await this.client.call("view");
    if (!view.brief?.notify) return;
    const stale = new Set<string>();
    const live = await this.project(stale);
    if (!live.options.enabled || !live.brief?.notify || !this.background.running || this.rt.isQuitting)
      return;
    const token = randomUUID();
    const writer = this.client;
    const count = await writer.call("claimNotice", live.brief.readId, [...stale], token);
    if (!count) return;
    const failed = () => {
      void writer.call("noticeFailed", token).catch(() => {});
    };
    if (this.closing || this.rt.isQuitting || !this.background.running) return failed();
    showDesktopNotification("脉络简报", count + " 项重要变化，点击一起查看", this.rt.openBrief, failed);
  }
  async planWork(input: import("../../../packages/shared/src/LoomPlanWork.js").PlanWorkRequest) {
    const { desktopPlanWork } = await import("./CorePlanHost.js");
    return desktopPlanWork(this.rt, input, {
      state: () => this.overview(),
      access: () => this.access(),
      journal: (command) => this.client.call("planJournal", command),
      record: async (digest) => {
        await this.client.call("recordExportOrigin", digest);
        retainExportOrigin(this.exportOrigins, digest);
      },
    });
  }
  exportDocuments(input: import("../../../packages/shared/src/LoomExport.js").ExportRequest) {
    return exportDocuments(
      this.rt,
      input,
      () => this.overview(),
      async (digest) => {
        await this.client.call("recordExportOrigin", digest);
        retainExportOrigin(this.exportOrigins, digest);
      }
    );
  }
  async arrange(input: BriefCommand) {
    const stale = new Set<string>();
    const state = await this.project(stale);
    check(state.options.enabled, "脉络已停用");
    const result = await this.client.call("arrange", input, [...stale]);
    if (input.op !== "arrange" || result.held.length) await this.changed("brief");
    return result;
  }
  private async project(stale = new Set<string>()) {
    const access = await this.access();
    let view = await this.client.call("view");
    if (!access.enabled) {
      view.documents = [];
      view.library = [];
      view.matters = [];
      view.actions = view.actions.filter((a) => a.origin === "user");
      view.coverage = [];
      delete view.brief;
      delete view.progress;
    }
    for (const doc of view.documents) {
      for (const p of doc.proposals) {
        if (p.kind === "patch" && p.state === "preview" && !(await this.valid(doc, p.id, access))) {
          p.state = "changed";
          p.body = "";
          stale.add(p.id);
        }
      }
    }
    if (stale.size && access.enabled) view = await this.client.call("view", [...stale]);
    check(access.auth.revision === (await this.client.call("auth")).revision, "授权已改变，请刷新");
    check(!this.closing, "脉络正在关闭");
    this.authorized = access.enabled;
    this.glossaryTerms = access.enabled ? extractSafeGlossaryTerms(view.documents, view.library ?? []) : [];
    await this.continuity.sync(access);
    this.syncDelivery();
    this.cachedActions = view.actions;
    return { ...view, options: access.options, background: this.background };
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
  async checkPreview(id: string, revision: number, proposal: string) {
    // A final focus event can reach the patch card while the storage worker drains.
    const closed = { valid: false, message: "脉络正在关闭" };
    if (this.closing) return closed;
    try {
      const access = await this.access();
      if (this.closing) return closed;
      const doc = (await this.client.call("view")).documents.find((d) => d.id === id);
      if (this.closing) return closed;
      const valid =
        !!doc && access.enabled && doc.revision === revision && (await this.valid(doc, proposal, access));
      if (this.closing) return closed;
      if (!valid && this.cachedActions.some((a) => a.actionId === proposal)) {
        this.cachedActions = this.cachedActions.filter((a) => a.actionId !== proposal);
        this.notify("preview-invalid");
      }
      return { valid, message: valid ? "已核对当前版本，仅供审阅" : "文件、范围或依据已变，预览已失效" };
    } catch (error) {
      if (!this.closing) throw error;
      return closed;
    }
  }
  private async canRead() {
    check((await this.access()).enabled, "脉络已停用");
  }
  async history(id: string) {
    await this.canRead();
    return this.client.call("history", id);
  }
  async inspect(id: string, ref: string) {
    await this.canRead();
    return this.client.call("inspect", id, ref);
  }
  private async changed(reason: string) {
    try {
      await this.refresh();
    } catch {
      this.cachedActions = [];
    }
    this.notify(reason);
  }
  async edit(input: CoreEdit) {
    const epoch = this.epoch;
    await this.canRead();
    const { reviewTargets, ...saved } = await this.client.call("edit", input);
    if (reviewTargets) this.afterWrite(reviewTargets, epoch);
    await this.changed("edit");
    return saved;
  }
  async editPreview(input: CorePreviewEdit) {
    await this.canRead();
    const v = await this.client.call("editPreview", input);
    await this.changed("preview");
    return v;
  }
  async decide(input: CoreDecision) {
    await this.canRead();
    const v = await this.client.call("decide", input);
    await this.changed("decision");
    return v;
  }
  async update(task: TaskOperation) {
    const item = await this.client.call("update", task);
    await this.changed("manual");
    return item;
  }
  async remember(input: MemoryInput) {
    const epoch = this.epoch;
    await this.canRead();
    const ticket = await this.client.call("remember", input);
    if (ticket) this.afterWrite([ticket], epoch);
    await this.changed("memory");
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
  deliveryVerify(ticket: string) {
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

  async inspectConnector(instance: string) {
    const access = await this.access();
    check(
      access.enabled && access.options.connectors?.some((o) => o.inspect && o.instance === instance),
      "该插件没有可核对的读取声明"
    );
    check(!this.inspection, "请等待当前插件核对完成");
    const controller = new AbortController();
    this.inspection = controller;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const result = await inspectConnectorReads(this.rt, instance, signal);
      signal.throwIfAborted();
      check((await this.access()).auth.revision === access.auth.revision, "读取范围已变化");
      signal.throwIfAborted();
      for (const [id, expires] of this.inspectionGrants)
        if (expires <= Date.now()) this.inspectionGrants.delete(id);
      for (const row of result)
        if (row.grant && !row.unavailable)
          this.inspectionGrants.set(approvedTool(row.grant), Date.now() + 15 * 60000);
      return result;
    } finally {
      this.inspection = undefined;
    }
  }

  private clearReviews() {
    this.reviews.clear();
    clearTimeout(this.reviewTimer);
    this.reviewTimer = undefined;
  }
  private canReview() {
    return (
      this.connection &&
      !this.failure &&
      !this.closing &&
      !this.controlling &&
      !this.rt.isQuitting &&
      !this.background.pausedUntil &&
      (!this.backgroundOnly || (this.background.independent && this.background.running))
    );
  }
  // Debounce autosaves per affected judgment, without delaying the write or
  // pushing unrelated edits back. Never persist content or an execution grant.
  private afterWrite(items: ReviewTarget[], epoch: number) {
    if (epoch !== this.epoch || !this.canReview()) return;
    const ready = Date.now() + 800;
    for (const item of items) this.reviews.set(item.id, { item, ready });
    this.armReview();
  }
  private armReview() {
    if (!this.reviews.size || this.resolvingReview || this.reviewTimer || this.pendingRun) return;
    if (!this.canReview()) return this.clearReviews();
    let first = Infinity;
    for (const { ready } of this.reviews.values()) first = Math.min(first, ready);
    this.reviewTimer = setTimeout(
      () => {
        this.reviewTimer = undefined;
        void this.reviewNext();
      },
      Math.max(0, first - Date.now())
    ).unref();
  }
  private async reviewNext() {
    if (this.resolvingReview || this.pendingRun) return;
    if (!this.canReview()) return this.clearReviews();
    const next = [...this.reviews.values()].find((entry) => entry.ready <= Date.now());
    if (!next) return this.armReview();
    this.resolvingReview = true;
    const { item } = next;
    try {
      // A queued manual or periodic run has priority. A newer save may even
      // replace an identical ticket while an older paragraph is being judged.
      const ticket = await this.client.call("resolveReview", item);
      if (this.pendingRun || this.reviews.get(item.id) !== next) return;
      this.reviews.delete(item.id);
      if (ticket && this.canReview()) await this.queue("retry", undefined, undefined, ticket, true);
    } catch {
      // Recovery is the existing explicit, scoped retry. Never spin, broaden
      // the search or report a failed save after the transaction committed.
      if (this.reviews.get(item.id) === next) this.reviews.delete(item.id);
    } finally {
      this.resolvingReview = false;
      this.armReview();
    }
  }

  run() {
    return this.queue("manual");
  }
  recheck(item: MatterRecheck) {
    const target = recheckSchema.parse(item);
    return this.queue("retry", undefined, undefined, target);
  }
  private queue(
    trigger: RunTrigger,
    targets?: string[],
    revision?: number,
    recheck?: MatterRecheck,
    automatic = false
  ) {
    const id = hash(this.epoch, trigger, targets?.toSorted(), revision, recheck);
    const existing = recheck && this.runningReviews.get(id);
    if (existing) return existing;
    if (recheck && !automatic) {
      const waiting = this.reviews.get(recheck.id);
      if (waiting && hash(waiting.item) === hash(recheck)) this.reviews.delete(recheck.id);
    }
    if (this.pendingRun?.id === id) return this.pendingRun.task;
    const previous = this.pendingRun?.task;
    const epoch = this.epoch;
    const task = (async () => {
      if (previous) await previous.catch(() => {});
      check(!this.closing && this.epoch === epoch, "更新已取消");
      if (!automatic && (trigger === "manual" || trigger === "retry")) this.continuity.interrupt();
      return this.execute(trigger, targets, revision, recheck, automatic);
    })().finally(() => {
      if (recheck) this.runningReviews.delete(id);
      if (this.pendingRun?.task === task) this.pendingRun = undefined;
      this.armReview();
    });
    if (recheck) this.runningReviews.set(id, task);
    this.pendingRun = { id, task };
    return task;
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
  private async execute(
    trigger: RunTrigger,
    targets?: string[],
    revision?: number,
    recheck?: MatterRecheck,
    automatic = false
  ) {
    check(!this.current && !this.opening, "脉络正在更新");
    this.opening = true;
    const epoch = this.epoch;
    try {
      const access = await this.access();
      check(epoch === this.epoch, "任务已取消");
      check(!access.options.unavailable, access.options.unavailable || "模型未配置");
      check(access.auth.bindings.length > 0, access.options.scopeIssue || "请先保存读取范围");
      if (revision !== undefined) {
        check(
          access.auth.revision === revision && access.enabled && !this.rt.isQuitting,
          "后台更新范围已改变"
        );
        const plan = await this.client.call("pulse", { op: "view", revision });
        check(
          plan.status.running &&
            plan.batch?.trigger === trigger &&
            hash(plan.batch?.targets) === hash(targets) &&
            epoch === this.epoch,
          "后台更新已取消或合并"
        );
      }
      if (targets)
        check(
          targets.every((id) => access.auth.bindings.some((b) => b.source === id)),
          "所选来源已失效"
        );
      if (recheck)
        check(
          access.enabled && !this.rt.isQuitting && access.auth.revision === recheck.scope,
          "权限或设置已变化，不能继续核对"
        );
      // An empty allow-list denies S0 reads, lookbacks and S1, even if a worker requests one.
      const focus = recheck ? [] : targets ? pairedTargets(access.auth.bindings, targets) : undefined;
      // The worker uses the existing local retry grant. Model dispatch must
      // still observe the stricter automatic budget and usage accounting.
      if (automatic) {
        check(this.canReview(), "已暂停自动核对");
        budget(this.rt);
      }
      const session = new ReadSession(
        this.rt,
        access,
        this.captureIndex,
        focus,
        automatic ? "event" : trigger
      );
      this.current = session;
      try {
        return await this.client.call("begin", session.token, access.options.model, access.auth.revision, {
          ...routeReceipt(access.routes, access.auth.bindings),
          trigger,
          focus,
          ...(recheck && { recheck }),
        });
      } finally {
        session.close();
        this.current = undefined;
        await this.changed("finished");
      }
    } finally {
      this.opening = false;
    }
  }
  cancel() {
    return this.stopRun("cancel");
  }
  private async stopRun(operation: "cancel" | "interruptRun") {
    this.continuity.interrupt();
    this.epoch++;
    this.clearReviews();
    const done = this.client.call(operation);
    this.current?.close();
    await done;
  }

  // Backup callbacks execute while the configuration store is locked. Never re-enter that lock.
  async snapshot() {
    return this.client.call("backup");
  }
  async restore(value: CoreBackup) {
    this.delivery?.suspend();
    try {
      await this.delivery?.invalidate();
      await this.stopRun("cancel").catch(() => {});
      const result = await this.client.call("restore", value);
      this.epoch++;
      this.glossaryTerms = [];
      this.clearReviews();
      return result;
    } finally {
      this.syncDelivery();
    }
  }
}
