import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, hash, type Request } from "../../packages/context-loom/src/core/Contracts.js";
import { CORE_DIRECTORY, CoreDatabase, databasePath } from "../../packages/context-loom/src/core/Database.js";
import type { CoreDocument, CoreProgress } from "../../packages/shared/src/LoomCoreTypes.js";
import type { Group, HistoryPlan } from "./HistoryInput.js";
import type { ModelSource } from "./HistoryModels.js";
import { noticeStateHash, type NoticeObservation, type NotificationMode } from "./HistoryNotices.js";

export interface Attempt {
  stage: Request["stage"];
  chars: number;
  inputHash: string;
  requestHash: string;
  source?: string;
  routeHash: string;
  reportedHash?: string;
  verified?: boolean;
  rejected?: boolean;
  interrupted?: boolean;
  retry: number;
  elapsedMs: number;
  inputTokens?: number;
  outputTokens?: number;
  tokens?: number;
  errorHash?: string;
}
export interface SealedDay {
  day: number;
  until: string;
  status: CoreProgress["status"] | "suspended";
  sliceHash: string;
  visibleHash: string;
  changes: number;
  visible: number;
  origins: string[];
  newlyRead: number;
  reused: number;
  inputGaps: number;
  issues: string[];
  coverage: { id: string; status: string; received: number; blocks: number; processed: number }[];
  calls: Attempt[];
  elapsedMs: number;
  bytes: number;
  docs: string[];
  active: string[];
  brief: { items: string[]; notify: boolean } | null;
  notice: NoticeObservation;
}
export type Outcome = "paused" | "complete" | "blocked" | "unsupported";
export type StopReason = "scope" | "integrity" | "model" | "budget" | "runtime" | "mixed-unavailable";
export interface Receipt {
  root: string;
  group: Group;
  transport: ModelSource["kind"];
  notifications: NotificationMode;
  done: number;
  outcome: Outcome;
  seal: string;
  reason?: StopReason;
}
interface Pending {
  day: number;
  elapsedMs: number;
  calls: Attempt[];
}
interface Checkpoint extends Omit<Receipt, "root"> {
  archive: string;
  instance: string;
  folder: string;
  modelSource: string;
  used: number;
  chars: number;
  pending?: Pending;
}
const prefix = "history.v1.";
const key = prefix + "state";
const get = <T>(db: DatabaseSync, name: string): T => {
  const row = db.prepare("SELECT value FROM meta WHERE id=?").get(name);
  check(row, "缺少已封存的历史回放记录");
  return JSON.parse(String(row.value));
};

function inspect(root: string) {
  const file = databasePath(root);
  check(
    resolve(root) === realpathSync(root) &&
      dirname(root) === realpathSync(tmpdir()) &&
      /^veloom-history-[A-Za-z0-9]{6}$/.test(basename(root)) &&
      lstatSync(root).isDirectory() &&
      lstatSync(join(root, CORE_DIRECTORY)).isDirectory() &&
      lstatSync(file).isFile() &&
      lstatSync(file).nlink === 1,
    "仅允许打开隔离的回放数据库"
  );
  return new DatabaseSync(file, { readOnly: true });
}

function readState(db: DatabaseSync, root: string, plan: HistoryPlan, group: Group) {
  const state = get<Checkpoint>(db, key);
  check(state.notifications === "enabled" || state.notifications === "disabled", "缺少通知回放设置");
  check(
    state.group === group &&
      state.archive === hash(plan) &&
      state.folder === basename(root) &&
      get(db, "instance") === state.instance &&
      Number.isSafeInteger(state.done) &&
      state.done >= 0 &&
      state.done <= plan.days.length,
    "不能跨组、跨副本或跨实例续跑"
  );
  return state;
}

/** Each distinct projection is stored once. Old projections must still match the sealed day, even
 * after the kernel trims earlier originals. Never put original text or review labels in stdout. */
function verifyChain(
  db: DatabaseSync,
  state: Checkpoint,
  plan: HistoryPlan,
  visit?: (day: SealedDay, documents: CoreDocument[]) => void
) {
  let seal = "",
    requests = 0,
    chars = 0;
  let inbox = hash(null);
  function count(calls: Attempt[]) {
    for (const call of calls) {
      check(Number.isSafeInteger(call.chars) && call.chars > 0, "请求用量凭证不完整");
      requests++;
      chars += call.chars;
    }
  }
  for (let n = 1; n <= state.done; n++) {
    const day = get<SealedDay>(db, prefix + n);
    check(
      day.day === n && day.until === plan.days[n - 1].until && day.sliceHash === plan.days[n - 1].digest,
      "封存日期与原件不一致"
    );
    check(day.notice?.enabled === (state.notifications === "enabled"), "已封存的通知设置已改变");
    inbox = day.notice.stateHash;
    const docs = day.docs.map((digest) => {
      const document = get<CoreDocument>(db, prefix + digest);
      check(hash(document) === digest, "已封存的判断发生变化");
      return document;
    });
    count(day.calls);
    visit?.(day, docs);
    seal = hash(seal, day);
  }
  if (state.pending) count(state.pending.calls);
  check(requests === state.used && chars === state.chars, "回放消耗与逐次记录不一致");
  check(seal === state.seal, "回放封存序列不完整");
  check(inbox === noticeStateHash(db), "通知认领状态与最后封存日不符");
}

