import { GLOBAL_LOOM_ID, type LoomActionItem } from "../../../packages/shared/src/LoomTypes.js";
import type { CoreDecision, CoreDocument, CoreEdit, CorePreviewEdit, CoreSelection, CoreState, LoomCoreBridge } from "../../../packages/shared/src/LoomCoreTypes.js";
import { check, emptySelection, hash, requireItem } from "../../../packages/context-loom/src/core/Contracts.js";
import type { CoreBackup, SnapshotPort } from "../../../packages/context-loom/src/core/Snapshot.js";
import type { TaskOperation } from "../../../packages/context-loom/src/core/Tasks.js";
import { notifyLoom2Updated, type MainRuntime } from "./MainRuntime.js";
import { CoreWorkerClient } from "./CoreWorkerClient.js";
import { findAccess, type Access, ReadSession } from "./CoreAccess.js";
import type { CaptureIndex } from "./CoreCaptures.js";
import { verifyWorkspaceVersion } from "./CoreSources.js";
import { migrateQuickInbox } from "./QuickInboxMigration.js";

export class DesktopLoom implements LoomCoreBridge, SnapshotPort {
  private readonly captureIndex: CaptureIndex = new Map();
  private connection?: CoreWorkerClient;
  private current?: ReadSession;
  private failure = "";
  private opening = false;
  private closing = false;
  private epoch = 0;
  cachedActions: LoomActionItem[] = [];

  constructor(readonly rt: MainRuntime) {}
  private get client() {
    return requireItem(this.connection, this.failure || "脉络未启动");
  }

  async start() {
    // Quick inbox is a user-owned set of originals. No old Loom records, jobs or data roots are opened.
    await migrateQuickInbox(this.rt.dataDir).catch(() => console.warn("收集箱原件未完成整理，原始资料保留"));
    this.connection = new CoreWorkerClient(this.rt.dataDir,
      (job, signal) => requireItem(this.current, "任务已停止").handle(job, signal),
      ({ token, progress }) => {
        if (this.closing || this.current?.token !== token) return;
        const window = this.rt.mainWindow;
        if (window && !window.isDestroyed()) window.webContents.send("veloom:core:progress", progress);
      },
      message => {
        this.failure = message;
        this.current?.close();
        this.connection = undefined;
        this.cachedActions = [];
        this.notify("unavailable");
      });
    await this.refresh();
  }
  async close() {
    this.closing = true;
    this.cachedActions = [];
    this.epoch++;
    this.captureIndex.clear();
    this.current?.close();
    await this.connection?.close();
    this.connection = undefined;
  }
  private notify(reason: string) {
    if (!this.closing) notifyLoom2Updated(this.rt, GLOBAL_LOOM_ID, reason);
  }
  captureSaved() { this.notify("capture"); }
  // No unreviewed private text goes into another service's audio prompt.
  glossary(): string[] { return []; }
  async refresh() {
    await this.project();
  }
  async settingsChanged() {
    this.cachedActions = this.cachedActions.filter(a => a.origin === "user");
    try {
      await this.cancel();
      await this.refresh();
    } catch { /* Storage failure must not prevent changing the application's own settings. */ }
    this.notify("settings");
  }

  /** Source identity changes can only reduce access. A fresh, explicit selection is required to expand it. */
  private async access(): Promise<Access> {
    const previous = await this.client.call("auth");
    const access = await findAccess(this.rt, previous.selection, previous.revision, false, previous);
    if (hash(previous.bindings) !== hash(access.auth.bindings) ||
        previous.engine && previous.engine !== access.auth.engine) {
      this.current?.close();
      access.auth = await this.client.call("authorize", access.auth, previous.revision);
      access.options.revision = access.auth.revision;
      // Resolving a document may be the first time we discover a moved directory or replaced account.
      // Discard stale titles before refreshing the tray and invalidate other mounted readers as well.
      this.cachedActions = this.cachedActions.filter(a => a.origin === "user");
      this.notify("source-changed");
    } else access.auth = previous;
    return access;
  }

  async configure(input: CoreSelection, revision: number) {
    const access = await findAccess(this.rt, input, revision, true);
    const auth = await this.client.call("authorize", access.auth, revision);
    if (auth.revision !== revision) {
      this.captureIndex.clear();
      this.epoch++;
      this.current?.close();
    }
    await this.changed("selection");
  }

