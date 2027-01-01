import type { Binding, Original } from "@veloom/context-loom/core/Contracts.js";
import { check, hash, iso, key, requireItem } from "@veloom/context-loom/core/Contracts.js";
import {
  automationConfigured,
  backgroundAllowed,
  type PulseCommand,
  type WakePlan,
} from "@veloom/context-loom/core/Pulse.js";
import type { ConnectorChangeSet } from "@veloom/shared/ConnectorReadTypes.js";
import type { BackgroundStatus, CoreProgress, RunTrigger } from "@veloom/shared/LoomCoreTypes.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";
import { type Access, budget, CoreBudgetError } from "./CoreAccess.js";
import { confirmConnectorCapture, connectorChanges, grantForBinding } from "./CoreConnectors.js";
import { mailBinding, mailboxChanges } from "./CoreMail.js";
import { projectSignals } from "./CoreSources.js";
import { ensureFreshMailAccount } from "./MailOAuth.js";
import type { MainRuntime } from "./MainRuntime.js";

export interface BackgroundPort {
  access(): Promise<Access>;
  pulse(command: PulseCommand): Promise<WakePlan>;
  run(trigger: RunTrigger, sources: string[] | undefined, revision: number): Promise<CoreProgress>;
  busy(): boolean;
  notify(): Promise<void>;
  capture?(access: Access, binding: Binding, set: ConnectorChangeSet<Original>): void;
  nextWake?(access: Access): number;
  temporaryWake?(): number;
  alarmWake?(): number;
  alarms?(access: Access): void;
  directDue?(now: number): boolean;
  localTasks?(access: Access): void;
  due?(access: Access, retryJudgment?: boolean): Promise<boolean>;
  digest?(access: Access, at: number): boolean;
  statusChanged?(): void;
}

/** The durable queue changed while opening a run. No service attempt was made. */
export class LoomBatchChanged extends Error {}

export const stopped: BackgroundStatus = { running: false, independent: false, waiting: 0 };

/** Timers only wake up the durable worker queue. A renderer or a plugin cannot inject these events. */
export class CoreContinuity {
  private readonly windows: import("./CoreConnectorRows.js").MetadataWindows = new Map();
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt = Infinity;
  private readonly callbacks = new Set<Promise<void>>();
  private syncing?: Promise<void>;
  private generation = 0;
  private lastClockWake?: number;
  private alarmTimer?: ReturnType<typeof setTimeout>;
  private ringing?: Promise<void>;
  private alarmRevision = 0;
  private alarmsEnabled = false;
  private controller?: AbortController;
  private listeners?: AbortController;
  private readonly connected = new Set<string>();
  private localClock = false;
  private ticking?: Promise<void>;
  private stamp = "";
  private revision = -1;
  private bindings: Binding[] = [];
  private allowEvents = false;
  private deferred?: { until: string; reason: string };
  status = stopped;
  private closed = false;
  constructor(
    private readonly rt: MainRuntime,
    private readonly port: BackgroundPort
  ) {}

  private changed(status: BackgroundStatus) {
    // A pulse refresh or a new capture must not hide why this same hold is active.
    if (this.deferred && status.pausedUntil === this.deferred.until) {
      status = { ...status, issue: this.deferred.reason };
    } else this.deferred = undefined;
    if (!status.running) this.stopListeners();
    const diff =
      this.status.running !== status.running ||
      this.status.independent !== status.independent ||
      this.status.waiting !== status.waiting ||
      this.status.issue !== status.issue ||
      this.status.eventQuota?.remaining !== status.eventQuota?.remaining ||
      this.status.userPaused !== status.userPaused ||
      this.status.pausedUntil !== status.pausedUntil;
    this.status = status;
    if (diff) {
      this.port.statusChanged?.();
      this.rt.refreshTray?.();
    }
  }
  private reset() {
    this.generation++;
    this.lastClockWake = undefined;
    this.syncing = undefined;
    clearTimeout(this.alarmTimer);
    this.alarmsEnabled = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.interrupt();
    this.localClock = false;
    this.windows.clear();
    this.bindings = [];
    this.allowEvents = false;
    this.stamp = "";
    this.revision = -1;
    this.changed(stopped);
  }
  private stopListeners() {
    this.connected.clear();
    this.listeners?.abort();
    this.listeners = undefined;
  }

