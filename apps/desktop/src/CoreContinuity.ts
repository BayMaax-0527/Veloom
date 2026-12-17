import type {
  BackgroundStatus,
  CoreProgress,
  RunTrigger,
} from "../../../packages/shared/src/LoomCoreTypes.js";
import type { Binding } from "../../../packages/context-loom/src/core/Contracts.js";
import { check, hash, iso, key, requireItem } from "../../../packages/context-loom/src/core/Contracts.js";
import {
  backgroundAllowed,
  type PulseCommand,
  type WakePlan,
} from "../../../packages/context-loom/src/core/Pulse.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";
import { budget, CoreBudgetError, type Access } from "./CoreAccess.js";
import { connectorChanges, grantForBinding } from "./CoreConnectors.js";
import { projectSignals } from "./CoreSources.js";
import type { MainRuntime } from "./MainRuntime.js";

export interface BackgroundPort {
  access(): Promise<Access>;
  pulse(command: PulseCommand): Promise<WakePlan>;
  run(trigger: RunTrigger, sources: string[] | undefined, revision: number): Promise<CoreProgress>;
  busy(): boolean;
  notify(): Promise<void>;
  due?(access: Access): Promise<boolean>;
  digest?(access: Access, at: number): boolean;
  statusChanged?(): void;
}

export const stopped: BackgroundStatus = { running: false, independent: false, waiting: 0 };

