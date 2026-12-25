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
} from "@veloom/context-loom/core/Pulse";
import { parseSnapshot, type CoreBackup, type Personal } from "@veloom/context-loom/core/SnapshotSchema";
import type { CoreProgress } from "@veloom/shared/LoomCoreTypes.js";
import type { DeliveryReceipt } from "@veloom/shared/LoomDelivery.js";
import { exportOrigins, recordExportOrigin } from "./CoreExportOrigins.js";
import type { WireApi } from "./CoreWire.js";

const DAY_MS = 86_400_000;
const CLEAR_PREFIX = "clear:v1:";

/**
 * Lightweight in-process metadata store for Loomi / Loom Lite (`auth`, `pulse:v1`,
 * `exportOrigins`, `clearWatermarks`, `deliveryGuards`, `personal` handover).
 * Eliminates spawning a permanent 4 MB `CoreWorker` V8 isolate thread on startup while
 * preserving 100% compatibility with `state.sqlite` format and `CoreWorkerClient.call`.
 */
export class LiteStateHost {
  readonly db: CoreDatabase;
  private closed = false;
  private active?: NonNullable<Parameters<WireApi["priorities"]>[0]> & {
    pulseCursor: number;
    focus?: string[];
    charge?: boolean;
  };

  constructor(root: string) {
    this.db = new CoreDatabase(root);
  }