/** Local review only. No model receives this handle or a directory name. */
export function readHistory(
  run: Receipt,
  plan: HistoryPlan,
  visit: (day: SealedDay, documents: CoreDocument[]) => void
) {
  const db = inspect(run.root);
  try {
    const state = readState(db, run.root, plan, run.group);
    check(
      state.seal === run.seal &&
        state.done === run.done &&
        state.outcome === run.outcome &&
        state.notifications === run.notifications &&
        state.transport === run.transport &&
        state.reason === run.reason,
      "回放凭证已经变化"
    );
    verifyChain(db, state, plan, visit);
    return state.pending;
  } finally {
    db.close();
  }
}

/** claimNotice normally owns its own transaction. While sealing a day only, join that synchronous
 * operation to the enclosing transaction so a crash cannot consume tomorrow's replay of this day.
 * An exception from a claim propagates to the outer rollback. Other kernel calls keep their own tx. */
class ReplayDatabase extends CoreDatabase {
  private sealing = false;
  sealDay<T>(action: () => T): T {
    return super.tx(() => {
      this.sealing = true;
      try {
        return action();
      } finally {
        this.sealing = false;
      }
    });
  }
  override tx<T>(action: () => T): T {
    if (!this.sealing) return super.tx(action);
    const result = action();
    check(!(result instanceof Promise), "封存事务中不能等待异步操作");
    return result;
  }
}

export class HistoryStore {
  readonly root: string;
  readonly db: ReplayDatabase;
  readonly state: Checkpoint;
  constructor(plan: HistoryPlan, source: ModelSource, notifications: NotificationMode, resume?: string) {
    if (resume) {
      const prior = inspect(resume);
      try {
        const state = readState(prior, resume, plan, source.group);
        check(state.notifications === notifications, "续跑不能切换通知设置");
        check(
          state.modelSource === source.identity &&
            state.transport === source.kind &&
            state.outcome === "paused",
          "模型、组别或断点状态错误"
        );
        verifyChain(prior, state, plan);
      } finally {
        prior.close();
      }
    }
    this.root = resume ?? mkdtempSync(join(realpathSync(tmpdir()), "veloom-history-"));
    this.db = new ReplayDatabase(this.root);
    try {
      this.state = resume
        ? readState(this.db.sql, this.root, plan, source.group)
        : {
            group: source.group,
            archive: hash(plan),
            transport: source.kind,
            modelSource: source.identity,
            instance: this.db.meta<string>("instance"),
            folder: basename(this.root),
            done: 0,
            outcome: "paused",
            seal: "",
            used: 0,
            chars: 0,
            notifications,
          };
      if (resume) {
        check(this.state.notifications === notifications, "续跑不能切换通知设置");
        verifyChain(this.db.sql, this.state, plan);
        check(
          this.state.outcome === "paused" &&
            this.state.modelSource === source.identity &&
            this.state.transport === source.kind &&
            !this.state.pending?.calls.some((c) => !c.verified),
          "上次调用结果未知，不能自动重发"
        );
      } else this.flush();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  flush() {
    this.db.set(key, this.state);
  }

  pending(day: number): Pending {
    check(day === this.state.done + 1, "不能跳过未封存日期");
    this.state.pending ??= { day, calls: [], elapsedMs: 0 };
    check(this.state.pending.day === day, "断点日期不符");
    this.flush();
    return this.state.pending;
  }

  save(
    day: Omit<SealedDay, "notice">,
    documents: CoreDocument[],
    last: boolean,
    reserve: () => NoticeObservation
  ) {
    check(
      day.day === this.state.done + 1 &&
        this.state.pending?.day === day.day &&
        day.status !== "running" &&
        day.calls.every((c) => c.verified),
      "不能封存越序或未核验的结果"
    );
    const next = this.db.sealDay(() => {
      const notice = reserve();
      check(notice.enabled === (this.state.notifications === "enabled"), "通知状态与回放模式不符");
      const sealed: SealedDay = { ...day, notice };
      const checkpoint: Checkpoint = {
        ...this.state,
        seal: hash(this.state.seal, sealed),
        done: day.day,
        pending: undefined,
        outcome: last ? "complete" : "paused",
      };
      for (const [i, doc] of documents.entries()) {
        check(hash(doc) === day.docs[i], "当日输出在封存前改变");
        this.db.run(
          "INSERT OR IGNORE INTO meta(id,value) VALUES(?,?)",
          prefix + day.docs[i],
          JSON.stringify(doc)
        );
      }
      this.db.run("INSERT INTO meta(id,value) VALUES(?,?)", prefix + day.day, JSON.stringify(sealed));
      this.db.set(key, checkpoint);
      return checkpoint;
    });
    Object.assign(this.state, next);
  }

  receipt(): Receipt {
    const { group, transport, done, outcome, reason, seal, notifications } = this.state;
    return { root: this.root, group, transport, done, outcome, reason, seal, notifications };
  }
}