  private async valid(doc: CoreDocument, proposal: string, access: Access) {
    const p = doc.proposals.find(p => p.id === proposal);
    if (!p || doc.status !== "current" || p.state !== "preview") return false;
    if (p.kind !== "patch") return true;
    const ref = doc.evidence.find(e => e.id === p.targetRef);
    const binding = access.auth.bindings.find(b => b.source === ref?.source && b.category === "workspace");
    const project = access.options.projects.find(x => x.id === binding?.account);
    if (!project || !ref || !binding) return false;
    return verifyWorkspaceVersion(project, ref.source, ref.locator, ref.version, binding.domain, access.excludedRoot);
  }
  private async project() {
    const access = await this.access();
    const view = await this.client.call("view");
    if (!access.enabled) {
      view.documents = [];
      view.actions = view.actions.filter(a => a.origin === "user");
      view.coverage = [];
    }
    const stale = new Set<string>();
    for (const doc of view.documents) {
      for (const p of doc.proposals) {
        if (p.kind === "patch" && p.state === "preview" && !await this.valid(doc, p.id, access)) {
          p.state = "changed";
          p.body = "";
          stale.add(p.id);
        }
      }
    }
    if (stale.size) view.actions = view.actions.filter(a => !stale.has(a.actionId));
    check(access.auth.revision === (await this.client.call("auth")).revision, "授权已改变，请刷新");
    check(!this.closing, "脉络正在关闭");
    this.cachedActions = view.actions;
    return { ...view, options: access.options };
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
      options: { enabled: false, revision: 0, provider: "", model: "", projects: [], mail: [],
        selection: structuredClone(emptySelection), unavailable: "脉络正在关闭" },
      documents: [], actions: [], coverage: [],
    };
  }
  async documents() { return (await this.project()).documents.filter(d => d.status === "current"); }
  async actions() { return (await this.project()).actions; }
  async checkPreview(id: string, revision: number, proposal: string) {
    const access = await this.access();
    const doc = (await this.client.call("view")).documents.find(d => d.id === id);
    const valid = !!doc && access.enabled && doc.revision === revision && await this.valid(doc, proposal, access);
    if (!valid && this.cachedActions.some(a => a.actionId === proposal)) {
      this.cachedActions = this.cachedActions.filter(a => a.actionId !== proposal);
      this.notify("preview-invalid");
    }
    return { valid, message: valid ? "已核对当前版本，仅供审阅" : "文件、范围或依据已变，预览已失效" };
  }
  private async canRead() { check((await this.access()).enabled, "脉络已停用"); }
  async history(id: string) { await this.canRead(); return this.client.call("history", id); }
  async inspect(id: string, ref: string) { await this.canRead(); return this.client.call("inspect", id, ref); }
  private async changed(reason: string) {
    try { await this.refresh(); }
    catch { this.cachedActions = []; }
    this.notify(reason);
  }
  async edit(input: CoreEdit) {
    await this.canRead();
    const v = await this.client.call("edit", input);
    await this.changed("edit");
    return v;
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
  async run() {
    check(!this.current && !this.opening, "脉络正在更新");
    this.opening = true;
    const epoch = this.epoch;
    try {
      const access = await this.access();
      check(epoch === this.epoch, "任务已取消");
      check(!access.options.unavailable, access.options.unavailable || "模型未配置");
      check(access.auth.bindings.length > 0, access.options.scopeIssue || "请先保存读取范围");
      const session = new ReadSession(this.rt, access, this.captureIndex);
      this.current = session;
      try { return await this.client.call("begin", session.token, access.options.model, access.auth.revision); }
      finally {
        session.close();
        this.current = undefined;
        await this.changed("finished");
      }
    } finally { this.opening = false; }
  }
  async cancel() {
    this.epoch++;
    const done = this.client.call("cancel");
    this.current?.close();
    await done;
  }

  // Backup callbacks execute while the configuration store is locked. Never re-enter that lock.
  async snapshot() { return this.client.call("backup"); }
  async restore(value: CoreBackup) { return this.client.call("restore", value); }
}