  private pulseAdapter() {
    return { db: this.db, now: () => Date.now() } as never;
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

  private retiredDeliveries(): DeliveryReceipt[] {
    const list: DeliveryReceipt[] = [];
    const cutoff = Date.now() - 31 * DAY_MS;
    const retiredDetail = (status: DeliveryReceipt["status"], onlyIfPending?: boolean): string => {
      if (onlyIfPending && status === "changed") return "未能确认仍未交，或审阅依据已变化。未发送。";
      switch (status) {
        case "authorized":
          return "已授权，等待执行。";
        case "attempting":
          return "正在提交，请等待或核对结果。";
        case "accepted":
          return "目标系统已受理，请核对最终结果。";
        case "verified":
          return "已核对目标结果，确认生效。";
        case "unknown":
          return "结果尚不明确，系统不会自动重发，请先核对。";
        case "rejected":
          return "未执行成功，请查看原因。";
        case "expired":
          return "已超过本次授权时间窗，未执行。";
        case "revoked":
          return "已撤回本次授权，未执行。";
        case "changed":
          return "内容、账户、版本或依据未通过复核，未提交。请更新后重新审阅。";
      }
    };
    for (const row of this.db.sql.prepare("SELECT value FROM meta WHERE id GLOB 'delivery:*'").all()) {
      try {
        const parsed = JSON.parse(String(row.value)) as Partial<
          DeliveryReceipt & {
            pluginDispatch?: boolean;
            onlyIfPending?: boolean;
            stopped?: boolean;
            submitted?: boolean;
          }
        >;
        if (!parsed || typeof parsed.ticket !== "string" || typeof parsed.status !== "string") {
          continue;
        }
        const updatedAtMs = typeof parsed.updatedAt === "string" ? Date.parse(parsed.updatedAt) : NaN;
        if (Number.isFinite(updatedAtMs) && updatedAtMs < cutoff) continue;
        const kind = parsed.kind ?? "draft";
        const status = parsed.status;
        const receipt: DeliveryReceipt = {
          ticket: parsed.ticket,
          item: parsed.item ?? { id: "", revision: 0, proposal: "" },
          kind,
          status,
          notBefore: parsed.notBefore ?? "",
          expiresAt: parsed.expiresAt ?? "",
          updatedAt: parsed.updatedAt ?? "",
          detail: retiredDetail(status, parsed.onlyIfPending),
          ...(parsed.proof ? { proof: parsed.proof } : {}),
          ...(parsed.pluginDispatch && (status === "accepted" || status === "unknown")
            ? { readback: "manual" as const }
            : {}),
        };
        if (parsed.onlyIfPending && parsed.pendingSubject) {
          receipt.pendingSubject = parsed.pendingSubject;
        }
        if (parsed.stopped && parsed.submitted === false && kind === "draft") {
          receipt.amendment = {};
          receipt.detail = "原稿未提交，不会重试。需要继续时，请修改回信正文后重新审阅。";
        }
        list.push(receipt);
      } catch {
        /* ignore malformed legacy row */
      }
    }
    return list;
  }

  private makeBackup(): CoreBackup {
    const takenAt = iso(Date.now());
    const { name, role, rules } = this.db.auth.selection;
    const personal = this.db
      .items<Personal>("SELECT data FROM personal ORDER BY id")
      .filter((item) => item.status !== "deleted");
    const guards = deliveryGuards(this.db);
    const data = {
      format: FORMAT as typeof FORMAT,
      takenAt,
      entries: [],
      personal,
      ...(guards.length ? { deliveryGuards: guards } : {}),
      profile: { name, role, rules },
    };
    return parseSnapshot({ data, digest: hash(data) });
  }

  private restoreBackup(backup: CoreBackup, hasLite?: boolean): string {
    const { data } = parseSnapshot(backup);
    return this.db.tx(() => {
      restoreDeliveryGuards(this.db, data.deliveryGuards ?? []);
      for (const item of data.personal) {
        if (item.status !== "deleted") {
          this.db.run("INSERT OR IGNORE INTO personal VALUES(?,?)", item.id, JSON.stringify(item));
        }
      }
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
      const hadLegacyMatters = (data.entries?.length ?? 0) > 0 || (data.library?.length ?? 0) > 0;
      return hadLegacyMatters
        ? "该备份来自旧版脉络格式，不含精简版脉络快照：已恢复待办与防重复执行记录，保留本机当前脉络状态与授权；旧版历史事项未导入。"
        : "已恢复备份中的待办与安全防重记录，保留本机当前脉络授权与状态。";
    });
  }

  async call<K extends keyof WireApi>(
    operation: K,
    ...args: Parameters<WireApi[K]>
  ): Promise<Awaited<ReturnType<WireApi[K]>>> {
    check(!this.closed, "脉络已关闭");
    switch (operation) {
      case "auth":
        return this.db.auth as Awaited<ReturnType<WireApi[K]>>;
      case "authorize":
        return this.authorize(args[0] as Authorization, args[1] as number) as Awaited<ReturnType<WireApi[K]>>;
      case "pulse":
        return controlPulse(this.pulseAdapter(), args[0] as PulseCommand) as Awaited<ReturnType<WireApi[K]>>;
      case "priorities": {
        const now = Date.now();
        const cursor = pulseCursor(this.db);
        const context = pulseContext(this.db, now);
        const batch = args[0] as Parameters<WireApi["priorities"]>[0];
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
        } as Awaited<ReturnType<WireApi[K]>>;
      }
      case "settled": {
        const result = args[0] as CoreProgress;
        const cursor = args[1] as number | undefined;
        const active = this.active;
        if (active && active.runId !== result.runId) return undefined as Awaited<ReturnType<WireApi[K]>>;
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
        return undefined as Awaited<ReturnType<WireApi[K]>>;
      }
      case "exportOrigins":
        return exportOrigins(this.db) as Awaited<ReturnType<WireApi[K]>>;
      case "recordExportOrigin":
        recordExportOrigin(this.db, args[0] as string);
        return undefined as Awaited<ReturnType<WireApi[K]>>;
      case "clearWatermarks":
        return this.clearWatermarks() as Awaited<ReturnType<WireApi[K]>>;
      case "guardKeys":
        return deliveryGuards(this.db, true) as Awaited<ReturnType<WireApi[K]>>;
      case "handover":
        return this.db.tx(() => {
          const nowIso = iso(Date.now());
          for (const row of this.db.sql
            .prepare("SELECT id, value FROM meta WHERE id GLOB 'delivery:*'")
            .all()) {
            try {
              const parsed = JSON.parse(String(row.value)) as DeliveryReceipt & { submitted?: boolean };
              if (parsed && (parsed.status === "authorized" || parsed.status === "attempting")) {
                parsed.status = parsed.submitted ? "unknown" : "revoked";
                parsed.updatedAt = nowIso;
                this.db.run("UPDATE meta SET value=? WHERE id=?", JSON.stringify(parsed), String(row.id));
              }
            } catch {
              /* ignore malformed legacy row */
            }
          }
          return this.db.items<Personal>(
            "SELECT data FROM personal WHERE json_extract(data,'$.status')!='deleted'"
          );
        }) as Awaited<ReturnType<WireApi[K]>>;
      case "delivery":
        return { list: this.retiredDeliveries() } as Awaited<ReturnType<WireApi[K]>>;
      case "impact": {
        const sources = args[0] as string[];
        const revision = args[1] as number;
        const saveTo = args[2] as string | undefined;
        const expectedSeal = args[3] as string | undefined;
        return sourceImpact(this.db, sources, revision, saveTo, expectedSeal) as Awaited<
          ReturnType<WireApi[K]>
        >;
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
        return undefined as Awaited<ReturnType<WireApi[K]>>;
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
        return undefined as Awaited<ReturnType<WireApi[K]>>;
      }
      case "backup":
        return this.makeBackup() as Awaited<ReturnType<WireApi[K]>>;
      case "restore":
        return this.restoreBackup(args[0] as CoreBackup, args[1] as boolean | undefined) as Awaited<
          ReturnType<WireApi[K]>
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
          const { batch } = controlPulse({ db: this.db, now: () => now } as never, { op: "view", revision });
          if (batch)
            discardPulse(
              this.db,
              { revision, trigger: batch.trigger, focus: batch.targets, pulseCursor: pulseCursor(this.db) },
              now
            );
        });
        return undefined as Awaited<ReturnType<WireApi[K]>>;
      }
      case "interruptRun":
        this.active = undefined;
        return undefined as Awaited<ReturnType<WireApi[K]>>;
      default:
        throw new Error("旧版归档命令在精简运行时已停用: " + String(operation));
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
