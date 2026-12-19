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
import { verifiedModels } from "@veloom/context-loom/core/ModelScope";
import {
  controlPulse,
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
    for (const row of this.db.sql.prepare("SELECT value FROM meta WHERE id GLOB 'delivery:*'").all()) {
      try {
        const parsed = JSON.parse(String(row.value)) as DeliveryReceipt;
        if (parsed && typeof parsed.ticket === "string" && typeof parsed.status === "string") {
          list.push(parsed);
        }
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
      }
      return "已恢复备份中的记忆，保留本机已有记录。历史内容可检索、供推演参考。外部访问和执行仍需有效授权。";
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
      case "priorities":
        return {
          cursor: pulseCursor(this.db),
          priority: pulsePriorities(this.db, Date.now()),
        } as Awaited<ReturnType<WireApi[K]>>;
      case "settled": {
        const result = args[0] as CoreProgress;
        const cursor = args[1] as number | undefined;
        if (result.scopeRevision === this.db.auth.revision) {
          this.db.tx(() =>
            settlePulse(
              this.db,
              { trigger: result.trigger, pulseCursor: cursor },
              result,
              Date.now(),
              new Set(result.sources?.filter((x) => x.status === "complete").map((x) => x.source))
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
        const auth = this.db.auth;
        check(auth.revision === revision, "该来源的授权已改变");
        return {
          revision,
          sources,
          originals: 0,
          matters: 0,
          versions: 0,
          notes: 0,
          withheld: 0,
          library: { documents: 0, versions: 0, withheld: { documents: 0, versions: 0 } },
          seal: hash("lite-impact", auth, sources),
        } as Awaited<ReturnType<WireApi[K]>>;
      }
      case "forget": {
        const next = args[0] as Authorization;
        const impact = args[1] as { revision: number; sources: string[]; seal: string };
        const now = Date.now();
        this.db.tx(() => {
          const old = this.db.auth;
          check(
            old.revision === impact.revision && hash("lite-impact", old, impact.sources) === impact.seal,
            "确认期间资料已有变化，请重新检查"
          );
          const removed = old.bindings.filter((b) => impact.sources.includes(b.source));
          const first = removed[0];
          if (first) {
            const cid = clearIdentity(first);
            this.db.set(CLEAR_PREFIX + cid, { at: now, until: now + 30 * DAY_MS });
            if (first.category === "cli" || first.category === "mcp") {
              this.db.set("taskClearedAt:" + cid, now);
            }
            if (first.category === "capture") {
              this.db.set("captureClearedAt", now);
            }
          }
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
      case "cancel":
      case "interruptRun":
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
