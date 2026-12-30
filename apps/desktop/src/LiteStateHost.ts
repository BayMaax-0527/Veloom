import {
  type Authorization,
  type Binding,
  check,
  clearIdentity,
  emptySelection,
  FORMAT,
  hash,
  iso,
  key,
  selectionSchema,
  unique,
} from "@veloom/context-loom/core/Contracts";
import { CoreDatabase } from "@veloom/context-loom/core/Database";
import { deliveryGuards, restoreDeliveryGuards } from "@veloom/context-loom/core/DeliveryGuards";
import { forgetInTransaction, sourceImpact, type ClearImpact } from "@veloom/context-loom/core/Forget";
import { verifiedModels } from "@veloom/context-loom/core/ModelScope";
import {
  controlPulse,
  discardPulse,
  newPulseBatch,
  pulseContext,
  pulseCursor,
  pulsePriorities,
  resetPulse,
  settlePulse,
  type PulseCommand,
  type WakePlan,
} from "@veloom/context-loom/core/Pulse";
import { parseSnapshot, type CoreBackup } from "@veloom/context-loom/core/SnapshotSchema";
import type { CoreProgress, EventQuota, RunTrigger, SourceEvent } from "@veloom/shared/LoomCoreTypes.js";
import { exportOrigins, recordExportOrigin } from "./CoreExportOrigins.js";

const CLEAR_PREFIX = "clear:v1:";

export interface LiteStateApi {
  auth(): Promise<Authorization>;
  authorize(input: Authorization, expected: number): Promise<Authorization>;
  pulse(command: PulseCommand): Promise<WakePlan>;
  priorities(batch?: {
    runId: string;
    revision: number;
    trigger: RunTrigger;
    targets?: string[];
    clock: boolean;
  }): Promise<{
    charge?: boolean;
    eventQuota?: EventQuota;
    sourceEvents?: SourceEvent[];
    retryEvents?: SourceEvent[];
    cursor: number;
    priority?: Record<string, string[]>;
  }>;
  settled(
    run: CoreProgress,
    cursor?: number,
    judgment?: { confirmed: string[]; clock: boolean }
  ): Promise<void>;
  exportOrigins(): Promise<string[]>;
  recordExportOrigin(digest: string): Promise<void>;
  clearWatermarks(): Promise<Record<string, number>>;
  guardKeys(): Promise<string[]>;
  impact(sources: string[], revision: number): Promise<ClearImpact>;
  forget(authorization: Authorization, impact: ClearImpact): Promise<void>;
  resetClear(source: string, revision: number): Promise<void>;
  backup(): Promise<CoreBackup>;
  restore(snapshot: CoreBackup, hasLite?: boolean): Promise<string>;
  cancel(): Promise<void>;
  interruptRun(): Promise<void>;
}

export type LiteStateClient = Pick<LiteStateHost, "call" | "close">;

/**
 * In-process metadata store for Loomi (`auth`, pulse schedule, `exportOrigins`,
 * clear watermarks, `deliveryGuards`, and backup profile).
 */
export class LiteStateHost {
  readonly db: CoreDatabase;
  private closed = false;
  private active?: NonNullable<Parameters<LiteStateApi["priorities"]>[0]> & {
    pulseCursor: number;
    focus?: string[];
    charge?: boolean;
  };

  constructor(root: string) {
    this.db = new CoreDatabase(root);
  }

  private pulseHost() {
    return { db: this.db, now: () => Date.now() };
  }

  private authorize(input: Authorization, expected: number): Authorization {
    const selection = selectionSchema.parse(input.selection);
    const bindings = [...input.bindings].sort((a: Binding, b: Binding) => a.source.localeCompare(b.source));
    check(unique(bindings.map((b) => b.source)).length === bindings.length, "来源重复");
    return this.db.tx(() => {
      const old = this.db.auth;
      check(input.revision === expected && expected === old.revision, "授权范围已经变化，请重新打开设置");
      const models = verifiedModels(input);
      const next: Authorization = {
        selection,
        ...(models ? { models } : {}),
        engine: input.engine,
        revision: expected,
        bindings,
        ...(input.automaticEngine ? { automaticEngine: input.automaticEngine } : {}),
      };
      if (hash(old) === hash(next)) return old;
      this.db.set("auth", { ...next, revision: expected + 1 });
      resetPulse(this.db, Date.now(), old);
      return this.db.auth;
    });
  }