  interrupt() {
    this.alarmRevision++;
    this.stopListeners();
    this.controller?.abort();
    this.controller = undefined;
  }

  clearDeferred() {
    this.deferred = undefined;
    this.stamp = "";
  }

  private track(task: Promise<void>) {
    this.callbacks.add(task);
    return task.finally(() => this.callbacks.delete(task));
  }

  async sync(access: Access) {
    const { auth, enabled } = access;
    if (this.closed || !enabled || !auth.selection.automation) {
      this.reset();
      return;
    }
    const localClock = Number.isFinite(this.port.temporaryWake?.());
    const stamp = hash(auth);
    if (this.stamp === stamp && this.localClock === localClock) {
      if (this.syncing) return this.syncing;
      this.armAlarm();
      return;
    }
    this.reset();
    this.stamp = stamp;
    this.localClock = localClock;
    this.revision = auth.revision;
    const current = this.generation;
    this.syncing = this.track(this.loadPlan(access, current)).finally(() => {
      if (current === this.generation) this.syncing = undefined;
    });
    return this.syncing;
  }

  private async loadPlan(access: Access, current: number) {
    const { auth } = access;
    const localClock = this.localClock;
    let plan: WakePlan;
    try {
      plan = await this.port.pulse({ op: "view", revision: auth.revision, localClock });
    } catch (error) {
      if (current === this.generation) this.reset();
      throw error;
    }
    if (current !== this.generation || this.closed) return;
    this.changed(plan.status);
    this.alarmsEnabled = automationConfigured(auth.selection.automation);
    this.armAlarm();
    if (!backgroundAllowed(auth, localClock)) return;
    this.bindings = auth.bindings.filter((b) => !auth.selection.paused?.includes(b.source));
    this.allowEvents = auth.selection.automation!.events;
    this.wake(Math.max(1, Math.min(3000, this.deadline(access) - Date.now())));
  }
  // A slow model, a busy collector or a budget hold cannot own the alarm
  // timer. Re-read the durable pause and the live scope before a local commit.
  private armAlarm(retry = false) {
    clearTimeout(this.alarmTimer);
    if (this.closed || this.rt.isQuitting || !this.alarmsEnabled || this.ringing) return;
    const at = this.port.alarmWake?.() ?? Infinity;
    if (!Number.isFinite(at)) return;
    const delay = at - Date.now();
    this.alarmTimer = setTimeout(
      () => {
        if (this.closed || this.rt.isQuitting || !this.alarmsEnabled) return;
        this.ringing = this.checkAlarm()
          .catch(() => {
            if (!this.closed && this.stamp)
              this.changed({ ...this.status, issue: "到期提醒暂未送达，稍后重试" });
          })
          .finally(() => {
            this.ringing = undefined;
            this.armAlarm(true);
          });
      },
      delay <= 0 && retry ? 30000 : Math.max(1, Math.min(delay, 30000))
    ).unref();
  }

  private async checkAlarm() {
    if ((this.port.alarmWake?.() ?? Infinity) > Date.now()) return;
    const token = this.alarmRevision;
    const access = await this.port.access();
    if (token !== this.alarmRevision || this.closed || this.rt.isQuitting) return;
    if (!access.enabled || hash(access.auth) !== this.stamp) return this.sync(access);
    const { status } = await this.port.pulse({
      op: "view",
      revision: this.revision,
      localClock: this.localClock,
    });
    if (token === this.alarmRevision) this.deliverAlarm(access, status);
  }