/** Timers only wake up the durable worker queue. A renderer or a plugin cannot inject these events. */
export class CoreContinuity {
  private readonly windows: import("./CoreConnectorRows.js").MetadataWindows = new Map();
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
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
    const diff =
      this.status.running !== status.running ||
      this.status.independent !== status.independent ||
      this.status.waiting !== status.waiting ||
      this.status.issue !== status.issue ||
      this.status.userPaused !== status.userPaused ||
      this.status.pausedUntil !== status.pausedUntil;
    this.status = status;
    if (diff) {
      this.port.statusChanged?.();
      this.rt.refreshTray?.();
    }
  }
  private reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.windows.clear();
    this.bindings = [];
    this.allowEvents = false;
    this.stamp = "";
    this.revision = -1;
    this.changed(stopped);
  }
  interrupt() {
    this.controller?.abort();
    this.controller = undefined;
  }

  async sync(access: Access) {
    const { auth, enabled } = access;
    if (this.closed || !enabled || !auth.selection.automation) {
      this.reset();
      return;
    }
    const stamp = hash(auth);
    if (this.stamp === stamp) return;
    this.reset();
    this.stamp = stamp;
    this.revision = auth.revision;
    let plan: WakePlan;
    try {
      plan = await this.port.pulse({ op: "view", revision: auth.revision });
    } catch (error) {
      if (this.stamp === stamp) this.reset();
      throw error;
    }
    if (this.stamp !== stamp || this.closed) return;
    this.changed(plan.status);
    if (!backgroundAllowed(auth)) return;
    this.bindings = auth.bindings.filter((b) => !auth.selection.paused?.includes(b.source));
    this.allowEvents = auth.selection.automation.events;
    this.wake(3000);
  }
  private wake(delay = 30000) {
    if (this.closed || this.revision < 0 || !this.bindings.length) return;
    clearTimeout(this.timer);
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

  // A report-only grant has no source checks to perform between reports.
  // Re-evaluate on a bounded interval for system clock and time-zone changes.
  private waitForReport(time: string) {
    const now = Date.now();
    const next = new Date(now);
    const [hours, minutes] = time.split(":").map(Number);
    next.setHours(hours, minutes, 0, 0);
    if (+next <= now) next.setDate(next.getDate() + 1);
    this.wake(Math.min(+next - now, 15 * 60000));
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
    void this.port
      .pulse({
        op: "note",
        source: b.source,
        reason,
        object: key(reason, id),
        version: key(b.source, id),
        revision,
      })
      .then((plan) => {
        if (this.closed || this.revision !== revision) return;
        this.changed(plan.status);
        if (this.status.running && this.status.waiting && !this.timer) this.wake(21000);
      })
      .catch(() => {});
  }

  nudgeWorkspace() {
    if (!this.allowEvents || this.closed || this.rt.isQuitting || !this.status.running) return;
    if (!this.bindings.some((b) => b.category === "workspace")) return;
    this.wake(2500);
  }

  async control(op: "pause" | "resume" | "stop") {
    this.interrupt();
    if (this.revision < 0) return;
    const result = await this.port.pulse({ op, revision: this.revision });
    if (op === "stop") this.reset();
    else {
      this.changed(result.status);
      this.wake(500);
    }
  }
  private async signals(access: Access, b: Binding, signal: AbortSignal, lower?: string) {
    const until = iso(Date.now());
    const guard = async () => {
      signal.throwIfAborted();
      const checkAccess = await this.port.access();
      signal.throwIfAborted();
      check(checkAccess.enabled && hash(checkAccess.auth) === hash(access.auth), "事件监听授权已变更");
      budget(this.rt);
    };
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
    check((b.category === "cli" || b.category === "mcp") && b.signals, "不支持的变化来源");
    const grant = grantForBinding(b, access.auth.selection.connectors ?? []);
    return connectorChanges(this.rt, b, grant, until, signal, guard, this.windows, lower);
  }

  private async tick() {
    if (this.port.busy() || this.rt.isQuitting || this.closed || !this.bindings.length) return;
    const controller = (this.controller = new AbortController());
    const revision = this.revision;
    const { signal } = controller;
    try {
      const access = await this.port.access();
      signal.throwIfAborted();
      if (!access.enabled || !backgroundAllowed(access.auth) || hash(access.auth) !== this.stamp) {
        await this.sync(access);
        return;
      }
      signal.throwIfAborted();
      const peek = () => this.port.pulse({ op: "view", revision });
      const plan = await peek();
      signal.throwIfAborted();
      this.changed(plan.status);
      if (!plan.status.running || isWithinQuietHours(this.rt.cachedPreferences.quietHours)) return;
      const automation = access.auth.selection.automation!;
      const reportOnly = automation.digestTime && !automation.events && automation.cadence === "manual";
      const publishDueDigest = async () => {
        if (plan.digestAt === undefined) return false;
        if (!this.port.digest?.(access, plan.digestAt)) return false;
        await this.port.pulse({ op: "digested", revision, at: plan.digestAt });
        signal.throwIfAborted();
        return true;
      };
      if (reportOnly) {
        await publishDueDigest();
        return this.waitForReport(automation.digestTime!);
      }
      if (automation.notifications && !automation.digestTime) await this.port.notify();
      signal.throwIfAborted();
      if (this.port.busy()) return;
      try {
        budget(this.rt);
        check(!access.options.unavailable, "模型不可用");
      } catch (error) {
        await publishDueDigest();
        const deferred = await this.port.pulse({ op: "defer", revision });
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
      let ran = false;
      if (plan.batch) {
        try {
          await this.port.run(plan.batch.trigger, plan.batch.targets, revision);
        } catch {
          if (!signal.aborted) await this.port.pulse({ op: "defer", revision });
        }
        signal.throwIfAborted();
        if (this.closed || this.rt.isQuitting || this.port.busy()) return;
        await publishDueDigest();
      } else {
        ran = Boolean(await this.port.due?.(access));
        signal.throwIfAborted();
        if (this.closed || this.rt.isQuitting || this.port.busy()) return;
        await publishDueDigest();
        if (ran) return;
        for (const source of plan.poll) {
          signal.throwIfAborted();
          if (this.port.busy()) break;
          const b = requireItem(access.auth.bindings.find((candidate) => candidate.source === source));
          try {
            const timed = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
            const set = await this.signals(access, b, timed, plan.from?.[source]);
            timed.throwIfAborted();
            await this.port.pulse({ op: "snapshot", source, revision, set });
          } catch {
            signal.throwIfAborted();
            await this.port.pulse({ op: "failure", source, revision });
          }
        }
      }
      signal.throwIfAborted();
      const latest = await peek();
      if (!signal.aborted) this.changed(latest.status);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (controller === this.controller) this.controller = undefined;
    }
  }

  async suspend() {
    this.reset();
    await this.ticking;
  }

  async close() {
    this.closed = true;
    this.reset();
    // A running pipeline is stopped by the owner before awaiting this drain.
    await this.ticking;
  }
}