  private clearWatermarks(): Record<string, number> {
    return Object.fromEntries(
      this.db.sql
        .prepare(
          "SELECT id,value FROM meta WHERE id GLOB 'clear:v1:*' OR id GLOB 'taskClearedAt:*' OR id='captureClearedAt' OR id GLOB 'forget:*'"
        )
        .all()
        .flatMap(({ id, value }) => {
          const v = JSON.parse(String(value));
          const events: Array<[string, number]> = Array.isArray(v?.events)
            ? v.events.map(([stamp, , , until]: [string, unknown, unknown, number]) => [
                "event:" + String(id).slice(CLEAR_PREFIX.length) + ":" + stamp,
                until,
              ])
            : [];
          const at = typeof v === "number" ? v : v?.at;
          if (Number.isFinite(at)) events.push([String(id), at]);
          return events;
        })
    );
  }

  private makeBackup(): CoreBackup {
    const takenAt = iso(Date.now());
    const { name, role, rules } = this.db.auth.selection;
    const guards = deliveryGuards(this.db);
    const data = {
      format: FORMAT as typeof FORMAT,
      takenAt,
      ...(guards.length ? { deliveryGuards: guards } : {}),
      profile: { name, role, rules },
    };
    return parseSnapshot({ data, digest: hash(data) });
  }

  private restoreBackup(backup: CoreBackup, hasLite?: boolean): string {
    const { data } = parseSnapshot(backup);
    return this.db.tx(() => {
      restoreDeliveryGuards(this.db, data.deliveryGuards ?? []);
      if (data.lite || hasLite) {
        const old = this.db.auth;
        const next: Authorization = {
          selection: { ...emptySelection, ...data.profile },
          bindings: [],
          engine: "",
          revision: old.revision,
        };
        if (hash(old) !== hash(next)) {
          this.db.set("auth", { ...next, revision: old.revision + 1 });
          resetPulse(this.db, Date.now(), old);
        }
        return "已恢复备份中的记忆，保留本机已有记录。历史内容可检索、供推演参考。外部访问和执行仍需有效授权。";
      }
      return "已恢复备份中的安全防重记录，保留本机当前脉络授权与状态。";
    });
  }