  private deliverAlarm(access: Access, status: BackgroundStatus) {
    if (
      !this.alarmsEnabled ||
      this.closed ||
      this.rt.isQuitting ||
      status.userPaused ||
      isWithinQuietHours(this.rt.cachedPreferences.quietHours) ||
      (this.port.alarmWake?.() ?? Infinity) > Date.now()
    )
      return;
    this.port.alarms?.(access);
  }

  private wake(delay = 30000) {
    if (this.closed || this.revision < 0 || (!this.bindings.length && !this.localClock)) return;
    const at = Date.now() + delay;
    if (this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.ticking) {
        this.wake();
        return;
      }
      this.ticking = this.tick()
        .catch(() => {
          if (!this.closed && this.stamp)
            this.changed({ ...this.status, issue: "后台更新暂时中断，已保留断点" });
        })
        .finally(() => {
          this.ticking = undefined;
          if (!this.timer) this.wake();
        });
    }, delay).unref();
  }

  private deadline(access: Access) {
    return Math.min(this.port.nextWake?.(access) ?? Infinity, this.port.temporaryWake?.() ?? Infinity);
  }

  // Explicit clock tasks are independent of the report schedule.
  // Re-evaluate on a bounded interval for system clock and time-zone changes.
  private waitForReport(time: string) {
    const now = Date.now();
    const next = new Date(now);
    const [hours, minutes] = time.split(":").map(Number);
    next.setHours(hours, minutes, 0, 0);
    if (+next <= now) next.setDate(next.getDate() + 1);
    this.wake(Math.min(+next - now, this.port.directDue ? 30000 : 15 * 60000));
  }

  record(reason: "capture" | "chat", accountOrDomain: string, id: string) {
    // These sources have no metadata poll to catch up on resume. A timed hold blocks
    // reads, but the worker can still coalesce opaque IDs under the same live grant.
    if (
      !id ||
      !this.allowEvents ||
      this.closed ||
      this.rt.isQuitting ||
      (!this.status.running && !this.status.pausedUntil)
    )
      return;
    const b = this.bindings.find(
      (b) => b.category === reason && (reason === "capture" ? b.domain : b.account) === accountOrDomain
    );
    if (!b) return;
    const revision = this.revision;
    const generation = this.generation;
    void this.track(
      this.port
        .pulse({
          op: "note",
          source: b.source,
          reason,
          object: key(reason, id),
          version: key(b.source, id),
          revision,
        })
        .then((plan) => {
          if (this.closed || this.generation !== generation) return;
          this.changed(plan.status);
          if (this.status.running && this.status.waiting) this.wake(21000);
        })
    ).catch(() => {});
  }

  nudgeWorkspace() {
    if (!this.allowEvents || this.closed || this.rt.isQuitting || !this.status.running) return;
    if (!this.bindings.some((b) => b.category === "workspace")) return;
    this.wake(2500);
  }

  async control(op: "pause" | "resume" | "stop") {
    this.interrupt();
    if (this.revision < 0) return;
    const result = await this.port.pulse({ op, revision: this.revision, localClock: this.localClock });
    if (op === "stop") this.reset();
    else {
      this.changed(result.status);
      this.armAlarm();
      this.wake(500);
    }
  }
  private async checkGrant(access: Access, signal: AbortSignal) {
    signal.throwIfAborted();
    const live = await this.port.access();
    signal.throwIfAborted();
    check(
      !this.closed &&
        !this.rt.isQuitting &&
        this.status.running &&
        live.enabled &&
        !live.options.unavailable &&
        hash(live.auth) === hash(access.auth),
      "事件监听授权已变更"
    );
    budget(this.rt);
  }
  private async acceptSignal(
    access: Access,
    b: Binding,
    signal: AbortSignal,
    observation: ConnectorChangeSet<Original>,
    push = false
  ) {
    await this.checkGrant(access, signal);
    const { capture, ...set } = observation;
    const revision = access.auth.revision;
    if (capture?.length) {
      const live = await this.port.pulse({ op: "view", revision });
      signal.throwIfAborted();
      check(live.status.running, "后台已暂停");
      if (live.status.eventQuota?.remaining) {
        requireItem(this.port.capture)(access, b, observation);
        confirmConnectorCapture(this.rt, b, observation);
      }
    }
    // No source content is ever copied into the scheduling database.
    const plan = await this.port.pulse({
      op: ["workspace", "mail", "sent"].includes(b.category) || b.signals ? "snapshot" : "probe",
      source: b.source,
      revision,
      set,
      push,
    });
    signal.throwIfAborted();
    this.changed(plan.status);
    if (push && !this.ticking) this.wake(21000);
  }

  private async signals(access: Access, b: Binding, signal: AbortSignal, lower?: string) {
    const until = iso(Date.now());
    const guard = () => this.checkGrant(access, signal);
    if (b.category === "workspace") {
      const project = requireItem(access.options.projects.find((p) => p.id === b.account));
      return projectSignals(
        b,
        project,
        until,
        signal,
        access.excludedRoot,
        access.auth.selection.officeProjectIds?.includes(b.account),
        access.exportOrigins
      );
    }
    const kind = b.category;
    if (kind === "mail" || kind === "sent") {
      const accounts = await this.rt.configStore.listMailAccountsWithSecrets();
      const rawAccount = requireItem(
        accounts.find((a) => a.enabled && mailBinding(a, kind).source === b.source),
        "邮箱授权已更新"
      );
      await guard();
      const account = await ensureFreshMailAccount(this.rt, rawAccount, signal);
      await guard();
      return mailboxChanges(account, b, until, signal);
    }
    check(b.category === "cli" || b.category === "mcp", "不支持的变化来源");
    const grant = grantForBinding(b, access.auth.selection.connectors ?? []);
    const listenerSignal = (this.listeners ??= new AbortController()).signal;
    const quiet = this.rt.cachedPreferences.quietHours;
    const lifecycle = {
      onListening: (active: boolean) => {
        if (listenerSignal.aborted || this.closed) return;
        if (active) this.connected.add(b.source);
        else this.connected.delete(b.source);
      },
      trackListener: (task: Promise<void>) => this.track(task),
    };
    return connectorChanges(this.rt, b, grant, until, signal, guard, this.windows, lower, {
      ...lifecycle,
      listenerSignal,
      revision: access.auth.revision,
      quiet: isWithinQuietHours(quiet),
      quietEnd: quiet?.end,
      eventQuota: this.status.eventQuota,
      guardListener: async () => {
        await this.checkGrant(access, listenerSignal);
        const plan = await this.port.pulse({ op: "view", revision: access.auth.revision });
        listenerSignal.throwIfAborted();
        check(plan.status.running, "后台已暂停");
        return plan.status.eventQuota;
      },
      publish: (set: ConnectorChangeSet<Original>) => this.acceptSignal(access, b, listenerSignal, set, true),
    });
  }

  private async tick() {
    if (this.port.busy() || this.rt.isQuitting || this.closed || (!this.bindings.length && !this.localClock))
      return;
    const controller = (this.controller = new AbortController());
    const revision = this.revision;
    const { signal } = controller;
    let access: Access | undefined;
    try {
      access = await this.port.access();
      signal.throwIfAborted();
      const localClock = Number.isFinite(this.port.temporaryWake?.());
      if (
        !access.enabled ||
        !backgroundAllowed(access.auth, localClock) ||
        localClock !== this.localClock ||
        hash(access.auth) !== this.stamp
      ) {
        await this.sync(access);
        return;
      }
      signal.throwIfAborted();
      const peek = () =>
        this.port.pulse({ op: "view", revision, localClock, connected: [...this.connected] });
      const plan = await peek();
      signal.throwIfAborted();
      this.changed(plan.status);
      this.deliverAlarm(access, plan.status);
      if (!plan.status.running) return;
      const quiet = () => isWithinQuietHours(this.rt.cachedPreferences.quietHours);
      const automation = access.auth.selection.automation!;
      const reportOnly = automation.digestTime && !automation.events && automation.cadence === "manual";
      const publishDueDigest = async () => {
        if (plan.digestAt === undefined || quiet() || !access) return false;
        if (!this.port.digest?.(access, plan.digestAt)) return false;
        await this.port.pulse({ op: "digested", revision, at: plan.digestAt, localClock });
        signal.throwIfAborted();
        return true;
      };
      const direct = this.port.directDue?.(Date.now());
      if (reportOnly && !localClock && !direct && this.deadline(access) > Date.now()) {
        await publishDueDigest();
        if (plan.digestAt !== undefined && quiet()) return;
        return this.waitForReport(automation.digestTime!);
      }
      if (automation.notifications && !automation.digestTime && !quiet()) await this.port.notify();
      signal.throwIfAborted();
      if (this.port.busy()) return;
      try {
        budget(this.rt);
        check(!access.options.unavailable, "模型不可用");
      } catch (error) {
        await publishDueDigest();
        if (!quiet()) this.port.localTasks?.(access);
        const deferred = await this.port.pulse({ op: "defer", revision, localClock });
        signal.throwIfAborted();
        const reason =
          error instanceof CoreBudgetError
            ? error.message
            : access.options.unavailable
              ? "所选模型不可用，已暂停后台更新"
              : "无法核对用量与预算，已暂停后台更新";
        if (deferred.status.pausedUntil) this.deferred = { until: deferred.status.pausedUntil, reason };
        this.changed({ ...deferred.status, issue: reason });
        return;
      }
      const queued = !!plan.batch || !!plan.poll.length;
      const deadline = this.deadline(access);
      // Give collection a turn when the same overdue backlog is still present.
      // A different deadline or a freshly due judgment keeps its own wake-up.
      if (
        (!queued || this.lastClockWake !== deadline || direct || plan.retryJudgment) &&
        (!plan.batch || direct || plan.retryJudgment || deadline <= Date.now()) &&
        (await this.port.due?.(access, plan.retryJudgment))
      ) {
        this.lastClockWake = deadline;
        signal.throwIfAborted();
        await publishDueDigest();
        return;
      }
      this.lastClockWake = undefined;
      if (plan.batch) {
        try {
          await this.port.run(plan.batch.trigger, plan.batch.targets, revision);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof LoomBatchChanged) {
            this.wake(500);
          } else {
            const deferred = await this.port.pulse({ op: "defer", revision, localClock });
            signal.throwIfAborted();
            this.changed(deferred.status);
          }
        }
        signal.throwIfAborted();
        if (this.closed || this.rt.isQuitting || this.port.busy()) return;
        await publishDueDigest();
      } else {
        signal.throwIfAborted();
        if (this.closed || this.rt.isQuitting || this.port.busy()) return;
        await publishDueDigest();
        for (const source of plan.poll) {
          signal.throwIfAborted();
          if (this.port.busy()) break;
          const b = requireItem(access.auth.bindings.find((candidate) => candidate.source === source));
          try {
            const timed = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
            const set = await this.signals(access, b, timed, plan.from?.[source]);
            timed.throwIfAborted();
            await this.acceptSignal(access, b, timed, set);
          } catch {
            signal.throwIfAborted();
            await this.port.pulse({ op: "failure", source, revision, review: true });
          }
        }
      }
      signal.throwIfAborted();
      const latest = await peek();
      if (!signal.aborted) this.changed(latest.status);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (controller === this.controller) {
        this.controller = undefined;
        if (access && this.status.running) {
          const delay = this.deadline(access) - Date.now();
          if (delay > 0 && delay < 30000) this.wake(delay);
        }
      }
    }
  }

  async suspend() {
    this.reset();
    await Promise.allSettled([this.ticking, this.ringing]);
    while (this.callbacks.size) await Promise.allSettled([...this.callbacks]);
  }

  async close() {
    this.closed = true;
    // A running pipeline is stopped by the owner before awaiting this drain.
    await this.suspend();
  }
}