  async call<K extends keyof LiteStateApi>(
    operation: K,
    ...args: Parameters<LiteStateApi[K]>
  ): Promise<Awaited<ReturnType<LiteStateApi[K]>>> {
    check(!this.closed, "脉络已关闭");
    switch (operation) {
      case "auth":
        return this.db.auth as Awaited<ReturnType<LiteStateApi[K]>>;
      case "authorize":
        return this.authorize(args[0] as Authorization, args[1] as number) as Awaited<
          ReturnType<LiteStateApi[K]>
        >;
      case "pulse":
        return controlPulse(this.pulseHost(), args[0] as PulseCommand) as Awaited<
          ReturnType<LiteStateApi[K]>
        >;
      case "priorities": {
        const now = Date.now();
        const cursor = pulseCursor(this.db);
        const context = pulseContext(this.db, now);
        const batch = args[0] as Parameters<LiteStateApi["priorities"]>[0];
        let charge: boolean | undefined;
        if (batch) {
          check(batch.revision === this.db.auth.revision, "后台范围已改变");
          const focus = batch.clock ? [...new Set(context.retryEvents?.map((e) => e.source))] : batch.targets;
          if (!batch.clock && focus) charge = newPulseBatch(this.db, focus, now);
          this.active = { ...batch, focus, pulseCursor: cursor, charge };
        }
        return {
          ...context,
          cursor,
          charge,
          priority: pulsePriorities(this.db, now),
        } as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "settled": {
        const result = args[0] as CoreProgress;
        const cursor = args[1] as number | undefined;
        const active = this.active;
        if (active && active.runId !== result.runId) return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
        this.active = undefined;
        if (result.status !== "cancelled" && result.scopeRevision === this.db.auth.revision) {
          this.db.tx(() =>
            settlePulse(
              this.db,
              { trigger: result.trigger, pulseCursor: cursor, focus: active?.focus, charge: active?.charge },
              result,
              Date.now(),
              new Set(result.sources?.filter((x) => x.status === "complete").map((x) => x.source)),
              args[2] as { confirmed: string[]; clock: boolean } | undefined
            )
          );
        }
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "exportOrigins":
        return exportOrigins(this.db) as Awaited<ReturnType<LiteStateApi[K]>>;
      case "recordExportOrigin":
        recordExportOrigin(this.db, args[0] as string);
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      case "clearWatermarks":
        return this.clearWatermarks() as Awaited<ReturnType<LiteStateApi[K]>>;
      case "guardKeys":
        return deliveryGuards(this.db) as Awaited<ReturnType<LiteStateApi[K]>>;
      case "impact": {
        const sources = args[0] as string[];
        const revision = args[1] as number;
        return sourceImpact(this.db, sources, revision) as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "forget": {
        const next = args[0] as Authorization;
        const impact = args[1] as ClearImpact;
        const now = Date.now();
        this.db.tx(() => {
          const old = this.db.auth;
          const removed = old.bindings.filter((b) => impact.sources.includes(b.source));
          forgetInTransaction(this.db, removed, impact, now);
          const models = verifiedModels(next);
          this.db.set("auth", {
            selection: selectionSchema.parse(next.selection),
            ...(models ? { models } : {}),
            engine: next.engine,
            revision: impact.revision + 1,
            bindings: [...next.bindings].sort((a, b) => a.source.localeCompare(b.source)),
            ...(next.automaticEngine ? { automaticEngine: next.automaticEngine } : {}),
          });
          resetPulse(this.db, now, old);
        });
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "resetClear": {
        const source = args[0] as string;
        const revision = args[1] as number;
        this.db.tx(() => {
          const auth = this.db.auth;
          check(auth.revision === revision, "该来源的授权已改变，请刷新后再试");
          const target = auth.bindings.find((b) => b.source === source);
          check(target, "该来源尚未授权，无法重置清除记录");
          const cid = clearIdentity(target);
          this.db.run("DELETE FROM meta WHERE id=?", CLEAR_PREFIX + cid);
          this.db.run("DELETE FROM meta WHERE id=?", "clearedCalendarCandidates:" + cid);
          this.db.run("DELETE FROM meta WHERE id=?", "taskClearedAt:" + cid);
          for (const b of auth.bindings.filter((x) => clearIdentity(x) === cid)) {
            this.db.run("DELETE FROM meta WHERE id=?", "forget:" + key(b.source, b.fingerprint));
            if (b.category === "capture") this.db.run("DELETE FROM meta WHERE id=?", "captureClearedAt");
          }
        });
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "backup":
        return this.makeBackup() as Awaited<ReturnType<LiteStateApi[K]>>;
      case "restore":
        return this.restoreBackup(args[0] as CoreBackup, args[1] as boolean | undefined) as Awaited<
          ReturnType<LiteStateApi[K]>
        >;
      case "cancel": {
        const active = this.active;
        this.active = undefined;
        this.db.tx(() => {
          const now = Date.now();
          if (active) {
            if (active.trigger !== "manual" && active.trigger !== "retry") discardPulse(this.db, active, now);
            return;
          }
          // The user may cancel while the scheduler is still opening a run.
          const revision = this.db.auth.revision;
          const { batch } = controlPulse({ db: this.db, now: () => now }, { op: "view", revision });
          if (batch)
            discardPulse(
              this.db,
              { revision, trigger: batch.trigger, focus: batch.targets, pulseCursor: pulseCursor(this.db) },
              now
            );
        });
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      }
      case "interruptRun":
        this.active = undefined;
        return undefined as Awaited<ReturnType<LiteStateApi[K]>>;
      default:
        throw new Error("不支持的脉络状态命令: " + String(operation));
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
